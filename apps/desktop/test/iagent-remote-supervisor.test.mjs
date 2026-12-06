import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { BRIDGE_CAPABILITIES } from "../electron/main/iagent/remote/ipc-server.ts";
import { createRemoteSettingsStore } from "../electron/main/iagent/remote/settings.ts";
import { IagentRemoteSupervisor } from "../electron/main/iagent/remote/supervisor.ts";

const deviceId = "A".repeat(43);
const bridgeVersion = "1.2.3";
const enrollKey = `iac_${deviceId}.${"B".repeat(32)}`;
const server = "https://ai.iagent.dev";

class TestChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 42;
  messages = [];
  kills = [];
  constructor(args) {
    super();
    this.args = args;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (line) => this.messages.push(JSON.parse(line)));
  }
  line(value) { this.stdout.write(JSON.stringify(value) + "\n"); }
  exit() { this.emit("exit", 0, null); }
  close() { this.emit("close", 0, null); }
  finish() { this.exit(); this.close(); }
  kill(signal) { this.kills.push(signal); this.exit(); return true; }
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-iagent-supervisor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRemoteSettingsStore(root);
  const account = { user: { id: 42, email: "fixture@example.test" }, access: "account-access", refresh: "account-refresh", expiresAt: Date.now() + 60_000 };
  const control = new EventEmitter();
  const stops = [];
  const children = [];
  const requests = [];
  const status = [];
  let revocationHash;
  const warnings = [];
  let supervisor;
  supervisor = new IagentRemoteSupervisor({
    account: {
      session: async () => account,
      assertSession: (value) => assert.equal(value, account),
      async authenticated(value, path, body) {
        assert.equal(value, account);
        requests.push({ path, body });
        assert.deepEqual(body.capabilities, BRIDGE_CAPABILITIES);
        if (path.endsWith("/device-key")) {
          const pending = store.read(42);
          assert.equal(pending.pendingCleanup, "unlink");
          assert.equal(pending.binding.enrolled, false);
          revocationHash = createHash("sha256").update(pending.binding.revocationSecret).digest("hex");
          assert.equal(body.revocationHash, revocationHash);
          control.emit("device-key");
          await options.keyGate;
          return { key: enrollKey, expiresAt: new Date(Date.now() + 60_000).toISOString() };
        }
        assert.equal(path, "/site-api/coding/desktop/announce");
        assert.deepEqual(body, { deviceId, name: "Host", bridgeVersion, capabilities: BRIDGE_CAPABILITIES });
        return {};
      },
    },
    store, deviceName: "Host", directory: root,
    locate: async () => ({ path: "/verified/iagent-bridge", version: bridgeVersion }),
    async fetchImpl(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, server);
      if (url.pathname === "/site-api/coding/config") return Response.json({ piDesktopEnrollmentVersion: options.protocol ?? 1 });
      assert.equal(url.pathname, "/site-api/coding/desktop/binding");
      const body = JSON.parse(init.body);
      const secret = init.headers.Authorization.slice("Bearer ".length);
      assert.equal(createHash("sha256").update(secret).digest("hex"), revocationHash);
      requests.push({ path: url.pathname, body });
      control.emit("binding", body);
      return new Response(null, { status: options.bindingStatus ?? 204 });
    },
    spawnChild(path, args) {
      assert.equal(path, "/verified/iagent-bridge");
      assert.equal(args[2], join(root, "remote-iagent/accounts/42/bridge"));
      const child = new TestChild(args);
      children.push(child);
      if (args[0] === "enroll") {
        assert.deepEqual(args, ["enroll", "--data", args[2], "--pi-desktop", "--server", server]);
        queueMicrotask(() => child.line({ type: "identity", deviceId, bridgeVersion }));
        child.stdin.on("data", () => {
          child.line({ type: "enrolled", deviceId, bridgeVersion, owner: 42 });
          child.finish();
        });
        child.stdin.on("finish", () => child.finish());
      } else {
        assert.deepEqual(args, ["bridge", "--data", args[2]]);
        child.stdin.on("data", () => {
          const { generation } = child.messages.at(-1);
          child.line({ type: "ready", generation, deviceId, bridgeVersion, relay: "relay-1", capabilities: BRIDGE_CAPABILITIES });
        });
      }
      return child;
    },
    openIpc: async ({ identity }) => ({
      bootstrap: { transport: "unix", address: "/tmp/fixture.sock", token: "c".repeat(64), ...identity },
      authenticated: () => true, emit: () => {},
      shutdown() {
        stops.push("shutdown");
        if (!options.holdChild) children.at(-1).finish();
        return Promise.resolve();
      },
      close: async () => { stops.push("closed"); },
    }),
    createOperations: (scope) => ({
      handle: async () => ({}),
      catalogChanged: () => {},
      approvalsChanged: () => stops.push(`approvals:${scope.allowDesktopApprovals()}`),
      stopAdmission: () => { assert.equal(scope.isCurrent(), false); stops.push("cutoff"); },
      dispose: async () => { stops.push("disposed"); },
    }),
    onStatus: (_owner, value) => { status.push(value); control.emit(`status:${value.state}`, value); },
    warn: (message) => warnings.push(message),
    graceMs: options.graceMs ?? 200, killTimeoutMs: options.killTimeoutMs ?? 100,
    protocolTimeoutMs: 1_000,
  });
  supervisor.start();
  return { root, supervisor, store, account, control, requests, children, stops, status, warnings };
}

test("opt-in persists a binding before enrollment; the credential never crosses the bridge bootstrap", { timeout: 5_000 }, async (t) => {
  const fx = await fixture(t);
  assert.equal(fx.store.read(42).enabled, false);
  assert.equal(fx.store.read(42).allowRemoteDesktopApprovals, true);
  assert.equal(fx.store.read(43).binding, undefined);
  const ready = once(fx.control, "status:ready");
  await fx.supervisor.setEnabled(fx.account, true);
  const [state] = await ready;
  assert.equal(state.deviceId, deviceId);
  assert.equal(state.cleanupPending, undefined);
  assert.deepEqual(fx.children[0].messages, [{ key: enrollKey, owner: "42", server }]);
  const [bootstrap] = fx.children[1].messages;
  assert.deepEqual(Object.keys(bootstrap).sort(), ["transport", "address", "token", "generation", "ownerId", "deviceId", "server"].sort());
  assert.equal(fx.children[1].stdin.writableEnded, false);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(fx.root, "remote-iagent/accounts/42/settings.json"))).mode & 0o777, 0o600);
  }
  fx.supervisor.setAllowDesktopApprovals(fx.account, false);
  assert.ok(fx.stops.includes("approvals:false"));
  const suspended = once(fx.control, "binding");
  await fx.supervisor.setEnabled(fx.account, false);
  assert.deepEqual((await suspended)[0], { deviceId, action: "suspend" });
  assert.deepEqual(fx.stops.filter((item) => item !== "approvals:false"), ["cutoff", "disposed", "shutdown", "closed"]);
  assert.equal(fx.store.read(42).binding.enrolled, true);
  await fx.supervisor.shutdownForInstallOrQuit();
});

test("sign-out during device-key provisioning cuts off locally and records unlink offline", { timeout: 5_000 }, async (t) => {
  let release;
  const keyGate = new Promise((resolve) => { release = resolve; });
  const fx = await fixture(t, { keyGate, bindingStatus: 503 });
  const requestingKey = once(fx.control, "device-key");
  await fx.supervisor.setEnabled(fx.account, true);
  await requestingKey;
  await fx.supervisor.invalidateAccount(fx.account);
  assert.equal(fx.store.read(42).enabled, false);
  assert.equal(fx.store.read(42).pendingCleanup, "unlink");
  assert.deepEqual(fx.children[0].messages, []);
  const unlink = once(fx.control, "binding");
  release();
  assert.deepEqual((await unlink)[0], { deviceId, action: "unlink" });
  await setImmediate();
  assert.equal(fx.store.read(42).pendingCleanup, "unlink");
  assert.equal(fx.children.length, 1);
  await fx.supervisor.shutdownForInstallOrQuit();
});

test("installer hook waits for exit and close and rejects an unclosed child after forced kill", { timeout: 5_000 }, async (t) => {
  const fx = await fixture(t, { holdChild: true, graceMs: 25, killTimeoutMs: 25 });
  const ready = once(fx.control, "status:ready");
  await fx.supervisor.setEnabled(fx.account, true);
  await ready;
  const child = fx.children.at(-1);
  const stopping = fx.supervisor.shutdownForInstallOrQuit();
  let done = false;
  void stopping.then(() => { done = true; }, () => {});
  await setImmediate();
  assert.equal(done, false);
  await assert.rejects(stopping, /timed out/);
  assert.deepEqual(child.kills, ["SIGKILL"]);
  assert.equal(fx.store.read(42).enabled, true);
  child.close();
  await fx.supervisor.shutdownForInstallOrQuit();
});

test("remote revocation invalidates the generation and discards the local identity", { timeout: 5_000 }, async (t) => {
  const fx = await fixture(t);
  const ready = once(fx.control, "status:ready");
  await fx.supervisor.setEnabled(fx.account, true);
  await ready;
  const child = fx.children.at(-1);
  child.line({ type: "revoked", generation: "old", deviceId, reason: "old" });
  assert.equal(fx.supervisor.status(42).state, "ready");
  const revoked = new Promise((resolve) => {
    fx.control.on("status:revoked", (value) => { if (!value.deviceId) resolve(value); });
  });
  child.line({ type: "revoked", generation: child.messages[0].generation, deviceId, reason: "Device binding was revoked" });
  assert.equal((await revoked).enabled, false);
  assert.equal(fx.store.read(42).binding, undefined);
  assert.equal(fx.store.read(42).pendingCleanup, undefined);
  await fx.supervisor.shutdownForInstallOrQuit();
});
