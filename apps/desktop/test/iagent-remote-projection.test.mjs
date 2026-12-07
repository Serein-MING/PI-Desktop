import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentHost } from "@pi-desktop/agent-host";
import { sessionWorkspaceIdentity } from "@pi-desktop/host-runtime";
import { IPC, THINKING_LEVELS, trustedExtensionAgentProviderId } from "@pi-desktop/shared";
import {
  createRemoteDeltaProjection, createRemoteHistoryProjection, projectRemoteText,
} from "../electron/main/iagent/remote/history-projection.ts";
import { createSystemPowerSaveBlockerController } from "../electron/main/keep-awake.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createRemoteOperations } = await import("../electron/main/iagent/remote/operations.ts");
const { getLanOrganization } = await import("../electron/main/lan-webui/organization.ts");
const { remoteSessionMutationFor } = await import("../electron/main/iagent/remote/session-mutation.ts");

const deviceId = "A".repeat(43);

test("wire projection keeps physical sequence/cursor and omits Desktop views without rewriting rows", () => {
  const projection = createRemoteHistoryProjection(Buffer.alloc(32, 7), deviceId);
  const messages = [
    { id: "a", role: "assistant", content: 'Hello\n::visualize{"path":"/private/visualizations/chat/x.html"}', modelId: "desktop-model", providerId: "iagent:42:123", responseDurationMs: 25 },
    { id: "b", role: "system", content: "private system instructions" },
    {
      id: "c", role: "assistant",
      content: 'Start <gen-ui data-title="a > b"><img src="file:///private/a" />hidden HTML</gen-ui> <browser-view ref="handle-22">secret</browser-view> <live-voice url="ws://127.0.0.1">phone</live-voice> <plugin-view data-id="plugin-4"/> End',
    },
    { id: "d", role: "tool", toolName: "GenerateImages", toolResult: { kind: "generated-images", results: [{ status: "succeeded", path: "/private/data/scratch/chat/generated-test.png", mimeType: "image/png" }] } },
    { id: "e", role: "assistant", parentToolCallId: "nested", content: "private nested content" },
  ];
  const original = structuredClone(messages);
  const result = projection.page("chat", { messages, messageStart: 9, hasMoreBefore: true });
  assert.deepEqual(result.messages.map(({ seq }) => seq), [10, 12, 13]);
  assert.equal(result.nextBefore, 9);
  assert.deepEqual(result.messages[0].source, { model: "desktop-model", groupId: "123", durationMs: 25 });
  assert.equal(result.messages[1].text, "Start [Desktop visualization] [Desktop browser view] [Desktop live voice] [Desktop plugin view] End");
  assert.equal(result.messages[2].tool, "GenerateImages");
  const image = result.messages[2].images[0];
  const encoded = new URL(image.previewUrl).hash.slice("#pi-image=".length);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url")), { deviceId, chat: "chat", mediaId: image.mediaId });
  assert.deepEqual(JSON.parse(result.messages[2].text).images, result.messages[2].images);
  assert.equal(projection.image("other", image.mediaId), undefined);
  assert.equal(projection.image("chat", image.mediaId).name, "generated-test.png");
  assert.doesNotMatch(JSON.stringify(result), /private|handle-22|plugin-4|localhost/);
  assert.deepEqual(messages, original);
});

test("GenerateImages history accepts runtime results and older serialized payloads", () => {
  const projection = createRemoteHistoryProjection();
  const payload = (name) => ({
    kind: "generated-images",
    results: [
      { status: "succeeded", path: `/private/${name}`, mimeType: "image/png" },
      { status: "failed", path: "/private/generated-failed.png", mimeType: "image/png" },
      { status: "succeeded", path: "/private/generated-unsupported.svg", mimeType: "image/svg+xml" },
      { status: "succeeded", path: "/private/not-generated.png", mimeType: "image/png" },
    ],
  });
  const parts = [
    null,
    { type: "text", text: "not JSON" },
    { type: "text", text: JSON.stringify({ kind: "generated-images", results: {} }) },
    { type: "text", text: JSON.stringify(payload("generated-text.png")) },
  ];
  const results = [
    { content: parts, details: payload("generated-details.png") },
    { content: parts, details: [] },
    { content: payload("generated-legacy.png") },
    JSON.stringify(payload("generated-json.png")),
    { ...payload("generated-root.png"), content: [{ type: "text", text: "other text" }] },
  ];
  const { messages } = projection.page("chat", { messages: results.map((toolResult, index) => ({
    id: String(index), role: "tool", toolName: "GenerateImages", toolResult,
  })) });
  assert.deepEqual(messages.map(({ tool, images }) => [tool, images?.map(({ name }) => name)]), [
    ["GenerateImages", ["generated-details.png"]],
    ["GenerateImages", ["generated-text.png"]],
    ["GenerateImages", ["generated-legacy.png"]],
    ["GenerateImages", ["generated-json.png"]],
    ["GenerateImages", ["generated-root.png"]],
  ]);
  const read = projection.page("chat", { messages: [
    { id: "other", role: "tool", toolName: "Read<script>secret</script>", content: "tool output" },
  ] }).messages[0];
  assert.equal(read.tool, "Read");
  assert.equal(read.text, "Read");
});

test("user attachment markers contain safe names and stable, chat-scoped image IDs", () => {
  const seed = Buffer.alloc(32, 9);
  const projection = createRemoteHistoryProjection(seed);
  const ref = `attachments/${"a".repeat(64)}`;
  const name = "截图 [1] (final).png";
  const detail = { messages: [{
    id: "user", role: "user", content: "Please review.", attachments: [
      { kind: "image", name: `C:\\private\\${name}`, ref, size: 10 },
      { kind: "file", name: "/private/notes.txt", ref: "/private/notes.txt" },
      { kind: "image", name: "drawing.svg", ref: "/private/drawing.svg", mimeType: "image/svg+xml" },
      { kind: "session", name: "Private session", ref: "other" },
    ],
  }] };
  const page = projection.page("chat", detail);
  const imageId = projection.imageId("chat", `att:${ref}`);
  assert.equal(page.messages[0].text, [
    "Please review.\n",
    `[附件 · ${encodeURIComponent(name)}](iagent-media:${imageId})`,
    "[附件 · notes.txt](iagent-file-ref:file)",
    "[附件 · drawing.svg](iagent-file-ref:image)",
  ].join("\n"));
  assert.deepEqual(page.messages[0].attachments, [
    { kind: "image", name, size: 10 },
    { kind: "file", name: "notes.txt" },
    { kind: "image", name: "drawing.svg" },
  ]);
  assert.deepEqual(projection.image("chat", imageId), { path: ref, name, mimeType: "image/png", source: "attachment" });
  assert.equal(projection.image("other", imageId), undefined);
  assert.deepEqual(createRemoteHistoryProjection(seed).page("chat", detail), page);
  assert.doesNotMatch(JSON.stringify(page), /private|secret|attachments\//i);
});

test("long user text and filenames keep complete attachment markers within the history limit", () => {
  const projection = createRemoteHistoryProjection();
  const attachments = Array.from({ length: 21 }, (_, index) => ({
    kind: "image", name: "图".repeat(254) + "🌄.png", ref: `attachments/${String(index).padStart(64, "0")}`,
  }));
  const { messages: [row] } = projection.page("chat", { messages: [
    { id: "user", role: "user", content: "a".repeat(16_384), attachments },
  ] });
  assert.ok(row.text.length <= 16_384);
  const lines = row.text.split("\n\n").at(-1).split("\n");
  assert.equal(lines.length, 20);
  assert.equal(row.attachments.length, 20);
  for (const [index, line] of lines.entries()) {
    const id = projection.imageId("chat", `att:${attachments[index].ref}`);
    assert.ok(line.endsWith(`](iagent-media:${id})`));
    assert.ok(decodeURIComponent(line).startsWith("[附件 · 图"));
  }
});

test("streaming projection buffers incomplete quoted tags and never flashes their private contents", () => {
  const delta = createRemoteDeltaProjection();
  const fragments = [
    'Start <gen-', 'ui title="part > tag" ref="file:///Private/', 'secret">secret body',
    '</gen-ui> now open http://local', 'host:445/secret or https://example.test/topic',
  ];
  const visible = fragments.map((text) => delta(text, true, true)?.text).filter(Boolean);
  const final = delta("", true, false)?.text;
  assert.equal(final, "Start [Desktop visualization] now open [Local content] or https://example.test/topic");
  assert.doesNotMatch(visible.join(" "), /secret|Private|http:\/\/local|part > tag/);
  assert.equal(projectRemoteText("Answer\n> ::visualize{\"path\":\"C:\\\\Users\\\\owner\\\\x.html\"}"), "Answer\n[Desktop visualization]");
  assert.equal(projectRemoteText("<plugin-view id='private'>unfinished"), "[Desktop plugin view]");
  assert.equal(projectRemoteText("http://192.168.1.5/debug wss://[fd12:34::5]/private"), "[Local content] [Local content]");
});

async function operationsFixture(t, { supportsImageModels = true } = {}) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "pi-iagent-operations-")));
  const project = join(dataDir, "project");
  const scratch = join(dataDir, "scratch", "chat-1");
  await mkdir(project);
  await mkdir(scratch, { recursive: true });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const group = {
    id: "group-1", name: "Project", primaryPath: project, roots: [{ path: project, name: "Project", position: 0 }], pinned: false,
  };
  const record = {
    id: "chat-1", mode: "agent", projectPath: project, title: "Example", providerId: "custom-provider", modelId: "custom-model",
    thinkingLevel: "off", permissionMode: "inherit", messageCount: 2, updatedAt: "2026-12-06T00:00:00Z",
  };
  const records = new Map([[record.id, record]]);
  const settings = { defaultProviderId: "custom-provider", defaultModelId: "custom-model" };
  const providers = [
    { id: "custom-provider", name: "Custom", enabled: true, models: [{ id: "custom-model" }] },
  ];
  const modeCatalog = { modes: [], diagnostics: [], directory: dataDir };
  const iagentStatus = { sync: "ready", groups: [], imageModels: [] };
  const cachedModels = new Map();
  const modelReads = [];
  const focusedReads = [];
  const configurationWrites = [];
  const imageWrites = [];
  const settingsWrites = [];
  const notifications = [];
  const warnings = [];
  const prompts = [];
  const steers = [];
  const answers = [];
  const events = [];
  const grants = [];
  const pendingPermissions = [];
  const blockers = [];
  let allowDesktop = true;
  let current = true;
  let increment = 0;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH7kAAAAASUVORK5CYII=", "base64");
  const imagePath = join(scratch, "generated-test.png");
  await writeFile(imagePath, png);
  const messages = [
    { id: "first", role: "assistant", content: "<browser-view src='file:///private'>hidden</browser-view>" },
    { id: "image", role: "tool", toolName: "GenerateImages", toolResult: { kind: "generated-images", results: [{ status: "succeeded", path: imagePath, mimeType: "image/png" }] } },
  ];
  const agentHost = new AgentHost({
    sessions: {
      async get(id) {
        const session = records.get(id);
        return session ? { ...session, workspaceIdentity: sessionWorkspaceIdentity(session), permissionMode: "auto" } : null;
      },
      history: async () => ({ items: [], hasMore: false }),
    },
    runtime: {
      async prompt(request) {
        prompts.push(request);
        const turnId = `turn-${++increment}`;
        agentHost.noteRuntimeTurnOrigin(request.sessionId, turnId, request.principal, request.permissionCeiling);
        agentHost.ingest({ sessionId: request.sessionId, turnId, ts: Date.now(), event: { type: "agent_start" } });
        return { turnId };
      },
      async steer(request) { steers.push(request); return { accepted: true }; },
      stop: async () => ({ requested: true }), abort: async () => {},
      async respondInput(input) { answers.push(input); },
    },
    approvals: { resolveTool: async () => {}, resolveContract: async () => {} },
  });
  const ops = createRemoteOperations({
    dataDir, ownerId: 42, deviceId, generation: "current", bridgeVersion: "1.2.3", mediaSeed: Buffer.alloc(32, 7),
    host: {
      async call(method, params) {
        if (method === "project.groups.list") return { groups: [group] };
        if (method === "session.list") return { sessions: [...records.values(), { id: "outside", projectPath: "/private/outside" }] };
        if (method === "settings.get") return settings;
        if (method === "settings.set") {
          settingsWrites.push(params);
          Object.assign(settings, params);
          return { ok: true };
        }
        if (method === "session.getScratchPath") return { path: scratch };
        if (method === "session.get") {
          const session = records.get(params.id);
          if (params.messageAround) {
            focusedReads.push(params.id);
            return { session: null };
          }
          if (!session) return { session: null };
          return session.messageCount === 0
            ? { session: { ...session, messages: [] } }
            : { session: { ...session, messages, messageStart: 4, hasMoreBefore: true } };
        }
        assert.fail(method);
      },
    },
    bridge: {
      agentHost,
      pendingInteractiveRequests: async () => ({ asks: [], permissions: [...pendingPermissions] }),
      async stopWorkSession({ sessionId, expectedTurnId }) {
        agentHost.endTurn(sessionId, expectedTurnId, "interrupted");
        return { status: "requested" };
      },
    },
    async invoke(channel, entries) {
      if (channel === IPC.invoke.providersList) return { providers };
      if (channel === IPC.invoke.modesCatalog) return modeCatalog;
      if (channel === IPC.invoke.providersListModels) {
        const [{ providerId, source }] = entries;
        assert.equal(source, "cache");
        modelReads.push(providerId);
        const models = cachedModels.get(providerId) ?? [];
        if (models instanceof Error) throw models;
        return { models };
      }
      if (channel === IPC.invoke.sessionConfigure) {
        const [id, config] = entries;
        configurationWrites.push([id, config]);
        const session = records.get(id);
        Object.assign(session, config);
        return { session };
      }
      if (channel === IPC.invoke.sessionCreate) {
        const [input] = entries;
        const authority = remoteSessionMutationFor(input);
        authority.assertCurrent();
        const session = { ...record, ...input, id: authority.idempotentId, messageCount: 0 };
        records.set(session.id, session);
        return { session };
      }
      if (channel === IPC.invoke.sessionRename) {
        const [id, title, authority] = entries;
        remoteSessionMutationFor(authority).assertCurrent();
        records.get(id).title = title;
        return {};
      }
      if (channel === IPC.invoke.sessionDelete) {
        records.delete(entries[0]);
        return {};
      }
      if (channel === IPC.invoke.toolResolvePermission) {
        grants.push(entries[0]);
        pendingPermissions.splice(pendingPermissions.findIndex((entry) => entry.requestId === entries[0].requestId), 1);
        return {};
      }
      assert.fail(channel);
    },
    iagentImages: supportsImageModels ? {
      async status() { return iagentStatus; },
      async setImageModel({ accountId, choice }) {
        imageWrites.push({ accountId, choice });
        const selection = choice && { accountId, ...choice };
        settings.iagentImageGeneration = selection;
        return selection;
      },
    } : undefined,
    activeTurns: new Map(), isCurrent: () => current, allowDesktopApprovals: () => allowDesktop,
    emit: (...args) => events.push(args), onActiveTurns: (value) => blockers.push(value),
    notifyDesktop: (id) => notifications.push(id), warn: (message) => warnings.push(message),
  });
  t.after(async () => { current = false; ops.stopAdmission(); await ops.dispose(); });
  const request = (op, params = {}, peerId = "browser-1") => ops.handle({
    type: "request", id: `${op}-42`, generation: "current", peer: { peerId, ownerId: 42 }, op, params,
  });
  const ingest = (type, fields, turnId) => agentHost.ingest({ sessionId: "chat-1", turnId, ts: Date.now(), event: { type, ...fields } });
  return {
    ops, request, records, agentHost, prompts, steers, answers, events, grants, pendingPermissions, blockers,
    providers, settings, modeCatalog, iagentStatus, cachedModels, modelReads, focusedReads,
    configurationWrites, imageWrites, settingsWrites, notifications, warnings,
    ingest, png, project, dataDir, scratch, messages, getOrganization: () => getLanOrganization(dataDir),
    closeBinding: () => { current = false; ops.stopAdmission(); },
    setApprovals: (enabled) => { allowDesktop = enabled; ops.approvalsChanged(); },
  };
}

test("allowlisted RPCs scope roots, preserve active model, and reuse sidebar patches", { timeout: 5_000 }, async (t) => {
  const fx = await operationsFixture(t);
  const { request } = fx;
  const project = "/pi-desktop/group-1";
  const { projects } = await request("projects");
  assert.deepEqual(projects, [{ id: project, path: project, name: "Project", archived: false, pinned: false }]);
  const { roots, primaryRootId } = await request("workspace-roots", { project });
  assert.equal(roots[0].id, primaryRootId);
  assert.equal(roots[0].writable, true);
  assert.equal(roots[0].path, undefined);
  const root = await request("workspace.resolveRoot", { project, rootId: primaryRootId, access: "git-write" });
  assert.equal(root.rootId, primaryRootId);
  assert.equal(root.rootPath, fx.project);
  assert.equal(root.generation, "current");
  assert.deepEqual(await request("workspace.resolveRoot", { project, rootId: primaryRootId, access: "git-read" }), root);
  await assert.rejects(request("workspace.resolveRoot", { project, rootId: "../private", access: "read" }), { code: "NOT_FOUND" });
  assert.deepEqual((await request("state")).chats.map(({ id }) => id), ["chat-1"]);
  await assert.rejects(request("secrets.getForRuntime"), { code: "UNSUPPORTED" });

  const session = await request("sessions.create", { chat: "web-nonce", project });
  assert.equal((await request("sessions.create", { chat: "web-nonce", project })).id, session.id);
  await request("sessions.rename", { chat: session.id, name: "Renamed" });
  await request("sessions.archive", { chat: session.id });
  assert.equal(fx.getOrganization().read().sessionMeta[session.id].archived, true);
  assert.equal((await request("sessions.list", { project, archived: true })).sessions[0].title, "Renamed");
  await request("sessions.restore", { chat: session.id });
  await request("sessions.delete", { chat: session.id });
  assert.equal(fx.records.has(session.id), false);
  assert.deepEqual(await request("choose", { chat: "chat-1", modelMode: "desktop-config" }), {
    modelMode: "desktop-config", providerId: "custom-provider", model: "custom-model",
  });
  delete fx.records.get("chat-1").modelId;
  await assert.rejects(request("send", { chat: "chat-1", turn: "unconfigured", text: "Hi" }), { code: "MODEL_NOT_CONFIGURED" });
});

test("the first remote send on a new session skips the focused transcript read", { timeout: 5_000 }, async (t) => {
  const { request, focusedReads, prompts } = await operationsFixture(t);
  const { id: chat } = await request("sessions.create", { chat: "new-chat" });
  const input = { chat, turn: "first-turn", text: "Start here" };
  const receipt = await request("send", input);
  assert.equal(receipt.accepted, true);
  assert.deepEqual(await request("send", input), receipt);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, chat);
  assert.deepEqual(focusedReads, []);
});

test("a focused transcript read that returns a null session allows the remote send", { timeout: 5_000 }, async (t) => {
  const { request, focusedReads, prompts } = await operationsFixture(t);
  const chat = "chat-1";
  const receipt = await request("send", { chat, text: "Continue after a missing message" });
  assert.equal(receipt.accepted, true);
  assert.deepEqual(focusedReads, [chat]);
  assert.equal(prompts[0].sessionId, chat);
});

test("state lists only saved selectable Desktop models and safe display fields", { timeout: 5_000 }, async (t) => {
  const { request, providers, settings, cachedModels, modelReads, warnings } = await operationsFixture(t);
  const extensionId = trustedExtensionAgentProviderId("plugin/agent");
  const secretFields = {
    apiKey: "fixture-api-key", secretRef: "fixture-secret-ref", oauthToken: "fixture-token",
    baseUrl: "https://fixture.internal/v1",
  };
  providers.push(
    {
      id: "vision-provider", name: "Vision <script>private markup</script>", enabled: true,
      models: [{ id: "route/vision", alias: "Vision model" }, { id: "unlisted" }, { id: "gpt-image-1" }], ...secretFields,
    },
    { id: "offline", name: "Offline", enabled: true, defaultModelId: "legacy-model" },
    { id: "empty", name: "Empty", enabled: true, models: [] },
    { id: "disabled", name: "Disabled", enabled: false, defaultModelId: "disabled-model" },
    { id: extensionId, name: "Extension", enabled: true, defaultModelId: "extension-model" },
  );
  settings.imageGeneration = { providerId: "vision-provider", modelId: "gpt-image-1" };
  cachedModels.set("vision-provider", [
    { modelId: "route/vision", displayName: "Published name", capabilities: ["vision"], provider: secretFields, ...secretFields },
    { modelId: "unlisted", discoveryState: "unlisted" },
    { modelId: "discovered-only", capabilities: ["text"] },
  ]);
  cachedModels.set("offline", new Error("cache failed at https://fixture.internal/v1"));

  const state = await request("state");
  assert.equal(state.modelMode, "desktop-config");
  assert.deepEqual(state.capabilities, [
    "sessions.list", "sessions.organize", "history.v2", "turn.send", "turn.queue", "turn.steer",
    "turn.stop", "approval.tool", "approval.ask", "workspace.roots", "files.read", "files.write",
    "git.review", "git.write", "media.generated", "media.upload", "model.desktop-config",
  ]);
  assert.equal(state.chats[0].providerId, "custom-provider");
  assert.equal(state.chats[0].model, "custom-model");
  assert.deepEqual(state.desktopModels, [
    { providerId: "custom-provider", providerName: "Custom", modelId: "custom-model", modelName: "custom-model" },
    { providerId: "vision-provider", providerName: "Vision", modelId: "route/vision", modelName: "Vision model", supportsVision: true },
    { providerId: "offline", providerName: "Offline", modelId: "legacy-model", modelName: "legacy-model" },
  ].map((option) => ({ ...option, supportsReasoning: true, thinkingLevels: ["omit", ...THINKING_LEVELS] })));
  assert.doesNotMatch(JSON.stringify(state.desktopModels), /apiKey|secretRef|oauthToken|baseUrl|fixture-|fixture\.internal/);
  assert.deepEqual(modelReads, ["custom-provider", "vision-provider", "offline"]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /fixture\.internal/);
});

test("state caps the Desktop model catalog at 500 selectable IDs", { timeout: 5_000 }, async (t) => {
  const { request, providers } = await operationsFixture(t);
  providers[0].models = [
    { id: "http://127.0.0.1:8080/private" },
    ...Array.from({ length: 501 }, (_, index) => ({ id: `model-${index}` })),
  ];
  const { desktopModels } = await request("state");
  assert.equal(desktopModels.length, 500);
  assert.equal(desktopModels[0].modelId, "model-0");
  assert.equal(desktopModels.at(-1).modelId, "model-499");
});

test("state projects native composer catalogs and the session's inherited permission", { timeout: 5_000 }, async (t) => {
  const { request, providers, cachedModels, records, settings, modeCatalog, iagentStatus } = await operationsFixture(t);
  const providerId = "iagent:42:7";
  providers.push({
    id: providerId, name: "iAgent group", managedBy: "iagent", vendorKey: " openai ", iagentRate: 1.25,
    models: [{ id: "reasoning-model", thinkingLevels: ["high", "off", "low"] }],
  });
  cachedModels.set(providerId, [{
    modelId: "reasoning-model", catalogSource: "models.dev", capabilities: ["vision"], reasoning: false, contextWindow: 200_000,
    iagentChatPrice: {
      source: "reference", unit: "million-tokens", tiers: [
        { label: "Standard<script>hidden price label</script>", minTokens: 0, maxTokens: 200_000, input: 1.25, output: 4.5, private: "ignored" },
        { minTokens: 200_000, maxTokens: null, input: 2.5, output: 9 },
      ],
    },
  }]);
  providers[0].supportedThinkingLevels = ["off", "medium"];
  providers[0].iagentRate = NaN;
  providers[0].models.push(
    { id: "plain-model", thinkingLevels: [] },
    { id: "manual-off-model", thinkingLevels: ["off"] },
  );
  cachedModels.set("custom-provider", [
    { modelId: "custom-model", catalogSource: "models.dev", capabilities: ["reasoning"] },
    { modelId: "plain-model", catalogSource: "models.dev", capabilities: ["text"], contextWindow: 1.5 },
    { modelId: "manual-off-model", capabilities: ["reasoning"] },
  ]);
  Object.assign(records.get("chat-1"), { mode: "goal", thinkingLevel: "omit" });
  records.set("legacy", { id: "legacy", mode: "", thinkingLevel: "unknown", permissionMode: "auto" });
  settings.permissionMode = "accept-edits";
  const mode = { source: "user", available: true, description: "" };
  modeCatalog.modes.push(
    { ...mode, id: "review", label: "Review<script>hidden mode label</script>", description: "http://localhost:4000/private" },
    { ...mode, id: "unavailable", label: "Unavailable", available: false },
    { ...mode, id: "reserved", label: "Reserved", reserved: true },
    { ...mode, id: "plan", label: "Shadowed builtin" },
    { ...mode, id: "bad mode", label: "Invalid" },
    { ...mode, id: "other-builtin", label: "Other builtin", source: "builtin" },
  );
  const firstImage = { groupId: 7, group: "Studio", model: "image-one", rate: 1.25 };
  const secondImage = { groupId: 9, group: "Alternative", model: "image-two" };
  iagentStatus.image = { group: firstImage.group, model: firstImage.model };
  iagentStatus.imageModels.push(
    { ...firstImage, group: "Studio<script>hidden group</script>", apiKey: "ignored" }, { ...secondImage, rate: Infinity },
    { groupId: -1, group: "Invalid group", model: "image-three" },
    { groupId: 12, group: "Unsafe ID", model: "http://localhost:4000/private" },
  );
  settings.iagentImageGeneration = { accountId: 42, groupId: secondImage.groupId, model: secondImage.model };
  settings.imageGeneration = { providerId: "custom-provider", modelId: "custom-image" };

  const state = await request("state");
  assert.equal(state.bridgeProtocol, 1);
  assert.deepEqual(state.desktopModels.find((option) => option.providerId === providerId), {
    providerId, providerName: "iAgent group", modelId: "reasoning-model", modelName: "reasoning-model",
    supportsVision: true, supportsReasoning: true, thinkingLevels: ["omit", "low", "high"], contextWindow: 200_000,
    iagentManaged: true, platform: "openai", iagentRate: 1.25, iagentChatPrice: {
      source: "reference", unit: "million-tokens", tiers: [
        { label: "Standard", minTokens: 0, maxTokens: 200_000, input: 1.25, output: 4.5 },
        { minTokens: 200_000, maxTokens: null, input: 2.5, output: 9 },
      ],
    },
  });
  assert.deepEqual(state.desktopModels.slice(0, 3).map(({ supportsReasoning, thinkingLevels }) => [supportsReasoning, thinkingLevels]), [
    [true, ["omit", "off", "medium"]], [false, ["off"]], [false, ["off"]],
  ]);
  assert.equal(state.desktopModels[1].contextWindow, undefined);
  assert.equal(state.desktopModels[0].iagentRate, undefined);
  assert.deepEqual(state.chats.map(({ id, mode, thinkingLevel, permissionMode }) => ({ id, mode, thinkingLevel, permissionMode })), [
    { id: "chat-1", mode: "goal", thinkingLevel: "omit", permissionMode: "accept-edits" },
    { id: "legacy", mode: "agent", thinkingLevel: "off", permissionMode: "auto" },
  ]);
  assert.deepEqual(state.desktopModes, [
    { id: "agent", name: "agent", builtin: true },
    { id: "plan", name: "plan", builtin: true },
    { id: "goal", name: "goal", builtin: true },
    { id: "review", name: "Review", builtin: false, description: "[Local content]" },
  ]);
  assert.deepEqual(state.desktopImageModels, {
    options: [firstImage, secondImage], defaultModel: iagentStatus.image, selected: secondImage,
    customOverride: settings.imageGeneration,
  });
});

test("state bounds the secondary catalogs and keeps an account's unavailable image selection visible", { timeout: 5_000 }, async (t) => {
  const { request, modeCatalog, iagentStatus, settings } = await operationsFixture(t);
  modeCatalog.modes = Array.from({ length: 33 }, (_, index) => ({
    id: `mode-${index}`, label: "", source: "user", available: true,
  }));
  iagentStatus.imageModels = Array.from({ length: 101 }, (_, index) => ({ groupId: 7, group: "Studio", model: `image-${index}` }));
  settings.iagentImageGeneration = { accountId: 42, groupId: 8, model: "former-image" };
  settings.defaultPermissionMode = "auto";

  const { chats, desktopModes, desktopImageModels } = await request("state");
  assert.equal(chats[0].permissionMode, "auto");
  assert.equal(desktopModes.length, 35);
  assert.deepEqual(desktopModes.at(-1), { id: "mode-31", name: "mode-31", builtin: false });
  assert.equal(desktopImageModels.options.length, 100);
  assert.equal(desktopImageModels.options.at(-1).model, "image-99");
  assert.deepEqual(desktopImageModels.selected, { groupId: 8, group: "", model: "former-image" });
  settings.iagentImageGeneration.accountId = 43;
  assert.equal((await request("state")).desktopImageModels.selected, null);
});

test("choose changes the saved model and checks session and catalog authority", { timeout: 5_000 }, async (t) => {
  const fx = await operationsFixture(t);
  const chat = "chat-1";
  const extensionId = trustedExtensionAgentProviderId("plugin/agent");
  fx.providers.push(
    { id: "alternate", name: "Alternate", enabled: true, models: [{ id: "route/model" }] },
    { id: "disabled", name: "Disabled", enabled: false, defaultModelId: "route/model" },
    { id: extensionId, name: "Extension", enabled: true, defaultModelId: "route/model" },
  );
  const selection = { chat, providerId: "alternate", model: "route/model" };
  assert.deepEqual(await fx.request("choose", selection), {
    modelMode: "desktop-config", providerId: "alternate", model: "route/model", thinkingLevel: "off", mode: "agent", permissionMode: "ask",
  });
  assert.deepEqual(fx.configurationWrites, [[chat, {
    mode: "agent", providerId: "alternate", modelId: "route/model", thinkingLevel: "off", permissionMode: "inherit",
  }]]);
  assert.deepEqual(fx.notifications, [chat]);
  const [view] = (await fx.request("state")).chats;
  assert.equal(view.providerId, "alternate");
  assert.equal(view.model, "route/model");
  assert.deepEqual(await fx.request("choose", { chat, modelMode: "desktop-config" }), {
    modelMode: "desktop-config", providerId: "alternate", model: "route/model",
  });

  for (const providerId of ["unknown", "disabled", extensionId]) {
    await assert.rejects(fx.request("choose", { ...selection, providerId }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(fx.request("choose", { ...selection, model: "unconfigured" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(fx.request("choose", { chat, providerId: "alternate" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(fx.request("choose", { ...selection, modelId: "different" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(fx.request("choose", { ...selection, chat: "outside" }), { code: "NOT_FOUND" });
  await fx.request("sessions.archive", { chat });
  await assert.rejects(fx.request("choose", selection), { code: "FORBIDDEN" });
  await fx.request("sessions.restore", { chat });
  await assert.rejects(fx.request("send", { chat, text: "Hello", attachments: [] }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(fx.request("send", { chat, text: "Hello", model: "custom-model" }), { code: "INVALID_ARGUMENT" });
  const receipt = await fx.request("send", { chat, text: "Use the saved model" });
  const original = { chat, providerId: "custom-provider", modelId: "custom-model" };
  await assert.rejects(fx.request("choose", original), { code: "BUSY" });
  assert.equal(fx.configurationWrites.length, 1);
  fx.agentHost.endTurn(chat, receipt.turnId, "completed");
  fx.records.get(chat).mode = "plan";
  assert.deepEqual(await fx.request("choose", original), {
    modelMode: "desktop-config", providerId: "custom-provider", model: "custom-model", thinkingLevel: "off", mode: "plan", permissionMode: "ask",
  });
  assert.equal(fx.configurationWrites.at(-1)[1].mode, "plan");
});

test("choose updates the native session controls and adapts thinking across model switches", { timeout: 5_000 }, async (t) => {
  const { request, providers, modeCatalog, configurationWrites, prompts } = await operationsFixture(t);
  const chat = "chat-1";
  const providerId = "iagent:42:7";
  providers[0].models[0].thinkingLevels = ["off", "medium", "high"];
  providers.push({
    id: providerId, name: "iAgent group", managedBy: "iagent",
    models: [{ id: "reasoning", thinkingLevels: ["off", "low", "high"] }, { id: "plain", thinkingLevels: ["off"] }],
  });
  modeCatalog.modes.push({ id: "review", label: "Review", source: "user", available: true });

  assert.deepEqual(await request("choose", { chat, thinkingLevel: "medium", mode: "review", permissionMode: "auto" }), {
    modelMode: "desktop-config", providerId: "custom-provider", model: "custom-model",
    thinkingLevel: "medium", mode: "review", permissionMode: "auto",
  });
  assert.deepEqual(configurationWrites, [[chat, {
    mode: "review", providerId: "custom-provider", modelId: "custom-model", thinkingLevel: "medium", permissionMode: "auto",
  }]]);
  for (const params of [
    { mode: "unknown" }, { mode: "\u0000" }, { permissionMode: "inherit" }, { permissionMode: "always" },
    { thinkingLevel: "ultra" }, { thinkingLevel: "minimal" },
  ]) {
    await assert.rejects(request("choose", { chat, ...params }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(request("choose", { chat, modelMode: "relay", mode: "goal" }), { code: "UNSUPPORTED" });
  assert.equal(configurationWrites.length, 1);

  const reasoning = { chat, providerId, modelId: "reasoning" };
  assert.deepEqual(await request("choose", reasoning), {
    modelMode: "desktop-config", providerId, model: "reasoning", thinkingLevel: "high", mode: "review", permissionMode: "auto",
  });
  await assert.rejects(request("choose", { ...reasoning, modelId: "plain", thinkingLevel: "high" }), { code: "INVALID_ARGUMENT" });
  assert.equal((await request("choose", { ...reasoning, modelId: "plain" })).thinkingLevel, "off");
  assert.equal((await request("choose", reasoning)).thinkingLevel, "omit");
  await assert.rejects(request("choose", { chat, thinkingLevel: "off" }), { code: "INVALID_ARGUMENT" });
  const [view] = (await request("state")).chats;
  assert.equal(view.mode, "review");
  assert.equal(view.thinkingLevel, "omit");
  assert.equal(view.permissionMode, "auto");

  await request("send", { chat, text: "Keep the session busy" });
  assert.equal(prompts.at(-1).permissionCeiling, "ask");
  await assert.rejects(request("choose", { chat, mode: "plan", permissionMode: "accept-edits" }), { code: "BUSY" });
  assert.equal(configurationWrites.length, 4);
});

test("choose sets a Desktop image model or Auto without a chat and clears custom overrides", { timeout: 5_000 }, async (t) => {
  const { request, settings, iagentStatus, imageWrites, settingsWrites, configurationWrites, notifications } = await operationsFixture(t);
  const imageModel = { groupId: 7, model: "image-one" };
  const option = { ...imageModel, group: "Studio" };
  iagentStatus.imageModels.push(option);
  const customOverride = { providerId: "custom-provider", modelId: "custom-image" };
  settings.imageGeneration = customOverride;

  for (const invalid of [
    undefined, "auto", [], { groupId: 0, model: "image-one" }, { groupId: 1.5, model: "image-one" },
    { groupId: 8, model: "image-one" }, { groupId: 7, model: "missing" }, { groupId: 7, model: "" },
    { groupId: 7, model: " ".repeat(257) },
  ]) {
    await assert.rejects(request("choose", { imageModel: invalid }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(request("choose", { mode: "plan", imageModel }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(imageWrites, []);
  assert.deepEqual(settingsWrites, []);

  assert.deepEqual(await request("choose", { imageModel }), { modelMode: "desktop-config", imageModel });
  assert.deepEqual(settings.iagentImageGeneration, { accountId: 42, ...imageModel });
  assert.deepEqual((await request("state")).desktopImageModels, { options: [option], selected: option });
  settings.imageGeneration = customOverride;
  assert.deepEqual(await request("choose", { modelMode: "desktop-config", imageModel: null }), {
    modelMode: "desktop-config", imageModel: null,
  });
  assert.deepEqual((await request("state")).desktopImageModels, { options: [option], selected: null });
  assert.deepEqual(imageWrites, [{ accountId: 42, choice: imageModel }, { accountId: 42, choice: null }]);
  assert.deepEqual(settingsWrites, [{ imageGeneration: null }, { imageGeneration: null }]);
  assert.deepEqual(configurationWrites, []);
  assert.deepEqual(notifications, [undefined, undefined]);
});

test("choose validates an image selection before applying a combined session update", { timeout: 5_000 }, async (t) => {
  const { request, iagentStatus, configurationWrites, imageWrites, notifications } = await operationsFixture(t);
  const chat = "chat-1";
  const imageModel = { groupId: 7, model: "image-one" };
  const update = { chat, mode: "goal", permissionMode: "accept-edits", imageModel };
  await assert.rejects(request("choose", update), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(configurationWrites, []);
  assert.deepEqual(imageWrites, []);

  iagentStatus.imageModels.push({ ...imageModel, group: "Studio" });
  assert.deepEqual(await request("choose", update), {
    modelMode: "desktop-config", providerId: "custom-provider", model: "custom-model",
    thinkingLevel: "off", mode: "goal", permissionMode: "accept-edits",
  });
  assert.equal(configurationWrites[0][1].mode, "goal");
  assert.deepEqual(imageWrites, [{ accountId: 42, choice: imageModel }]);
  assert.deepEqual(notifications, [undefined, chat]);
});

test("choose rejects image writes when the Desktop image integration is unavailable", { timeout: 5_000 }, async (t) => {
  const { request } = await operationsFixture(t, { supportsImageModels: false });
  assert.equal((await request("state")).desktopImageModels, undefined);
  await assert.rejects(request("choose", { imageModel: null }), { code: "UNSUPPORTED" });
});

test("idempotent turns, same-binding steer and approvals, and queued work cutoff", { timeout: 5_000 }, async (t) => {
  const fx = await operationsFixture(t);
  const chat = "chat-1";
  await fx.request("history.watch", { chat, subscription: "sub-1", digestVersion: 2 });
  fx.ingest("agent_start", {}, "desktop-turn");
  fx.pendingPermissions.push({ requestId: "desktop-decision", turnId: "desktop-turn", toolName: "Bash", reason: "Review", argsPreview: { command: "pwd" } });
  const page = () => fx.request("history.page", { chat, before: 0, digestVersion: 2 }).then(({ history }) => history);
  assert.equal((await page()).approvals[0].decision, "desktop-decision");
  fx.setApprovals(false);
  assert.ok(fx.events.some(([stream, event]) => stream === "peer:browser-1" && event === "history.changed"));
  assert.deepEqual((await page()).approvals, []);
  await assert.rejects(fx.request("command.decide", { chat, decision: "desktop-decision", allow: true }), { code: "FORBIDDEN" });
  await assert.rejects(fx.request("session.steer", { chat, expectedTurnId: "desktop-turn", text: "other origin" }), { code: "FORBIDDEN" });
  fx.setApprovals(true);
  await fx.request("command.decide", { chat, decision: "desktop-decision", allow: false });
  assert.deepEqual(fx.grants, [{ requestId: "desktop-decision", decision: "deny" }]);
  await assert.rejects(fx.request("command.decide", { chat, decision: "desktop-decision", allow: false }), { code: "STALE" });
  fx.agentHost.endTurn(chat, "desktop-turn", "completed");

  const lane = await fx.agentHost.startTurn({ subject: "lan-browser:paired", roles: ["controller"] }, {
    sessionId: chat, input: { text: "LAN work" }, context: { requestId: "lan" },
  });
  fx.pendingPermissions.push({ requestId: "lan-decision", turnId: lane.turn.id, toolName: "Read", reason: "Review" });
  assert.deepEqual((await page()).approvals, []);
  await assert.rejects(fx.request("command.decide", { chat, decision: "lan-decision", allow: true }), { code: "FORBIDDEN" });
  fx.pendingPermissions.length = 0;
  fx.agentHost.endTurn(chat, lane.turn.id, "completed");

  const launched = fx.prompts.length;
  const first = await fx.request("send", { chat, turn: "remote-input", text: "Continue" });
  assert.equal(first.accepted, true);
  assert.deepEqual(await fx.request("send", { chat, turn: "remote-input", text: "Continue" }), first);
  await assert.rejects(fx.request("send", { chat, turn: "remote-input", text: "Changed" }), { code: "CONFLICT" });
  assert.equal(fx.prompts.length, launched + 1);
  assert.equal(fx.prompts.at(-1).permissionCeiling, "ask");
  assert.equal(fx.prompts.at(-1).effectivePermissionMode, "ask");
  assert.equal(fx.blockers.at(-1), true);
  await assert.rejects(fx.request("session.steer", { chat, expectedTurnId: "wrong", text: "Do this" }), { code: "STALE" });
  await fx.request("session.steer", { chat, expectedTurnId: first.turnId, text: "Do this" });
  assert.equal(fx.steers[0].turnId, first.turnId);

  fx.setApprovals(false);
  fx.ingest("asktool_request", { request: {
    requestId: "ask-1", sessionId: chat, toolCallId: "tool-1",
    questions: [{ question: "First", options: ["one", "two"], multiSelect: true }, { question: "Second", options: [] }, { question: "Third", options: [] }],
  } }, first.turnId);
  assert.equal((await page()).approvals[0].questions.length, 3);
  await fx.request("ask_user", { chat, decision: "ask-1", allow: true, answers: [["one", "two"], null, []] });
  assert.deepEqual(fx.answers[0].answers, [["one", "two"], null, []]);
  assert.equal((await fx.request("session.queue", { chat, turn: "remote-queued", text: "Queue me" })).queued, true);
  fx.closeBinding();
  await fx.ops.dispose();
  assert.equal(fx.agentHost.queue.size(chat), 0);
  assert.equal(fx.blockers.at(-1), false);
  await assert.rejects(fx.request("send", { chat, text: "late input" }), { code: "FORBIDDEN" });
});

test("generated images are session-scoped and uploads can be consumed once by their originating peer", { timeout: 5_000 }, async (t) => {
  const { request, png } = await operationsFixture(t);
  const chat = "chat-1";
  const recoveredId = createRemoteHistoryProjection(Buffer.alloc(32, 7)).imageId(chat, "generated-test.png");
  const recovered = await request("chat.generatedImage", { chat, path: recoveredId });
  assert.equal(recovered.data, png.toString("base64"));
  const { history } = await request("history.page", { chat, before: 0, digestVersion: 2 });
  assert.equal(history.nextBefore, 4);
  const image = history.messages[1].images[0];
  const range = await request("chat.generatedImage", { chat, path: image.mediaId, offset: 0, limit: 16 });
  assert.equal(range.data, png.subarray(0, 16).toString("base64"));
  assert.equal(range.bytes, png.length);
  assert.equal(range.chunkBytes, 16);
  assert.equal(range.eof, false);
  assert.equal(range.previewUrl, image.previewUrl);
  await assert.rejects(request("chat.generatedImage", { chat, path: image.mediaId, offset: 0, limit: 524289 }), { code: "INVALID_ARGUMENT" });
  const { uploadId } = await request("media.upload.begin", { chat, name: "note.txt", mimeType: "text/plain", bytes: 3 });
  await assert.rejects(request("media.upload.chunk", { chat, uploadId, offset: 0, data: "AQID" }, "other"), { code: "NOT_FOUND" });
  await assert.rejects(request("media.upload.chunk", { chat, uploadId, offset: 1, data: "AQID" }), { code: "CONFLICT" });
  assert.deepEqual(await request("media.upload.chunk", { chat, uploadId, offset: 0, data: "AQID" }), { offset: 3 });
  const { attachmentId } = await request("media.upload.finish", { chat, uploadId });
  await request("send", { chat, turn: "attachment-1", text: "", attachmentIds: [attachmentId] });
  await assert.rejects(request("send", { chat, turn: "attachment-2", text: "", attachmentIds: [attachmentId] }), { code: "NOT_FOUND" });
});

test("uploaded images preview from refreshed history and from the store without session scratch", { timeout: 5_000 }, async (t) => {
  const { request, png, dataDir, scratch, messages, prompts } = await operationsFixture(t);
  const chat = "chat-1";
  const ref = `attachments/${"b".repeat(64)}`;
  await mkdir(join(dataDir, "attachments"));
  await writeFile(join(dataDir, ref), png);
  await rm(scratch, { recursive: true });
  messages.push({ id: "desktop-upload", role: "user", content: "", attachments: [
    { kind: "image", name: "desktop.png", ref, mimeType: "image/jpeg" },
  ] });

  const historyRow = async (id) => (await request("history.page", { chat, before: 0, digestVersion: 2 }))
    .history.messages.find((message) => message.id === id);
  const mediaId = (row) => /\(iagent-media:([A-Za-z0-9_-]{43})\)/.exec(row.text)?.[1];
  const stored = await historyRow("desktop-upload");
  assert.match(stored.text, /^\[附件 · desktop\.png\]\(iagent-media:/);
  const firstChunk = await request("chat.generatedImage", { chat, path: mediaId(stored), limit: 16 });
  assert.equal(firstChunk.name, "desktop.png");
  assert.equal(firstChunk.mimeType, "image/png");
  assert.equal(firstChunk.bytes, png.length);
  assert.equal(firstChunk.eof, false);
  const lastChunk = await request("chat.generatedImage", {
    chat, path: mediaId(await historyRow("desktop-upload")), offset: firstChunk.chunkBytes,
  });
  assert.equal(lastChunk.eof, true);
  assert.equal(lastChunk.previewUrl, firstChunk.previewUrl);
  assert.deepEqual(Buffer.concat([firstChunk, lastChunk].map(({ data }) => Buffer.from(data, "base64"))), png);

  const { uploadId } = await request("media.upload.begin", { chat, name: "phone.png", bytes: png.length });
  await request("media.upload.chunk", { chat, uploadId, offset: 0, data: png.toString("base64") });
  const { attachmentId } = await request("media.upload.finish", { chat, uploadId });
  await request("send", { chat, turn: "phone-upload", text: "Phone photo", attachmentIds: [attachmentId] });
  const { path, ...attachment } = prompts.at(-1).attachments[0];
  messages.push({ id: "phone-upload", role: "user", content: "Phone photo", attachments: [{ ...attachment, ref: path }] });
  const uploaded = await historyRow("phone-upload");
  assert.match(uploaded.text, /^Phone photo\n\n\[附件 · phone\.png\]\(iagent-media:/);
  assert.equal((await historyRow("phone-upload")).text, uploaded.text);
  const preview = await request("chat.generatedImage", { chat, path: mediaId(uploaded) });
  assert.equal(preview.name, "phone.png");
  assert.equal(preview.data, png.toString("base64"));
});

test("attachment image reads reject path escapes, non-raster files, and oversized files", { timeout: 5_000 }, async (t) => {
  const { request, png, dataDir, scratch, messages } = await operationsFixture(t);
  const chat = "chat-1";
  const attachments = join(dataDir, "attachments");
  const outside = join(dataDir, "other-session.png");
  const storedLink = `attachments/${"c".repeat(64)}`;
  const stored = `attachments/${"d".repeat(64)}`;
  await mkdir(attachments);
  await writeFile(outside, png);
  await writeFile(join(dataDir, stored), png);
  await symlink(outside, join(scratch, "escape.png"), "file");
  await symlink(outside, join(dataDir, storedLink), "file");
  await writeFile(join(scratch, "invalid.png"), "<svg/>");
  await writeFile(join(scratch, "too-large.png"), png);
  await truncate(join(scratch, "too-large.png"), 16 * 1024 * 1024 + 1);
  const cases = [
    [outside, "FORBIDDEN"],
    ["../../other-session.png", "FORBIDDEN"],
    ["escape.png", "FORBIDDEN"],
    [storedLink, "FORBIDDEN"],
    ["invalid.png", "INVALID_ARGUMENT"],
    ["too-large.png", "INVALID_ARGUMENT"],
    [stored, null],
  ];
  messages.push({ id: "user", role: "user", content: "", attachments: cases.map(([ref]) => ({ kind: "image", name: "photo.png", ref })) });
  const { history } = await request("history.page", { chat, before: 0, digestVersion: 2 });
  const ids = Array.from(history.messages.at(-1).text.matchAll(/\(iagent-media:([A-Za-z0-9_-]{43})\)/g), ([, id]) => id);
  assert.equal(ids.length, cases.length);
  for (const [index, [, code]] of cases.entries()) {
    const read = request("chat.generatedImage", { chat, path: ids[index] });
    if (code) await assert.rejects(read, { code });
    else assert.equal((await read).data, png.toString("base64"));
  }
  const moved = join(dataDir, "other-attachments");
  await rename(attachments, moved);
  await symlink(moved, attachments, "junction");
  await assert.rejects(request("chat.generatedImage", { chat, path: ids.at(-1) }), { code: "FORBIDDEN" });
});

test("user keep-awake and remote turns share a single app suspension blocker", () => {
  const calls = [];
  const controller = createSystemPowerSaveBlockerController({
    start: (kind) => (calls.push(kind), 2),
    stop: (id) => calls.push(id),
  });
  controller.setRemoteActive(true);
  controller.setUserEnabled(true);
  controller.setRemoteActive(false);
  assert.deepEqual(calls, ["prevent-app-suspension"]);
  controller.setUserEnabled(false);
  controller.dispose();
  assert.deepEqual(calls, ["prevent-app-suspension", 2]);
});
