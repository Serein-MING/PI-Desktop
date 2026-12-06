import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  BRIDGE_CAPABILITIES, BRIDGE_MAX_FRAME_BYTES, BridgeRpcError,
  createBridgeFrameReader, encodeBridgeFrame, openRemoteIpc,
} from "../electron/main/iagent/remote/ipc-server.ts";

const identity = {
  generation: "generation-1",
  ownerId: 42,
  deviceId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  server: "https://ai.iagent.dev",
};

async function connect(ipc) {
  const { address, transport } = ipc.bootstrap;
  const socket = createConnection(transport === "unix" ? { path: address } : {
    host: "127.0.0.1", port: Number(address.split(":")[1]),
  });
  const queue = [];
  const waiters = [];
  socket.on("data", createBridgeFrameReader((value) => {
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else queue.push(value);
  }));
  await once(socket, "connect");
  return {
    socket,
    next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolveFrame) => waiters.push(resolveFrame)),
    send: (value) => socket.write(encodeBridgeFrame(value)),
  };
}

function hello(ipc, overrides = {}) {
  return {
    type: "hello", ipcMin: 1, ipcMax: 1, authorization: `Bearer ${ipc.bootstrap.token}`,
    generation: identity.generation, ownerId: identity.ownerId, deviceId: identity.deviceId, bridgeVersion: "1.2.3", ...overrides,
  };
}

test("fragmented UTF-8 and coalesced frames stay lossless; malformed declarations fail closed", () => {
  const frames = [];
  const read = createBridgeFrameReader((value) => frames.push(value));
  const bytes = Buffer.concat([encodeBridgeFrame({ text: "汉字 🌐" }), encodeBridgeFrame({ value: null })]);
  for (const byte of bytes) read(Buffer.from([byte]));
  assert.deepEqual(frames, [{ text: "汉字 🌐" }, { value: null }]);
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(BRIDGE_MAX_FRAME_BYTES + 1);
  assert.throws(() => read(oversized), /frame length/);
  const badUtf8 = Buffer.from([0, 0, 0, 3, 0x22, 0xff, 0x22]);
  assert.throws(() => createBridgeFrameReader(() => {})(badUtf8), /utf-8/i);
  assert.throws(() => createBridgeFrameReader(() => {})(Buffer.alloc(4)), /frame length/);
});

test("private UNIX socket authenticates once, multiplexes replies, orders streams, and sends shutdown", {
  skip: process.platform === "win32", timeout: 5_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-ipc-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ipc = await openRemoteIpc({
    directory: join(directory, "long".repeat(70)),
    shortDirectory: directory,
    identity,
    bridgeVersion: "1.2.3",
    async handle(request) {
      assert.deepEqual(request.peer, { ownerId: 42, peerId: "browser-1" });
      if (request.op === "choose") throw new BridgeRpcError("MODEL_NOT_CONFIGURED", "Configure a desktop model");
      return { chats: [] };
    },
  });
  t.after(() => ipc.close());
  assert.equal(ipc.bootstrap.transport, "unix");
  assert.match(ipc.bootstrap.token, /^[0-9a-f]{64}$/);
  assert.equal((await stat(dirname(ipc.bootstrap.address))).mode & 0o777, 0o700);
  assert.equal((await stat(ipc.bootstrap.address)).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(ipc.bootstrap.address) <= 103);
  const peer = await connect(ipc);
  t.after(() => peer.socket.destroy());
  const initial = encodeBridgeFrame(hello(ipc));
  peer.socket.write(initial.subarray(0, 2));
  peer.socket.write(initial.subarray(2));
  assert.deepEqual(await peer.next(), { type: "hello.ok", ipcVersion: 1, capabilities: BRIDGE_CAPABILITIES });
  const request = { type: "request", id: "1", generation: "generation-1", peer: { ownerId: 42, peerId: "browser-1" }, op: "state", params: {} };
  peer.send(request);
  assert.deepEqual(await peer.next(), { type: "result", id: "1", value: { chats: [] } });
  peer.send({ ...request, id: "2", op: "choose" });
  assert.deepEqual(await peer.next(), {
    type: "result", id: "2", error: { code: "MODEL_NOT_CONFIGURED", message: "Configure a desktop model" },
  });

  ipc.emit("peer:browser-1", "history.changed", { chat: "chat-1" });
  ipc.emit("device", "state.changed", {});
  ipc.emit("peer:browser-1", "history.changed", { chat: "chat-1" });
  assert.deepEqual(await peer.next(), {
    type: "event", generation: "generation-1", stream: "peer:browser-1", seq: 1,
    event: "history.changed", value: { chat: "chat-1" },
  });
  assert.equal((await peer.next()).seq, 1);
  assert.equal((await peer.next()).seq, 2);

  const stopping = ipc.shutdown();
  const stop = await peer.next();
  assert.deepEqual(stop, { type: "request", id: stop.id, generation: "generation-1", op: "shutdown", params: null });
  peer.send({ type: "result", id: stop.id, value: null });
  await stopping;
  await ipc.close();
  await assert.rejects(stat(ipc.bootstrap.address), { code: "ENOENT" });
});

test("Windows socket is loopback-only and rejects mismatched identities and missing hello", { timeout: 5_000 }, async (t) => {
  let invoked = 0;
  const ipc = await openRemoteIpc({
    platform: "win32", directory: tmpdir(), identity, helloDeadlineMs: 50,
    handle: async () => { invoked += 1; },
  });
  t.after(() => ipc.close());
  assert.match(ipc.bootstrap.address, /^127\.0\.0\.1:\d+$/);
  for (const invalid of [
    { ownerId: 43 }, { generation: "other" }, { deviceId: "other" },
    { authorization: "Bearer " + "a".repeat(64) }, { ipcMin: 2 }, undefined,
  ]) {
    const peer = await connect(ipc);
    const closed = once(peer.socket, "close");
    if (invalid) peer.send(hello(ipc, invalid));
    await closed;
  }
  const peer = await connect(ipc);
  t.after(() => peer.socket.destroy());
  peer.send(hello(ipc));
  assert.equal((await peer.next()).type, "hello.ok");
  const closed = once(peer.socket, "close");
  peer.send({
    type: "request", generation: "generation-1", id: "1", op: "state", params: {},
    peer: { ownerId: 43, peerId: "browser-1" },
  });
  await closed;
  assert.equal(invoked, 0);
});
