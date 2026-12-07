import { createHash, createHmac } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { IAGENT_REMOTE_PRINCIPAL, IAGENT_REMOTE_SUBJECT_PREFIX, type Principal } from "@pi-desktop/agent-host";
import {
  askToolOptionLabel, bindingSupportsImages, BUILTIN_MODE_IDS, canonicalThinkingLevel, configuredChatModels,
  iagentThinkingLevel, imageGenerationBindings, IPC, isGlobalPermissionMode, isModeId, isSessionThinkingLevel,
  nearestSupportedThinkingLevel, normalizeGlobalPermissionMode, parseImageGenerationBinding, sessionThinkingMenuLevels,
  THINKING_LEVELS, trustedExtensionAgentKeyFromProviderId,
  type AgentEvent, type AppSettings, type GlobalPermissionMode, type IagentChatPrice, type IagentImageOption,
  type IagentImageSelection, type IagentStatus, type Mode, type ModeCatalog, type ModelInfo, type ProjectGroupRecord,
  type ProviderPublic, type RacpEventEnvelope, type SessionDetail, type SessionSummary,
  type SessionThinkingLevel, type ThinkingLevel,
} from "@pi-desktop/shared";
import type { AgentHostBridge } from "../../agent-host-bridge";
import { sessionWorkspaceIdentity } from "@pi-desktop/host-runtime";
import { remoteSessionMutation } from "./session-mutation.ts";
import { getLanOrganization, normalizeProjectKey } from "../../lan-webui/organization";
import { localProjectGroupForPath, onWorkspaceGroupsChanged, remoteProjectId } from "../../workspace-roots";
import { createRemoteDeltaProjection, createRemoteHistoryProjection, projectRemoteText } from "./history-projection.ts";
import {
  BRIDGE_CAPABILITIES, BRIDGE_ERROR_CODES, BridgeRpcError, bridgeObject,
  type BridgeErrorCode, type BridgeRequest, type RemoteIpc,
} from "./ipc-server.ts";
import { createRemoteUploads, IMAGE_CHUNK_BYTES, readRemoteGeneratedImage } from "./media.ts";

const HISTORY_PAGE = 50;
const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_DESKTOP_MODELS = 500;
const MAX_DESKTOP_USER_MODES = 32;
const MAX_DESKTOP_IMAGE_MODELS = 100;
const PENDING_WATCHES = 128;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
type Params = Record<string, unknown>;
type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Watch = { chat: string; peer: string; subscription: string };
type WorkspaceAccess = "read" | "write" | "git-read" | "git-write";
type SessionView = ReturnType<typeof presentSession>;
type DesktopModelOption = {
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  thinkingLevels?: SessionThinkingLevel[];
  contextWindow?: number;
  iagentManaged?: boolean;
  iagentRate?: number;
  iagentChatPrice?: IagentChatPrice;
  platform?: string;
};
type DesktopModeOption = { id: Mode; name: string; builtin: boolean; description?: string };
type DesktopPermissionSettings = Pick<AppSettings, "defaultPermissionMode"> & { permissionMode?: GlobalPermissionMode };
type ImageModelChoice = Pick<IagentImageSelection, "groupId" | "model">;
const builtinDesktopModes: DesktopModeOption[] = BUILTIN_MODE_IDS.map((id) => ({ id, name: id, builtin: true }));

const messageFor: Record<BridgeErrorCode, string> = {
  INVALID_ARGUMENT: "Invalid bridge operation arguments",
  NOT_FOUND: "Desktop resource was not found",
  FORBIDDEN: "This operation is outside the remote binding's authority",
  CONFLICT: "Desktop state changed before the operation completed",
  BUSY: "The Desktop session is busy",
  UNSUPPORTED: "This bridge operation is unsupported",
  STALE: "This Desktop request is no longer open",
  DESKTOP_UNAVAILABLE: "Desktop could not complete the operation",
  MODEL_NOT_CONFIGURED: "Configure a desktop model",
};

function fail(code: BridgeErrorCode, message = messageFor[code]): never {
  throw new BridgeRpcError(code, message);
}

function bridgeError(error: unknown) {
  if (error instanceof BridgeRpcError) return error;
  const entry = error as { code?: string; errorCode?: string; data?: { errorCode?: string } } | undefined;
  const code = entry?.errorCode ?? entry?.data?.errorCode ?? entry?.code;
  if (BRIDGE_ERROR_CODES.includes(code as BridgeErrorCode)) return new BridgeRpcError(code as BridgeErrorCode, messageFor[code as BridgeErrorCode]);
  const mapped: BridgeErrorCode = code === "AGENT_BUSY" ? "BUSY"
    : code === "PERMISSION_DENIED" ? "FORBIDDEN"
    : code === "TURN_NOT_FOUND" ? "STALE"
    : code === "IDEMPOTENCY_CONFLICT" || code === "WORKSPACE_CHANGED" ? "CONFLICT"
    : code === "PROVIDER_SECRET_MISSING" ? "MODEL_NOT_CONFIGURED"
    : code === "ENOENT" ? "NOT_FOUND"
    : code === "INVALID_PARAMS" ? "INVALID_ARGUMENT" : "DESKTOP_UNAVAILABLE";
  return new BridgeRpcError(mapped, messageFor[mapped]);
}

function isField(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value);
}

function field(params: Params, key: string, max = 256) {
  const value = params[key];
  if (!isField(value, max)) fail("INVALID_ARGUMENT");
  return value;
}

function numberField(params: Params, key: string, fallback?: number) {
  const value = params[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("INVALID_ARGUMENT");
  return value;
}

function isLocal(session: SessionSummary) {
  return SESSION_ID.test(session.id) && (!session.source || session.source === "desktop")
    && !session.remoteWorkspace && !session.scheduledRun;
}

function safeLabel(value: unknown, fallback = "") {
  return projectRemoteText(typeof value === "string" ? value : fallback).slice(0, 256);
}

function isSelectableId(value: unknown): value is string {
  return isField(value) && safeLabel(value) === value;
}

function isImageGroupId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function desktopPermissionDefault(settings?: DesktopPermissionSettings): GlobalPermissionMode {
  return normalizeGlobalPermissionMode(settings?.permissionMode, normalizeGlobalPermissionMode(settings?.defaultPermissionMode));
}

function projectChatPrice(price?: IagentChatPrice): IagentChatPrice | undefined {
  if (!price?.tiers?.length) return undefined;
  return {
    source: price.source,
    unit: price.unit,
    tiers: price.tiers.map((tier) => {
      const projected: IagentChatPrice["tiers"][number] = {};
      const label = safeLabel(tier.label).trim();
      if (label) projected.label = label;
      for (const key of ["minTokens", "maxTokens", "input", "output", "request"] as const) {
        const value = tier[key];
        if (typeof value === "number" && Number.isFinite(value)) projected[key] = value;
      }
      if (tier.maxTokens === null) projected.maxTokens = null;
      return projected;
    }),
  };
}

function thinkingLevelOnModelSwitch(current: SessionThinkingLevel, target: DesktopModelOption): SessionThinkingLevel {
  const allowed = target.thinkingLevels ?? [];
  if (allowed.includes(current)) return current;
  const canonical = allowed.filter((level): level is ThinkingLevel => level !== "omit");
  if (target.iagentManaged && allowed.includes("omit") && iagentThinkingLevel(current, canonical) === "omit") return "omit";
  return nearestSupportedThinkingLevel(canonicalThinkingLevel(current), canonical);
}

function uuidFromDigest(hex: string) {
  const bytes = Buffer.from(hex.slice(0, 32), "hex");
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const id = bytes.toString("hex");
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

function presentSession(
  session: SessionSummary, project: string, archived: boolean, defaultPermissionMode: GlobalPermissionMode, turnId?: string,
) {
  return {
    id: session.id, chat: session.id, project, title: safeLabel(session.title), archived,
    busy: Boolean(turnId), updatedAt: session.updatedAt,
    ...(turnId ? { turnId } : {}),
    ...(session.providerId ? { providerId: safeLabel(session.providerId) } : {}),
    ...(session.modelId ? { model: safeLabel(session.modelId) } : {}),
    mode: safeLabel(session.mode).trim() || "agent",
    thinkingLevel: isSessionThinkingLevel(session.thinkingLevel) ? session.thinkingLevel : "off",
    permissionMode: normalizeGlobalPermissionMode(session.permissionMode, defaultPermissionMode),
  };
}

export function createRemoteOperations(deps: {
  dataDir: string;
  ownerId: number;
  deviceId: string;
  generation: string;
  bridgeVersion: string;
  mediaSeed: Buffer;
  host: Host;
  bridge: AgentHostBridge;
  invoke(channel: string, args: readonly unknown[]): Promise<unknown>;
  iagentImages?: {
    status(): Promise<IagentStatus>;
    setImageModel(input: { accountId: number; choice: ImageModelChoice | null }): Promise<IagentImageSelection | null>;
  };
  activeTurns: ReadonlyMap<string, string>;
  isCurrent(): boolean;
  allowDesktopApprovals(): boolean;
  emit: RemoteIpc["emit"];
  onActiveTurns(active: boolean): void;
  notifyDesktop(sessionId?: string, approval?: boolean): void;
  warn(message: string): void;
}) {
  const { dataDir, host, bridge, generation, emit } = deps;
  const agent = bridge.agentHost;
  const organization = getLanOrganization(dataDir);
  const projection = createRemoteHistoryProjection(deps.mediaSeed, deps.deviceId);
  const uploads = createRemoteUploads(dataDir, deps.warn);
  const watches = new Map<string, Watch>();
  const sessions = new Map<string, { off: () => void; live?: { id: string; project: ReturnType<typeof createRemoteDeltaProjection> } }>();
  const filesystem = new Map<string, { path: string; handle: FSWatcher }>();
  const historyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const projectsAtRevision = new Map<string, { fingerprint: string; revision: number }>();
  const receipts = new Map<string, { hash: string; value: unknown }>();
  const changes = new Map<string, Promise<void>>();
  let catalogTimer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let closed = false;

  const assertCurrent = () => {
    if (closed || !deps.isCurrent()) fail("FORBIDDEN", "The remote binding has closed");
  };
  const principal: Principal = {
    subject: `${IAGENT_REMOTE_SUBJECT_PREFIX}${deps.ownerId}:${deps.deviceId}`,
    roles: ["approver", "controller"],
    [IAGENT_REMOTE_PRINCIPAL]: {
      isCurrent: () => !closed && deps.isCurrent(),
      async authorizeSession(chat) { requireConfigured(await localSession(chat)); },
    },
  };
  agent.setIagentBinding(principal);
  const offOrganization = organization.onRendererWrite(() => catalogChanged());
  const offWorkspaceGroups = onWorkspaceGroupsChanged(() => {
    catalogChanged();
    for (const chat of new Set([...watches.values()].map((entry) => entry.chat))) {
      void localSession(chat).catch((error) => {
        if (!closed && bridgeError(error).code === "NOT_FOUND") resetWatches(chat);
      });
    }
  });

  async function groups() {
    const { groups: list = [] } = await host.call<{ groups?: ProjectGroupRecord[] }>("project.groups.list");
    assertCurrent();
    return list.filter((group) => !group.remote && isAbsolute(group.primaryPath));
  }

  function isArchived(group: ProjectGroupRecord) {
    return organization.read().projectMeta[normalizeProjectKey(group.primaryPath)]?.archived === true;
  }

  async function requireGroup(project: string) {
    const id = project.replace(/^\/pi-desktop\//, "");
    const group = (await groups()).find((entry) => entry.id === id);
    if (!group) fail("NOT_FOUND", "Desktop project was not found");
    return group;
  }

  async function localSession(chat: string) {
    if (!SESSION_ID.test(chat)) fail("NOT_FOUND");
    const [list, result] = await Promise.all([
      groups(),
      host.call<{ session?: SessionSummary | null }>("session.get", { id: chat, messageLimit: 1, contentLimit: 1 }),
    ]);
    assertCurrent();
    const session = result.session;
    if (!session || !isLocal(session)) fail("NOT_FOUND");
    const group = session.projectPath ? localProjectGroupForPath(list, session.projectPath) : undefined;
    if (session.projectPath && !group) fail("NOT_FOUND");
    return { session, group, project: group ? remoteProjectId(group.id) : "" };
  }

  type LocalSession = Awaited<ReturnType<typeof localSession>>;
  function sessionArchived({ session, group }: LocalSession) {
    return organization.read().sessionMeta[session.id]?.archived === true || (group !== undefined && isArchived(group));
  }

  function requireWritable(local: LocalSession) {
    if (sessionArchived(local)) fail("FORBIDDEN", "The Desktop session or its project is archived");
    if (local.session.providerId && trustedExtensionAgentKeyFromProviderId(local.session.providerId)) {
      fail("UNSUPPORTED", "This Desktop agent cannot use the remote permission ceiling");
    }
  }

  function requireConfigured(local: LocalSession) {
    requireWritable(local);
    if (!local.session.providerId || !local.session.modelId) fail("MODEL_NOT_CONFIGURED");
  }

  function requireIdle(chat: string) {
    if (deps.activeTurns.has(chat) || agent.activeRuntimeTurnId(chat) || agent.queue.size(chat) > 0) fail("BUSY");
  }

  const readyTurn = (chat: string) => agent.activeRuntimeTurnId(chat) ?? deps.activeTurns.get(chat);

  async function readDefaultPermissionMode() {
    const settings = await host.call<DesktopPermissionSettings>("settings.get").catch(() => undefined);
    return desktopPermissionDefault(settings);
  }

  async function desktopModels(): Promise<DesktopModelOption[]> {
    const [{ providers }, settings] = await Promise.all([
      deps.invoke(IPC.invoke.providersList, []) as Promise<{ providers: ProviderPublic[] }>,
      host.call<Pick<AppSettings, "imageGenerationModels" | "imageGeneration">>("settings.get"),
    ]);
    const imageGeneration = imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration);
    const options: DesktopModelOption[] = [];
    for (const provider of providers) {
      const providerId = provider.id;
      if (provider.enabled === false || trustedExtensionAgentKeyFromProviderId(providerId) ||
          !isSelectableId(providerId) || (!provider.models?.length && !provider.defaultModelId)) continue;
      const { models } = await deps.invoke(IPC.invoke.providersListModels, [{ providerId, source: "cache" }]).catch(() => {
        deps.warn("Could not read cached Desktop model metadata");
        return {};
      }) as { models?: readonly ModelInfo[] };
      const providerName = safeLabel(provider.name).trim() || providerId;
      const iagentManaged = provider.managedBy === "iagent";
      const { iagentRate } = provider;
      const platform = safeLabel(provider.vendorKey).trim();
      for (const { modelId, metadata, binding } of configuredChatModels(provider, models, imageGeneration)) {
        if (!isSelectableId(modelId)) continue;
        const modelName = safeLabel(binding?.alias).trim() || modelId;
        const supportsVision = metadata || typeof binding?.supportsImages === "boolean"
          ? bindingSupportsImages(binding, metadata) : undefined;
        const configuredLevels = binding?.thinkingLevels?.length
          ? THINKING_LEVELS.filter((level) => binding.thinkingLevels.includes(level)) : undefined;
        let supportsReasoning: boolean;
        let canonicalLevels: readonly ThinkingLevel[];
        if (metadata?.catalogSource !== "models.dev") {
          const unmatched = configuredLevels?.length ? configuredLevels : undefined;
          supportsReasoning = unmatched ? unmatched.some((level) => level !== "off") : true;
          canonicalLevels = unmatched ?? THINKING_LEVELS;
        } else {
          supportsReasoning = configuredLevels ? configuredLevels.some((level) => level !== "off")
            : metadata.reasoning === true || metadata.capabilities.includes("reasoning");
          canonicalLevels = configuredLevels ?? metadata.supportedThinkingLevels ?? provider.supportedThinkingLevels ?? [];
        }
        const thinkingLevels: SessionThinkingLevel[] = supportsReasoning
          ? sessionThinkingMenuLevels(iagentManaged ? canonicalLevels.filter((level) => level !== "off") : canonicalLevels)
          : ["off"];
        const contextWindow = metadata?.contextWindow;
        const iagentChatPrice = projectChatPrice(metadata?.iagentChatPrice);
        options.push({
          providerId, providerName, modelId, modelName, supportsReasoning, thinkingLevels,
          ...(supportsVision === undefined ? {} : { supportsVision }),
          ...(typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
          ...(iagentManaged ? { iagentManaged } : {}),
          ...(typeof iagentRate === "number" && Number.isFinite(iagentRate) && iagentRate > 0 ? { iagentRate } : {}),
          ...(iagentChatPrice ? { iagentChatPrice } : {}),
          ...(platform ? { platform } : {}),
        });
        if (options.length === MAX_DESKTOP_MODELS) return options;
      }
    }
    return options;
  }

  async function desktopModes(): Promise<DesktopModeOption[]> {
    const modes = [...builtinDesktopModes];
    const catalog = await deps.invoke(IPC.invoke.modesCatalog, []).catch(() => undefined) as ModeCatalog | undefined;
    for (const entry of catalog?.modes ?? []) {
      const { id } = entry;
      if (entry.source !== "user" || !entry.available || entry.reserved || !isModeId(id) || !isSelectableId(id) ||
          modes.some((mode) => mode.id === id)) continue;
      const description = safeLabel(entry.description).trim();
      modes.push({ id, name: safeLabel(entry.label).trim() || id, builtin: false, ...(description ? { description } : {}) });
      if (modes.length === builtinDesktopModes.length + MAX_DESKTOP_USER_MODES) break;
    }
    return modes;
  }

  async function desktopImageModels() {
    const [settings, status] = await Promise.all([
      host.call<Pick<AppSettings, "iagentImageGeneration" | "imageGeneration">>("settings.get").catch(() => undefined),
      deps.iagentImages?.status().catch(() => undefined),
    ]);
    const options: IagentImageOption[] = [];
    for (const { groupId, group, model, rate } of status?.imageModels ?? []) {
      if (!isImageGroupId(groupId) || !isSelectableId(model) || !model.trim()) continue;
      options.push({
        groupId, group: safeLabel(group), model,
        ...(typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? { rate } : {}),
      });
      if (options.length === MAX_DESKTOP_IMAGE_MODELS) break;
    }
    const defaultModel = status?.image && { group: safeLabel(status.image.group), model: safeLabel(status.image.model) };
    const selection = settings?.iagentImageGeneration;
    const selected = selection?.accountId === deps.ownerId && isImageGroupId(selection.groupId) &&
      isSelectableId(selection.model) && selection.model.trim()
      ? options.find(({ groupId, model }) => groupId === selection.groupId && model === selection.model) ??
        { groupId: selection.groupId, group: "", model: selection.model }
      : null;
    const binding = parseImageGenerationBinding(settings?.imageGeneration);
    const customOverride = binding && { providerId: safeLabel(binding.providerId), modelId: safeLabel(binding.modelId) };
    if (!options.length && !defaultModel && !selected && !customOverride) return undefined;
    return { options, selected, ...(defaultModel ? { defaultModel } : {}), ...(customOverride ? { customOverride } : {}) };
  }

  async function prepareImageModelChoice(value: unknown) {
    const { iagentImages, ownerId } = deps;
    if (!iagentImages) fail("UNSUPPORTED");
    let choice: ImageModelChoice | null = null;
    if (value !== null) {
      const { groupId, model } = bridgeObject(value) ?? {};
      if (!isImageGroupId(groupId) || !isField(model) || !model.trim()) fail("INVALID_ARGUMENT");
      const { imageModels } = await iagentImages.status();
      if (!imageModels?.some((entry) => entry.groupId === groupId && entry.model === model)) fail("INVALID_ARGUMENT");
      choice = { groupId, model };
    }
    return {
      choice,
      async apply() {
        assertCurrent();
        await iagentImages.setImageModel({ accountId: ownerId, choice });
        try {
          const settings = await host.call<Pick<AppSettings, "imageGeneration">>("settings.get");
          assertCurrent();
          if (parseImageGenerationBinding(settings.imageGeneration)) await host.call("settings.set", { imageGeneration: null });
        } finally {
          if (!closed && deps.isCurrent()) {
            deps.notifyDesktop();
            catalogChanged();
          }
        }
      },
    };
  }

  async function sessionViews(params: Params) {
    const [list, { sessions: records = [] }, defaultPermissionMode] = await Promise.all([
      groups(), host.call<{ sessions?: SessionSummary[] }>("session.list"), readDefaultPermissionMode(),
    ]);
    assertCurrent();
    const metadata = organization.read();
    const requested = params.project === undefined || params.project === "" ? undefined
      : field(params, "project").replace(/^\/pi-desktop\//, "");
    if (requested && !list.some(({ id }) => id === requested)) fail("NOT_FOUND");
    if (params.archived !== undefined && typeof params.archived !== "boolean") fail("INVALID_ARGUMENT");
    const views: SessionView[] = [];
    for (const session of records) {
      if (!isLocal(session)) continue;
      const group = session.projectPath ? localProjectGroupForPath(list, session.projectPath) : undefined;
      if ((session.projectPath && !group) || (requested && group?.id !== requested)) continue;
      const archived = metadata.sessionMeta[session.id]?.archived === true;
      if (params.archived !== undefined && params.archived !== archived) continue;
      views.push(presentSession(session, group ? remoteProjectId(group.id) : "", archived, defaultPermissionMode, readyTurn(session.id)));
    }
    return views.sort((a, b) => Number(b.busy) - Number(a.busy) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  function rootRecords(group: ProjectGroupRecord) {
    const roots = [...group.roots].sort((a, b) => a.position - b.position);
    if (!roots.some(({ path }) => normalizeProjectKey(path) === normalizeProjectKey(group.primaryPath))) {
      roots.unshift({ path: group.primaryPath, name: group.name, position: -1 });
    }
    return roots.filter(({ path }) => isAbsolute(path)).map(({ path, name }) => ({
      path,
      id: createHmac("sha256", deps.mediaSeed).update(JSON.stringify([group.id, path])).digest("base64url").slice(0, 24),
      name: safeLabel(name, group.name),
      primary: normalizeProjectKey(path) === normalizeProjectKey(group.primaryPath),
    }));
  }

  async function resolveWorkspace(params: Params) {
    const project = field(params, "project");
    const access = field(params, "access") as WorkspaceAccess;
    if (!["read", "write", "git-read", "git-write"].includes(access)) fail("INVALID_ARGUMENT");
    const rootId = params.rootId === undefined || params.rootId === "" ? undefined : field(params, "rootId");
    const group = await requireGroup(project);
    if (isArchived(group)) fail("FORBIDDEN", "The Desktop project is archived");
    const roots = rootRecords(group);
    const root = rootId === undefined ? roots.find((entry) => entry.primary) : roots.find((entry) => entry.id === rootId);
    if (!root) fail("NOT_FOUND", "Desktop workspace root was not found");
    const rootPath = await realpath(root.path);
    if (!(await stat(rootPath)).isDirectory()) fail("NOT_FOUND");
    if (await realpath(root.path) !== rootPath) fail("STALE", "The Desktop project roots changed");
    const current = await requireGroup(project);
    const fingerprint = JSON.stringify(roots);
    if (isArchived(current) || JSON.stringify(rootRecords(current)) !== fingerprint) {
      fail("STALE", "The Desktop project roots changed");
    }
    assertCurrent();
    const signature = JSON.stringify([fingerprint, rootPath]);
    const before = projectsAtRevision.get(root.id);
    const rootRevision = before?.fingerprint === signature ? before.revision : ++revision;
    projectsAtRevision.set(root.id, { fingerprint: signature, revision: rootRevision });
    const previous = filesystem.get(root.id);
    if (previous?.path !== rootPath && filesystem.size < 64) {
      previous?.handle.close();
      try {
        const handle = watch(rootPath, { persistent: false }, () => emit("device", "fs", { project: remoteProjectId(group.id) }));
        handle.on("error", () => {
          handle.close();
          if (filesystem.get(root.id)?.handle === handle) filesystem.delete(root.id);
        });
        filesystem.set(root.id, { path: rootPath, handle });
      } catch {
        // Direct operations still resolve current roots if the OS watch limit is reached.
      }
    }
    return { rootPath, rootId: root.id, revision: rootRevision, generation };
  }

  function approvalAccess(chat: string, turnId: string | undefined) {
    return agent.iagentApprovalAccess(chat, turnId, principal, deps.allowDesktopApprovals());
  }

  async function pending(chat: string) {
    const { permissions } = await bridge.pendingInteractiveRequests(chat);
    assertCurrent();
    return { permissions, asks: agent.pendingInputRequests(chat) };
  }

  function askApproval(entry: ReturnType<typeof agent.pendingInputRequests>[number]) {
    return {
      id: entry.input.id, decision: entry.input.id, type: "ask_user", kind: "ask_user",
      questions: entry.original.questions.map((question) => ({
        prompt: safeLabel(question.question), options: question.options.map((option) => safeLabel(askToolOptionLabel(option))),
        multiple: question.multiSelect === true,
      })),
    };
  }

  async function history(local: LocalSession, before: number) {
    const chat = local.session.id;
    const { session } = await host.call<{ session?: SessionDetail }>("session.get", {
      id: chat, messageLimit: HISTORY_PAGE, contentLimit: 16_384,
      ...(before ? { messageBefore: before } : {}),
    });
    assertCurrent();
    if (!session || session.projectPath !== local.session.projectPath) fail("STALE");
    const turnId = readyTurn(chat);
    const interactive = sessionArchived(local) ? { permissions: [], asks: [] } : await pending(chat);
    assertCurrent();
    const approvals = [
      ...interactive.permissions.filter((entry) => approvalAccess(chat, entry.turnId) === "allowed").map((entry) => ({
        id: entry.requestId, decision: entry.requestId, type: "command", kind: "command",
        toolName: safeLabel(entry.toolName), reason: safeLabel(entry.reason),
        command: safeLabel(typeof entry.argsPreview === "string" ? entry.argsPreview : bridgeObject(entry.argsPreview)?.command, entry.toolName),
      })),
      ...interactive.asks.filter((entry) => approvalAccess(chat, entry.input.turnId) === "allowed").map(askApproval),
    ];
    return { history: {
      digestVersion: 2, project: local.project, busy: Boolean(turnId),
      ...(turnId ? { turnId } : {}),
      ...projection.page(chat, session),
      approvals,
    } };
  }

  const watchingPeers = (chat: string) =>
    new Set([...watches.values()].filter((entry) => entry.chat === chat).map((entry) => entry.peer));

  function historyChanged(chat: string) {
    if (closed || historyTimers.has(chat)) return;
    const timer = setTimeout(() => {
      historyTimers.delete(chat);
      for (const peer of watchingPeers(chat)) {
        emit(`peer:${peer}`, "history.changed", { chat });
      }
    }, 35).unref();
    historyTimers.set(chat, timer);
  }

  function resetWatches(chat: string) {
    const target = sessions.get(chat);
    target?.off();
    sessions.delete(chat);
    for (const [key, entry] of watches) {
      if (entry.chat !== chat) continue;
      watches.delete(key);
      if (!closed) emit(`peer:${entry.peer}`, "history.reset", { chat, subscription: entry.subscription, digestVersion: 2 });
    }
  }

  function onSessionEvent(chat: string, envelope: RacpEventEnvelope) {
    if (closed || !deps.isCurrent()) return;
    const payload = bridgeObject(envelope.payload);
    const event = payload?.event as AgentEvent | undefined;
    deps.onActiveTurns(agent.hasActiveIagentTurns(principal));
    if (!envelope.parentToolCallId && event &&
        (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
        event.message?.role === "assistant") {
      const observer = sessions.get(chat);
      if (observer) {
        if (observer.live?.id !== event.message.id) observer.live = { id: event.message.id, project: createRemoteDeltaProjection() };
        const append = event.type === "message_update" && event.stream === "delta" && !event.resetText;
        const content = append ? event.deltaText ?? "" : event.message.content ?? (event.type === "message_update" ? event.deltaText : "") ?? "";
        const frame = observer.live.project(content, append, event.type !== "message_end");
        if (frame) {
          for (const peer of watchingPeers(chat)) {
            emit(`peer:${peer}`, "chat.delta", { chat, id: event.message.id, turnId: readyTurn(chat), ...frame });
          }
        }
        if (event.type === "message_end") observer.live = undefined;
      }
    }
    if (envelope.kind === "input.requested") {
      const entry = agent.pendingInputRequests(chat).find(({ input }) => input.id === payload?.id);
      if (entry) void localSession(chat).then((local) => {
        if (sessionArchived(local) || approvalAccess(chat, entry.input.turnId) !== "allowed" ||
            !agent.pendingInputRequests(chat).some(({ input }) => input.id === entry.input.id)) return;
        for (const peer of watchingPeers(chat)) emit(`peer:${peer}`, "ask_user", { chat, ...askApproval(entry) });
      }).catch(() => undefined);
    }
    if (envelope.kind.startsWith("turn.") || envelope.kind === "session.changed") {
      const turnId = readyTurn(chat);
      emit("device", "session.activity", { chat, turnId: turnId ?? null, busy: Boolean(turnId) });
    }
    if (event?.type === "message_end" && event.message?.role === "assistant" && Number.isFinite(event.message.responseDurationMs)) {
      emit("device", "turn.timing", { chat, turnId: readyTurn(chat), durationMs: event.message.responseDurationMs });
    }
    if (event?.type !== "message_update" && event?.type !== "tool_update") historyChanged(chat);
    if (!readyTurn(chat) && !agent.queue.size(chat) && ![...watches.values()].some((entry) => entry.chat === chat)) {
      resetWatches(chat);
    }
  }

  function subscribe(chat: string) {
    if (sessions.has(chat)) return;
    let subscriptionId: string | undefined;
    const result = agent.subscribe(principal, { scope: "session", sessionId: chat }, {
      deliver(event) {
        try { onSessionEvent(chat, event); }
        finally { if (event.sequence !== undefined && subscriptionId) agent.ack(subscriptionId, event.sequence); }
      },
      close: () => resetWatches(chat),
    });
    subscriptionId = result.subscriptionId;
    sessions.set(chat, { off: () => agent.unsubscribe(result.subscriptionId, chat) });
  }

  let hostSubscription: string | undefined;
  hostSubscription = agent.subscribe(principal, { scope: "host" }, {
    deliver(event) {
      try { catalogChanged(); }
      finally { if (event.sequence !== undefined && hostSubscription) agent.ack(hostSubscription, event.sequence); }
    },
    close: () => emit("device", "invalidate", null),
  }).subscriptionId;

  function catalogChanged() {
    if (closed || catalogTimer) return;
    catalogTimer = setTimeout(() => {
      catalogTimer = undefined;
      emit("device", "state.changed", {});
      for (const chat of new Set([...watches.values()].map((entry) => entry.chat))) historyChanged(chat);
    }, 35).unref();
  }

  function serialize<T>(key: string, action: () => Promise<T>) {
    const current = (changes.get(key) ?? Promise.resolve()).then(action);
    const tail = current.then(() => undefined, () => undefined);
    changes.set(key, tail);
    return current.finally(() => { if (changes.get(key) === tail) changes.delete(key); });
  }

  function remember(key: string, hash: string, value: unknown) {
    receipts.set(key, { hash, value });
    if (receipts.size > 2_000) receipts.delete(receipts.keys().next().value!);
    return value;
  }

  async function turn(request: BridgeRequest, params: Params, chat: string) {
    const local = await localSession(chat);
    requireConfigured(local);
    if (params.project !== undefined && params.project !== local.project) fail("CONFLICT");
    const text = params.text ?? "";
    const ids = params.attachmentIds ?? [];
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PROMPT_BYTES || !Array.isArray(ids) ||
        !ids.every((id): id is string => typeof id === "string" && id.length <= 64) || (!text.trim() && !ids.length)) fail("INVALID_ARGUMENT");
    if (params.attachments !== undefined || params.model !== undefined || params.provider !== undefined) fail("INVALID_ARGUMENT");
    const steer = request.op === "session.steer";
    const expectedTurnId = steer ? field(params, "expectedTurnId") : undefined;
    const clientId = params.turn === undefined ? [request.peer.peerId, request.id] : field(params, "turn");
    const id = createHash("sha256").update(JSON.stringify([principal.subject, chat, request.op, clientId])).digest("hex");
    const messageId = uuidFromDigest(id);
    const hash = createHash("sha256").update(JSON.stringify([text, ids, expectedTurnId])).digest("hex");
    const cached = receipts.get(id);
    if (cached) {
      if (hash !== cached.hash) fail("CONFLICT");
      return cached.value;
    }
    if (local.session.messageCount !== 0) {
      const { session } = await host.call<{ session?: SessionDetail | null }>("session.get", {
        id: chat, messageAround: messageId, messageLimit: 1, contentLimit: 1,
      });
      assertCurrent();
      const prior = session?.messages?.find((row) => row.id === messageId && row.role === "user");
      if (prior) {
        const turnId = prior.turnId ?? readyTurn(chat) ?? messageId;
        return remember(id, hash, { accepted: true, turn: turnId, turnId, queued: false });
      }
    }
    const batch = uploads.take(chat, request.peer.peerId, ids);
    subscribe(chat);
    try {
      if (expectedTurnId) {
        const result = await agent.steerIagentTurn(principal, {
          sessionId: chat, expectedTurnId, text, userMessageId: messageId, attachments: batch.files,
        }).catch((error: unknown) => {
          if (bridgeError(error).code === "NOT_FOUND") fail("STALE", "The target turn has ended");
          throw error;
        });
        if (!result.accepted) fail("STALE", "The target turn stopped accepting input");
        return remember(id, hash, { accepted: true, turnId: expectedTurnId });
      }
      const input = {
        sessionId: chat, idempotencyKey: id,
        admission: "reject_if_busy" as const,
        expectedWorkspaceIdentity: sessionWorkspaceIdentity(local.session),
        input: { text, userMessageId: messageId, attachments: batch.files },
        context: { requestId: request.id },
      };
      const accepted = await (request.op === "session.queue" ? agent.enqueueTurn(principal, input) : agent.startTurn(principal, input));
      const queued = accepted.turn.status === "queued";
      return remember(id, hash, {
        accepted: true, turn: accepted.turn.id, turnId: queued ? accepted.turn.id : readyTurn(chat) ?? accepted.turn.id,
        queued,
      });
    } catch (error) {
      await batch.discard();
      throw error;
    } finally {
      deps.onActiveTurns(!closed && agent.hasActiveIagentTurns(principal));
      historyChanged(chat);
      if (!readyTurn(chat) && !agent.queue.size(chat) && !watchingPeers(chat).size) resetWatches(chat);
    }
  }

  async function decide(request: BridgeRequest, params: Params, chat: string) {
    const local = await localSession(chat);
    requireWritable(local);
    const id = field(params, "decision");
    const allow = params.allow;
    if (typeof allow !== "boolean") fail("INVALID_ARGUMENT");
    const interactive = await pending(chat);
    const ask = request.op === "ask_user" ? interactive.asks.find((entry) => entry.input.id === id) : undefined;
    const tool = request.op === "command.decide" ? interactive.permissions.find((entry) => entry.requestId === id) : undefined;
    if (!ask && !tool) fail("STALE");
    if (sessionArchived(local)) fail("FORBIDDEN");
    const permitted = approvalAccess(chat, ask?.input.turnId ?? tool?.turnId);
    if (permitted === "stale") fail("STALE");
    if (permitted !== "allowed") fail("FORBIDDEN");
    try {
      if (ask) {
        const answers = allow ? params.answers : ask.input.questions.map(() => null);
        if (!Array.isArray(answers) || answers.length !== ask.input.questions.length ||
            !answers.every((answer) => answer === null || (Array.isArray(answer) && answer.length <= 32 &&
              answer.every((option) => typeof option === "string" && option.length <= 4096)))) fail("INVALID_ARGUMENT");
        await agent.respondInput(principal, { inputId: id, answers, context: { requestId: request.id } });
      } else {
        await deps.invoke(IPC.invoke.toolResolvePermission, [{ requestId: id, decision: allow ? "allow-once" : "deny" }]);
      }
      const receipt = { chat, decision: id, allow };
      emit(`peer:${request.peer.peerId}`, ask ? "approval.receipt" : "command.receipt", receipt);
      deps.notifyDesktop(chat, true);
      return receipt;
    } catch (error) {
      if (bridgeError(error).code === "NOT_FOUND") fail("STALE");
      throw error;
    } finally {
      historyChanged(chat);
    }
  }

  async function choose(params: Params) {
    const { mode, permissionMode, thinkingLevel } = params;
    const switching = params.providerId !== undefined || params.model !== undefined || params.modelId !== undefined;
    const configuring = switching || mode !== undefined || permissionMode !== undefined || thinkingLevel !== undefined;
    const choosingImage = "imageModel" in params;
    const modelMode = "desktop-config" as const;
    if (params.modelMode !== modelMode && (params.modelMode !== undefined || (!configuring && !choosingImage))) {
      fail("UNSUPPORTED", "The Desktop session selects its own model");
    }

    if (choosingImage && !configuring) {
      if (params.chat !== undefined) await localSession(field(params, "chat"));
      const image = await prepareImageModelChoice(params.imageModel);
      await image.apply();
      return { modelMode, imageModel: image.choice };
    }

    const chat = field(params, "chat");
    const local = await localSession(chat);
    if (!configuring) {
      requireConfigured(local);
      return { modelMode, providerId: local.session.providerId, model: safeLabel(local.session.modelId) };
    }

    requireWritable(local);
    requireIdle(chat);
    const providerId = switching ? field(params, "providerId") : undefined;
    const modelId = switching ? field(params, params.model === undefined ? "modelId" : "model") : undefined;
    if (params.model !== undefined && params.modelId !== undefined && params.modelId !== modelId) fail("INVALID_ARGUMENT");
    if (mode !== undefined && !isField(mode, 128)) fail("INVALID_ARGUMENT");
    if (permissionMode !== undefined && !isGlobalPermissionMode(permissionMode)) fail("INVALID_ARGUMENT");
    if (thinkingLevel !== undefined && !isSessionThinkingLevel(thinkingLevel)) fail("INVALID_ARGUMENT");

    const [models, modes, defaultPermissionMode, image] = await Promise.all([
      switching || thinkingLevel !== undefined ? desktopModels() : [],
      mode !== undefined ? desktopModes() : [],
      readDefaultPermissionMode(),
      choosingImage ? prepareImageModelChoice(params.imageModel) : undefined,
    ]);
    if (mode !== undefined && !modes.some(({ id }) => id === mode)) fail("INVALID_ARGUMENT");
    const current = await localSession(chat);
    requireWritable(current);
    requireIdle(chat);
    const { session } = current;
    const nextProviderId = providerId ?? session.providerId;
    const nextModelId = modelId ?? session.modelId;
    const targetModel = models.find((option) => option.providerId === nextProviderId && option.modelId === nextModelId);
    if (switching && !targetModel) fail("INVALID_ARGUMENT");
    if (thinkingLevel !== undefined && targetModel?.thinkingLevels && !targetModel.thinkingLevels.includes(thinkingLevel)) {
      fail("INVALID_ARGUMENT");
    }

    const nextMode = mode ?? session.mode;
    const nextPermissionMode = permissionMode ?? session.permissionMode;
    const previousThinkingLevel = isSessionThinkingLevel(session.thinkingLevel) ? session.thinkingLevel : "off";
    const nextThinkingLevel = thinkingLevel ?? (switching && targetModel
      ? thinkingLevelOnModelSwitch(previousThinkingLevel, targetModel) : session.thinkingLevel);
    await deps.invoke(IPC.invoke.sessionConfigure, [chat, {
      mode: nextMode, providerId: nextProviderId, modelId: nextModelId, thinkingLevel: nextThinkingLevel,
      permissionMode: nextPermissionMode,
    }]);
    assertCurrent();
    try {
      if (image) await image.apply();
    } finally {
      if (!closed && deps.isCurrent()) {
        deps.notifyDesktop(chat);
        catalogChanged();
      }
    }
    return {
      modelMode, providerId: nextProviderId, model: nextModelId ? safeLabel(nextModelId) : undefined,
      thinkingLevel: nextThinkingLevel, mode: safeLabel(nextMode),
      permissionMode: normalizeGlobalPermissionMode(nextPermissionMode, defaultPermissionMode),
    };
  }

  async function dispatch(request: BridgeRequest, params: Params) {
    const { op, peer } = request;
    switch (op) {
      case "state": {
        const [chats, models, modes, images] = await Promise.all([
          sessionViews({}),
          desktopModels().catch(() => {
            deps.warn("Could not load the Desktop model catalog");
            return [];
          }),
          desktopModes().catch(() => {
            deps.warn("Could not load the Desktop mode catalog");
            return builtinDesktopModes;
          }),
          desktopImageModels().catch(() => {
            deps.warn("Could not load the Desktop image model catalog");
            return undefined;
          }),
        ]);
        return {
          deviceKind: "pi-desktop", engine: "pi-desktop", bridgeProtocol: 1, bridgeVersion: deps.bridgeVersion,
          capabilities: BRIDGE_CAPABILITIES, modelMode: "desktop-config",
          historyIntegrity: 2, historyUpdates: true, chats: chats.slice(0, 500), desktopModels: models, desktopModes: modes,
          ...(images ? { desktopImageModels: images } : {}),
        };
      }
      case "projects": return { projects: (await groups()).map((group) => {
        const meta = organization.read().projectMeta[normalizeProjectKey(group.primaryPath)] ?? {};
        const path = remoteProjectId(group.id);
        return { id: path, path, name: safeLabel(meta.name ?? group.name), archived: meta.archived === true, pinned: meta.pinned ?? group.pinned };
      }) };
      case "workspace-roots": {
        const group = await requireGroup(field(params, "project"));
        const writable = !isArchived(group);
        const roots = rootRecords(group).map(({ path: _path, ...root }) => ({ ...root, writable }));
        return { roots, primaryRootId: roots.find((root) => root.primary)?.id };
      }
      case "workspace.resolveRoot": return resolveWorkspace(params);
      case "sessions.list": {
        const all = await sessionViews(params);
        const cursor = typeof params.cursor === "string" && /^\d{1,6}$/.test(params.cursor) ? Number(params.cursor) : numberField(params, "cursor", 0);
        const limit = Math.max(1, Math.min(100, numberField(params, "limit", 50)));
        return { sessions: all.slice(cursor, cursor + limit), ...(cursor + limit < all.length ? { nextCursor: String(cursor + limit) } : {}) };
      }
      case "sessions.create": {
        const clientId = params.chat === undefined ? request.id : field(params, "chat");
        const group = params.project === undefined || params.project === "" ? undefined : await requireGroup(field(params, "project"));
        const defaults = await host.call<DesktopPermissionSettings & Pick<AppSettings, "defaultModelId" | "defaultProviderId">>("settings.get");
        const id = uuidFromDigest(createHash("sha256").update(JSON.stringify(["pi-iagent-session-v1", deps.ownerId, clientId])).digest("hex"));
        const assertProject = () => {
          assertCurrent();
          if (group && isArchived(group)) fail("FORBIDDEN");
        };
        assertProject();
        const { session } = await deps.invoke(IPC.invoke.sessionCreate, [remoteSessionMutation({
          mode: "agent",
          ...(params.name === undefined ? {} : { title: field(params, "name", 120) }),
          ...(group ? { projectPath: group.primaryPath } : {}),
          providerId: defaults.defaultProviderId, modelId: defaults.defaultModelId,
        }, { idempotentId: id, assertCurrent: assertProject })]) as { session?: SessionSummary };
        assertCurrent();
        if (!session) fail("DESKTOP_UNAVAILABLE");
        deps.notifyDesktop(session.id);
        catalogChanged();
        return presentSession(
          session, group ? remoteProjectId(group.id) : "", sessionArchived({ session, group, project: "" }),
          desktopPermissionDefault(defaults),
        );
      }
      case "sessions.rename":
      case "sessions.archive":
      case "sessions.restore":
      case "sessions.delete": {
        const chat = field(params, "chat");
        const local = await localSession(chat);
        if (op === "sessions.delete" || op === "sessions.archive") requireIdle(chat);
        const authority = remoteSessionMutation({}, { assertCurrent });
        if (op === "sessions.rename") {
          const title = field(params, "name", 120).trim();
          if (!title) fail("INVALID_ARGUMENT");
          await deps.invoke(IPC.invoke.sessionRename, [chat, title, authority]);
          assertCurrent();
          organization.patch({ kind: "session", key: chat, patch: { manualTitle: true } });
        } else if (op === "sessions.delete") {
          await deps.invoke(IPC.invoke.sessionDelete, [chat, authority]);
          resetWatches(chat);
        } else {
          organization.patch({ kind: "session", key: chat, patch: { archived: op === "sessions.archive" } });
        }
        deps.notifyDesktop(chat);
        catalogChanged();
        return { id: local.session.id, ok: true };
      }
      case "history.watch":
      case "history.page":
      case "history.check": {
        if (params.digestVersion !== 2) fail("UNSUPPORTED", "The bridge uses history digest version 2");
        const chat = field(params, "chat");
        if (op === "history.page") return history(await localSession(chat), numberField(params, "before", 0));
        const subscription = field(params, "subscription");
        const key = JSON.stringify([peer.peerId, subscription]);
        const previous = watches.get(key);
        if (op === "history.check") {
          if (previous?.chat !== chat) return { reset: true };
          try {
            await localSession(chat);
            return { reset: watches.get(key) !== previous };
          } catch (error) {
            if (bridgeError(error).code !== "NOT_FOUND") throw error;
            resetWatches(chat);
            return { reset: true };
          }
        }
        const local = await localSession(chat);
        const current = watches.get(key);
        if (current && current.chat !== chat) fail("CONFLICT");
        if (!current && watches.size >= PENDING_WATCHES) {
          const [oldKey, oldest] = watches.entries().next().value!;
          watches.delete(oldKey);
          emit(`peer:${oldest.peer}`, "history.reset", { chat: oldest.chat, subscription: oldest.subscription, digestVersion: 2 });
          if (!readyTurn(oldest.chat) && !watchingPeers(oldest.chat).size) resetWatches(oldest.chat);
        }
        subscribe(chat);
        watches.set(key, { chat, peer: peer.peerId, subscription });
        return history(local, 0);
      }
      case "choose": return choose(params);
      case "send":
      case "session.queue":
      case "session.steer": return turn(request, params, field(params, "chat"));
      case "chat.stop": {
        const chat = field(params, "chat");
        requireWritable(await localSession(chat));
        const active = readyTurn(chat);
        if (!active || (params.expectedTurnId !== undefined && field(params, "expectedTurnId") !== active)) fail("STALE");
        if (agent.iagentApprovalAccess(chat, active, principal, true) !== "allowed") fail("FORBIDDEN");
        const result = await bridge.stopWorkSession({ sessionId: chat, expectedTurnId: active, urgency: "immediate" });
        if (result.status !== "requested") fail("STALE");
        return { ok: true, turnId: active };
      }
      case "command.decide":
      case "ask_user": return decide(request, params, field(params, "chat"));
      case "chat.generatedImage": {
        const chat = field(params, "chat");
        await localSession(chat);
        const { path: scratchPath } = await host.call<{ path: string }>("session.getScratchPath", { sessionId: chat });
        assertCurrent();
        return readRemoteGeneratedImage({
          dataDir, projection, scratchPath, chat, mediaId: field(params, "path"), offset: numberField(params, "offset", 0),
          limit: numberField(params, "limit", IMAGE_CHUNK_BYTES), assertCurrent,
        });
      }
      case "media.upload.begin":
      case "media.upload.chunk":
      case "media.upload.finish":
      case "media.upload.abort": {
        const chat = field(params, "chat");
        if (op === "media.upload.begin" || op === "media.upload.finish") requireWritable(await localSession(chat));
        if (op === "media.upload.begin") return uploads.begin(chat, peer.peerId, field(params, "name", 255), numberField(params, "bytes"));
        const id = field(params, "uploadId");
        if (op === "media.upload.chunk") return uploads.chunk(chat, peer.peerId, id, numberField(params, "offset"), field(params, "data", Math.ceil(IMAGE_CHUNK_BYTES / 3) * 4));
        if (op === "media.upload.finish") return uploads.finish(chat, peer.peerId, id, assertCurrent);
        return uploads.abort(chat, peer.peerId, id);
      }
      default: fail("UNSUPPORTED");
    }
  }

  const serialized = new Set([
    "sessions.rename", "sessions.archive", "sessions.restore", "sessions.delete", "choose",
    "send", "session.queue", "session.steer", "chat.stop", "command.decide", "ask_user",
  ]);
  return {
    async handle(request: BridgeRequest) {
      if (request.generation !== generation || request.peer.ownerId !== deps.ownerId) fail("FORBIDDEN");
      const params = bridgeObject(request.params);
      if (!params) fail("INVALID_ARGUMENT");
      const run = async () => {
        assertCurrent();
        const result = await dispatch(request, params);
        assertCurrent();
        return result;
      };
      try {
        if (!serialized.has(request.op)) return await run();
        const key = request.op === "choose" && params.chat === undefined && "imageModel" in params
          ? "__desktop__" : field(params, "chat");
        return await serialize(key, run);
      } catch (error) {
        throw bridgeError(error);
      }
    },
    catalogChanged,
    approvalsChanged() {
      for (const { chat, peer } of watches.values()) emit(`peer:${peer}`, "history.changed", { chat });
    },
    stopAdmission() {
      if (closed) return;
      closed = true;
      agent.setIagentBinding(undefined);
      deps.onActiveTurns(false);
      offOrganization();
      offWorkspaceGroups();
      if (hostSubscription) agent.unsubscribe(hostSubscription);
      for (const chat of sessions.keys()) resetWatches(chat);
      for (const timer of historyTimers.values()) clearTimeout(timer);
      for (const { handle } of filesystem.values()) handle.close();
      filesystem.clear();
      historyTimers.clear();
      clearTimeout(catalogTimer);
    },
    async dispose() {
      await Promise.all([uploads.dispose(), agent.cancelIagentQueue(principal.subject)]);
    },
  };
}
export type RemoteOperations = ReturnType<typeof createRemoteOperations>;
