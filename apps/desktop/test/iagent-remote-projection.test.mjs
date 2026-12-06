import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentHost } from "@pi-desktop/agent-host";
import { sessionWorkspaceIdentity } from "@pi-desktop/host-runtime";
import { IPC } from "@pi-desktop/shared";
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
  const image = result.messages[2].images[0];
  const encoded = new URL(image.previewUrl).hash.slice("#pi-image=".length);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url")), { deviceId, chat: "chat", mediaId: image.mediaId });
  assert.deepEqual(JSON.parse(result.messages[2].text).images, result.messages[2].images);
  assert.equal(projection.image("other", image.mediaId), undefined);
  assert.equal(projection.image("chat", image.mediaId).name, "generated-test.png");
  assert.doesNotMatch(JSON.stringify(result), /private|handle-22|plugin-4|localhost/);
  assert.deepEqual(messages, original);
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

async function operationsFixture(t) {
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
    updatedAt: "2026-12-06T00:00:00Z",
  };
  const records = new Map([[record.id, record]]);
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
        if (method === "settings.get") return { defaultProviderId: "custom-provider", defaultModelId: "custom-model" };
        if (method === "session.getScratchPath") return { path: scratch };
        if (method === "session.get") {
          const session = records.get(params.id);
          if (!session || params.messageAround) return { session: null };
          return { session: { ...session, messages, messageStart: 4, hasMoreBefore: true } };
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
      if (channel === IPC.invoke.sessionCreate) {
        const [input] = entries;
        const authority = remoteSessionMutationFor(input);
        authority.assertCurrent();
        const session = { ...record, ...input, id: authority.idempotentId };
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
    activeTurns: new Map(), isCurrent: () => current, allowDesktopApprovals: () => allowDesktop,
    emit: (...args) => events.push(args), onActiveTurns: (value) => blockers.push(value), notifyDesktop: () => {}, warn: assert.fail,
  });
  t.after(async () => { current = false; ops.stopAdmission(); await ops.dispose(); });
  const request = (op, params = {}, peerId = "browser-1") => ops.handle({
    type: "request", id: `${op}-42`, generation: "current", peer: { peerId, ownerId: 42 }, op, params,
  });
  const ingest = (type, fields, turnId) => agentHost.ingest({ sessionId: "chat-1", turnId, ts: Date.now(), event: { type, ...fields } });
  return {
    ops, request, records, agentHost, prompts, steers, answers, events, grants, pendingPermissions, blockers,
    ingest, png, project, getOrganization: () => getLanOrganization(dataDir),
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
    modelMode: "desktop-config", model: "custom-model",
  });
  delete fx.records.get("chat-1").modelId;
  await assert.rejects(request("send", { chat: "chat-1", turn: "unconfigured", text: "Hi" }), { code: "MODEL_NOT_CONFIGURED" });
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
