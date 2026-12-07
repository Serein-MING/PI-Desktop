import {
  ErrorCodes, IAGENT_ORIGIN, type IagentImageSelection, type IagentLoginResult, type IagentRemoteAction, type IagentStatus, type IagentUpdate,
} from "@pi-desktop/shared";
import { modelInfoFromModelsDev, type ModelsDevCatalog } from "../models-dev-catalog.ts";
import { IagentAccount, type IagentHostCall, type IagentSession } from "./account.ts";
import {
  type IagentCatalog, type IagentGroup, type IagentImageModel, isIagentProvider, parseIagentCatalog, parseIagentGroups, projectIagentCatalog,
} from "./catalog.ts";
import { iagentGroupRate, indexIagentPrices, type IagentPrices } from "./pricing.ts";
import type { IagentRemoteSupervisor } from "./remote/supervisor.ts";
import { createIagentWorkspaceKeys } from "./workspace-keys.ts";

const refreshInterval = 60_000;
const accessAge = 30_000;
const metadataInterval = 6 * 60 * 60_000;
const metadataRetryInterval = 10 * 60_000;
const nowDefault = Date.now;
type Projection = ReturnType<typeof projectIagentCatalog>;
type Snapshot = {
  session: IagentSession;
  catalog: IagentCatalog;
  groups: IagentGroup[];
  projection: Projection;
  accessAt: number;
  syncedAt?: number;
  stale: boolean;
};

function modelUnavailable() {
  return Object.assign(new Error("This Raymond model is no longer available. Select a model from an active group."), {
    errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
  });
}

function defaultImage(images: readonly IagentImageModel[], edit = false) {
  return images.find((image) => /^gpt[-_. ]?image/i.test(image.model)) ??
    images.find((image) => image.protocol !== "grok" || /grok[-_. ]?imagine[-_. ]?edit/i.test(image.model) === edit);
}

function canGenerate(image: IagentImageModel): boolean {
  return image.protocol !== "grok" || !/grok[-_. ]?imagine[-_. ]?edit/i.test(image.model);
}

function findImage(images: readonly IagentImageModel[], choice: unknown): IagentImageModel | undefined {
  if (!choice || typeof choice !== "object" || !("groupId" in choice) || !("model" in choice)) return undefined;
  return images.find((image) => canGenerate(image) && image.group.id === choice.groupId && image.model === choice.model);
}

function imageUnavailable() {
  return Object.assign(new Error("This Raymond image model is unavailable. Choose another model in Settings > Models."), {
    errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
  });
}

function selectedImage(images: readonly IagentImageModel[], choice: IagentImageSelection, edit: boolean) {
  const image = findImage(images, choice);
  if (!image) throw imageUnavailable();
  if (!edit || image.protocol !== "grok") return image;
  const editModel = image.model.replace(/(grok[-_. ]?imagine[-_. ]?)image/i, "$1edit");
  const editEndpoint = images.find((entry) =>
    entry.protocol === "grok" && entry.group.id === image.group.id && entry.model === editModel,
  );
  if (!editEndpoint) throw imageUnavailable();
  return editEndpoint;
}

export function createIagentIntegration(options: {
  call: IagentHostCall;
  language: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onChange?: (update: IagentUpdate) => void;
  createRemote?: (account: IagentAccount) => IagentRemoteSupervisor;
  onBackgroundError?: (area: "metadata" | "pricing") => void;
  modelsDevCatalog?: Pick<ModelsDevCatalog, "ensureLoaded" | "findModel" | "refresh">;
}) {
  const now = options.now ?? nowDefault;
  const account: IagentAccount = new IagentAccount({
    ...options,
    onInvalidate: (session): Promise<void> | undefined => remote?.invalidateAccount(session),
  });
  const remote: IagentRemoteSupervisor | undefined = options.createRemote?.(account);
  const keys = createIagentWorkspaceKeys(account, options.call, now);
  let snapshot: Snapshot | undefined;
  let pending: { session: IagentSession; promise: Promise<void> } | undefined;
  let attemptedAt = -Infinity;
  let nextMetadataAt = -Infinity;
  let pricing: { session: IagentSession; attemptedAt: number; data?: IagentPrices; pending?: Promise<void> } | undefined;
  let catalogVersion = "";

  function publicStatus(session: IagentSession | undefined): IagentStatus {
    const current = snapshot?.session === session && !session?.expired ? snapshot : undefined;
    const images = current?.projection.images ?? [];
    const image = defaultImage(images);
    const prices = pricing?.session === session ? pricing?.data : undefined;
    return {
      account: session?.user,
      sync: session?.expired ? "expired" : current?.stale ? "stale" : current?.syncedAt !== undefined ? "ready" : "idle",
      syncedAt: current?.syncedAt,
      groups: current?.projection.providers.map((provider) => ({ id: provider.id, name: provider.name, models: provider.models.length })) ?? [],
      image: image && { group: image.group.name, model: image.model },
      imageModels: images.filter(canGenerate).map(({ group, model }) => {
        const rate = iagentGroupRate(group, prices);
        return {
          groupId: group.id, group: group.name, model,
          ...(typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? { rate } : {}),
        };
      }),
    };
  }

  function publish(session: IagentSession | undefined, onlyIfChanged = false) {
    remote?.observeAccount(session);
    const projection = snapshot?.session === session && !session?.expired ? snapshot?.projection : undefined;
    const status = publicStatus(session);
    const updated = JSON.stringify({
      providers: projection?.providers.map(({ id, name, models, apiStyle, iagentRate }) => ({
        id, name, models, apiStyle, iagentRate, choices: projection.models.get(id),
      })) ?? [],
      imageModels: status.imageModels,
    });
    const catalogChanged = updated !== catalogVersion;
    catalogVersion = updated;
    if (catalogChanged || !onlyIfChanged) options.onChange?.({ status, catalogChanged });
  }

  function project(session: IagentSession, groups: IagentGroup[], catalog: IagentCatalog) {
    return projectIagentCatalog(session.user.id, groups, catalog, now(), (provider, modelId) => {
      const published = options.modelsDevCatalog?.findModel({
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
      return published && modelInfoFromModelsDev(published, provider.id);
    }, pricing?.session === session ? pricing.data : undefined);
  }

  function reproject(session: IagentSession | undefined) {
    if (!session || snapshot?.session !== session) return;
    if (!session.expired) snapshot.projection = project(session, snapshot.groups, snapshot.catalog);
    publish(session, !session.expired);
  }

  async function refreshMetadata() {
    const metadata = options.modelsDevCatalog;
    if (!metadata || now() < nextMetadataAt) return;
    nextMetadataAt = now() + metadataRetryInterval;
    await metadata.ensureLoaded();
    const refreshed = await metadata.refresh();
    if (refreshed) nextMetadataAt = now() + metadataInterval;
    else options.onBackgroundError?.("metadata");
    if (refreshed) reproject(await account.session());
  }

  function refreshPricing(session: IagentSession, force: boolean) {
    if (pricing?.session === session && (pricing.pending || !force && now() - pricing.attemptedAt < refreshInterval)) return;
    const request: NonNullable<typeof pricing> = {
      session, attemptedAt: now(), data: pricing?.session === session ? pricing.data : undefined,
    };
    pricing = request;
    request.pending = Promise.allSettled([
      account.authenticated<unknown>(session, "/api/v1/groups/rates"),
      account.authenticated<unknown>(session, "/api/v1/model-plaza"),
      account.publicChannels(force),
    ]).then(async ([rates, plaza, channels]) => {
      if (pricing !== request || await account.session() !== session || pricing !== request) return;
      request.data = indexIagentPrices(
        rates.status === "fulfilled" ? rates.value : undefined,
        plaza.status === "fulfilled" ? plaza.value : undefined,
        channels.status === "fulfilled" ? channels.value : undefined,
      );
      reproject(session);
    }).catch(() => options.onBackgroundError?.("pricing")).finally(() => { request.pending = undefined; });
  }

  async function load(session: IagentSession, force: boolean) {
    attemptedAt = now();
    const [membership, published] = await Promise.allSettled([
      account.authenticated<unknown>(session, "/api/v1/groups/available").then(parseIagentGroups),
      account.catalog(force).then(parseIagentCatalog),
      options.modelsDevCatalog?.ensureLoaded(),
    ]);
    const current = await account.session();
    if (current !== session) return;
    if (session.expired) {
      snapshot = undefined;
      publish(session);
      return;
    }
    const old = snapshot?.session === session ? snapshot : undefined;
    const groups = membership.status === "fulfilled" ? membership.value : old?.groups ?? [];
    const catalog = membership.status === "fulfilled" && published.status === "fulfilled"
      ? published.value : old?.catalog ?? { models: [] };
    const stale = membership.status !== "fulfilled" || published.status !== "fulfilled";
    snapshot = {
      session, groups, catalog, stale,
      projection: project(session, groups, catalog),
      accessAt: membership.status === "fulfilled" ? now() : old?.accessAt ?? -Infinity,
      syncedAt: stale ? old?.syncedAt : now(),
    };
    publish(session);
  }

  async function refresh(force = false, forDispatch = false): Promise<IagentStatus> {
    const session = await account.session();
    if (!session || session.expired) return publicStatus(session);
    void refreshMetadata().catch(() => options.onBackgroundError?.("metadata"));
    refreshPricing(session, force);
    if (pending?.session === session) await pending.promise;
    else if (force || !snapshot || snapshot.session !== session ||
      now() - attemptedAt >= refreshInterval || forDispatch && now() - snapshot.accessAt >= accessAge) {
      const promise = load(session, force);
      pending = { session, promise };
      try { await promise; } finally { if (pending?.promise === promise) pending = undefined; }
    }
    return publicStatus(await account.session());
  }

  async function forDispatch() {
    await refresh(false, true);
    const session = await account.session();
    if (!session || session.expired || snapshot?.session !== session ||
      now() - snapshot.accessAt >= accessAge) return undefined;
    return snapshot;
  }

  async function key(session: IagentSession, group: IagentGroup, purpose: "chat" | "media") {
    return keys.resolve(session, group, purpose, async () => {
      const groups = parseIagentGroups(await account.authenticated(session, "/api/v1/groups/available"));
      if (!groups.some((item) => item.id === group.id && item.status === "active" &&
        item.platform === group.platform && (purpose === "media" || !item.claude_code_only))) throw modelUnavailable();
    });
  }

  return {
    remote,
    async remoteStatus() {
      const session = await account.session();
      if (!remote || !session || session.expired) return null;
      return { ownerId: session.user.id, status: remote.status(session.user.id) };
    },
    async remoteAction(action: IagentRemoteAction | undefined) {
      const session = await account.session();
      if (!remote || !session || !action || action.ownerId !== session.user.id) throw new Error("Raymond account changed");
      account.assertSession(session);
      switch (action.kind) {
        case "enable":
          if (typeof action.enabled === "boolean") return remote.setEnabled(session, action.enabled);
          break;
        case "desktop-approvals":
          if (typeof action.allowed === "boolean") return remote.setAllowDesktopApprovals(session, action.allowed);
          break;
        case "retry": return remote.retry(session);
        case "disconnect": return remote.disconnect(session);
      }
      throw new Error("Invalid Raymond remote action");
    },
    async status() { return publicStatus(await account.session()); },
    async reapplyMetadata() { reproject(await account.session()); },
    refresh,
    async login(input: { email?: unknown; password?: unknown } | undefined): Promise<IagentLoginResult> {
      const result = await account.login(input?.email, input?.password);
      return result.requiresTwoFactor ? result : { requiresTwoFactor: false, status: await refresh(true) };
    },
    async confirm(input: { challengeId?: unknown; code?: unknown } | undefined) {
      await account.confirm(input?.challengeId, input?.code);
      return refresh(true);
    },
    async logout() {
      await account.logout();
      snapshot = undefined;
      pricing = undefined;
      publish(undefined);
      return publicStatus(undefined);
    },
    providers() {
      return !snapshot?.session.expired ? snapshot?.projection.providers ?? [] : [];
    },
    async resolveChat(providerId: string, selectedModel: string) {
      if (!isIagentProvider(providerId)) throw modelUnavailable();
      const current = await forDispatch();
      const group = current?.projection.routes.get(providerId);
      const provider = current?.projection.providers.find(({ id }) => id === providerId);
      const model = provider?.models.find(({ id }) => id.toLowerCase() === selectedModel.toLowerCase());
      if (!current || !group || !provider || !model) throw modelUnavailable();
      const value = await key(current.session, group, "chat");
      account.assertSession(current.session);
      const latest = snapshot?.projection.providers.find(({ id }) => id === providerId);
      if (!latest || latest.apiStyle !== provider.apiStyle || !latest.models.some(({ id }) => id === model.id)) throw modelUnavailable();
      return { provider: latest, modelId: model.id, value };
    },
    modelChoices(providerId: string) {
      return !snapshot?.session.expired ? snapshot?.projection.models.get(providerId) ?? [] : [];
    },
    async setImageModel(input: { accountId?: unknown; choice?: unknown } | undefined) {
      const session = await account.session();
      if (!session || session.expired || input?.accountId !== session.user.id) throw imageUnavailable();
      const images = snapshot?.session === session ? snapshot.projection.images : [];
      const image = input.choice === null ? null : findImage(images, input.choice);
      if (image === undefined) throw imageUnavailable();
      const selection: IagentImageSelection | null = image && {
        accountId: session.user.id, groupId: image.group.id, model: image.model,
      };
      account.assertSession(session);
      await options.call("settings.set", { iagentImageGeneration: selection });
      return selection;
    },
    async imageEndpoint(edit: boolean, choice?: IagentImageSelection | null) {
      const current = await forDispatch();
      if (!current) return undefined;
      const images = current.projection.images;
      const selected = choice?.accountId === current.session.user.id
        ? selectedImage(images, choice, edit)
        : defaultImage(images, edit);
      if (!selected) return undefined;
      const { group, model, protocol } = selected;
      const apiKey = await key(current.session, group, "media");
      const assertCurrent = () => {
        account.assertSession(current.session);
        if (!snapshot?.projection.images.some((image) => image.group.id === group.id && image.model === model &&
          image.protocol === protocol)) throw modelUnavailable();
      };
      assertCurrent();
      return {
        endpoint: {
          providerId: `iagent-image:${current.session.user.id}:${group.id}`,
          vendorKey: "iagent", baseUrl: `${IAGENT_ORIGIN}/v1`, modelId: model, apiKey, authKind: "api_key",
          headers: { "Accept-Language": options.language() },
          iagentProtocol: protocol,
        },
        assertCurrent,
      };
    },
  };
}

export type IagentIntegration = ReturnType<typeof createIagentIntegration>;
