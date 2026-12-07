import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { TextDecoder } from "node:util";

export const BRIDGE_CAPABILITIES = [
  "sessions.list", "sessions.organize", "history.v2", "turn.send", "turn.queue", "turn.steer",
  "turn.stop", "approval.tool", "approval.ask", "workspace.roots", "files.read", "files.write",
  "git.review", "git.write", "media.generated", "media.upload", "model.desktop-config",
] as const;
export const BRIDGE_ERROR_CODES = [
  "INVALID_ARGUMENT", "NOT_FOUND", "FORBIDDEN", "CONFLICT", "BUSY", "UNSUPPORTED", "STALE",
  "DESKTOP_UNAVAILABLE", "MODEL_NOT_CONFIGURED",
] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];
export type BridgeEvent =
  | "state.changed" | "session.activity" | "fs" | "history.changed" | "history.update" | "history.reset"
  | "turn.timing" | "command.receipt" | "approval.receipt" | "ask_user" | "chat.delta" | "invalidate";
type BridgeStream = "device" | `peer:${string}`;
export const BRIDGE_MAX_FRAME_BYTES = 4 * 1024 * 1024;

export type BridgeRequest = {
  type: "request";
  id: string;
  generation: string;
  peer: { ownerId: number; peerId: string };
  op: string;
  params: unknown;
};
export type BridgeIdentity = { generation: string; ownerId: number; deviceId: string; server: string };
export class BridgeRpcError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function bridgeObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function encodeBridgeFrame(value: unknown) {
  const json = Buffer.from(JSON.stringify(value), "utf8");
  if (!json.length || json.length > BRIDGE_MAX_FRAME_BYTES) throw new Error("Invalid Raymond bridge frame size");
  const frame = Buffer.allocUnsafe(4 + json.length);
  frame.writeUInt32BE(json.length);
  json.copy(frame, 4);
  return frame;
}

/** Prefix and body are copied once even when a peer splits them into many writes. */
export function createBridgeFrameReader(receive: (value: unknown) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let body: Buffer | undefined;
  let bodyBytes = 0;
  return (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!body) {
        const count = Math.min(4 - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + count);
        offset += count;
        headerBytes += count;
        if (headerBytes < 4) continue;
        const size = header.readUInt32BE();
        if (!size || size > BRIDGE_MAX_FRAME_BYTES) throw new Error("Invalid Raymond bridge frame length");
        body = Buffer.allocUnsafe(size);
        bodyBytes = 0;
      }
      const count = Math.min(body.length - bodyBytes, chunk.length - offset);
      chunk.copy(body, bodyBytes, offset, offset + count);
      offset += count;
      bodyBytes += count;
      if (bodyBytes === body.length) {
        const value: unknown = JSON.parse(decoder.decode(body));
        headerBytes = 0;
        body = undefined;
        receive(value);
      }
    }
  };
}

async function makeSocketDirectory(preferred: string, platform: NodeJS.Platform, shortDirectory: string) {
  const limit = platform === "darwin" ? 103 : 107;
  const shortEnough = (parent: string) => Buffer.byteLength(join(parent, "pi-XXXXXX", "ipc")) <= limit;
  // /tmp is intentionally short even when the system's TMPDIR is long.
  const parent = shortEnough(preferred) ? preferred : shortDirectory;
  if (!shortEnough(parent)) throw new Error("No short path is available for Raymond IPC");
  if (parent === preferred) {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!(await lstat(parent)).isDirectory()) throw new Error("Invalid Raymond IPC directory");
    await chmod(parent, 0o700);
  }
  const directory = await mkdtemp(join(parent, "pi-"));
  try {
    await chmod(directory, 0o700);
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function openRemoteIpc(options: {
  directory: string;
  identity: BridgeIdentity;
  bridgeVersion?: string;
  handle: (request: BridgeRequest) => Promise<unknown>;
  platform?: NodeJS.Platform;
  helloDeadlineMs?: number;
  shortDirectory?: string;
}) {
  const { identity, handle, platform = process.platform, helloDeadlineMs = 5_000 } = options;
  const transport = platform === "win32" ? "tcp" : "unix";
  const directory = transport === "unix" ? await makeSocketDirectory(options.directory, platform, options.shortDirectory ?? "/tmp") : undefined;
  const socketPath = directory && join(directory, "ipc");
  const token = randomBytes(32).toString("hex");
  const bearer = Buffer.from(`Bearer ${token}`);
  const sockets = new Set<Socket>();
  const sequences = new Map<BridgeStream, number>();
  let authenticated: Socket | undefined;
  let admitting = true;
  let closing: Promise<void> | undefined;
  let shutdown: { id: string; resolve: () => void } | undefined;
  let shutdownRequested: Promise<void> | undefined;

  function send(socket: Socket, value: unknown) {
    if (socket.destroyed || !socket.writable) return false;
    if (socket.writableLength > BRIDGE_MAX_FRAME_BYTES * 2) {
      socket.destroy();
      return false;
    }
    socket.write(encodeBridgeFrame(value));
    return true;
  }

  const server = createServer((socket) => {
    if (!admitting || authenticated || sockets.size >= 8) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const inFlight = new Set<string>();
    const reject = () => socket.destroy();
    const timer = setTimeout(reject, helloDeadlineMs).unref();
    const read = createBridgeFrameReader((value) => {
      if (socket.destroyed) return;
      const frame = bridgeObject(value);
      if (!frame) return void reject();
      if (authenticated !== socket) {
        const authorization = typeof frame.authorization === "string" && Buffer.from(frame.authorization);
        if (!admitting || authenticated || frame.type !== "hello" ||
            !Number.isInteger(frame.ipcMin) || !Number.isInteger(frame.ipcMax) ||
            Number(frame.ipcMin) > 1 || Number(frame.ipcMax) < 1 ||
            frame.generation !== identity.generation || frame.ownerId !== identity.ownerId ||
            frame.deviceId !== identity.deviceId || typeof frame.bridgeVersion !== "string" ||
            !frame.bridgeVersion || frame.bridgeVersion.length > 80 ||
            (options.bridgeVersion && frame.bridgeVersion !== options.bridgeVersion) ||
            !authorization || authorization.length !== bearer.length || !timingSafeEqual(authorization, bearer)) {
          return void reject();
        }
        clearTimeout(timer);
        authenticated = socket;
        for (const other of sockets) if (other !== socket) other.destroy();
        send(socket, { type: "hello.ok", ipcVersion: 1, capabilities: BRIDGE_CAPABILITIES });
        return;
      }
      if (frame.type === "result" && shutdown && frame.id === shutdown.id && frame.value === null && frame.error === undefined) {
        shutdown.resolve();
        shutdown = undefined;
        return;
      }
      if (!admitting) return;
      const peer = bridgeObject(frame.peer);
      const id = frame.id;
      if (frame.type !== "request" || typeof id !== "string" || !id || id.length > 256 ||
          frame.generation !== identity.generation || peer?.ownerId !== identity.ownerId ||
          typeof peer.peerId !== "string" || !peer.peerId || peer.peerId.length > 256 ||
          typeof frame.op !== "string" || !frame.op || frame.op.length > 64 ||
          inFlight.has(id) || inFlight.size >= 64) {
        return void reject();
      }

      inFlight.add(id);
      const result = (payload: { value: unknown } | { error: { code: BridgeErrorCode; message: string } }) => {
        if (!admitting) return;
        try {
          send(socket, { type: "result", id, ...payload });
        } catch {
          send(socket, {
            type: "result", id, error: { code: "DESKTOP_UNAVAILABLE", message: "Desktop response exceeds the bridge limit" },
          });
        }
      };
      const request: BridgeRequest = {
        type: "request", id, generation: identity.generation, peer: { ownerId: identity.ownerId, peerId: peer.peerId },
        op: frame.op, params: frame.params,
      };
      void Promise.resolve().then(() => handle(request)).then(
        (value) => result({ value: value ?? null }),
        (error: unknown) => result({
          error: error instanceof BridgeRpcError
            ? { code: error.code, message: error.message }
            : { code: "DESKTOP_UNAVAILABLE", message: "Desktop could not complete the operation" },
        }),
      ).finally(() => inFlight.delete(id)).catch(reject);
    });
    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      try { read(chunk); } catch { reject(); }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
      if (authenticated === socket) {
        authenticated = undefined;
        // A launch token authenticates at most one companion connection.
        admitting = false;
        shutdown?.resolve();
      }
    });
  });

  function close() {
    if (closing) return closing;
    admitting = false;
    for (const socket of sockets) socket.destroy();
    closing = new Promise<void>((resolve) => server.close(() => resolve())).then(async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    });
    return closing;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        server.removeListener("error", reject);
        server.on("error", () => { void close().catch(() => undefined); });
        resolve();
      });
      if (socketPath) server.listen(socketPath);
      else server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    });
    if (socketPath) await chmod(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }

  const bound = server.address();
  const address = socketPath ?? (bound && typeof bound === "object" ? `127.0.0.1:${bound.port}` : "");
  return {
    bootstrap: { transport, address, token, ...identity },
    authenticated: () => authenticated !== undefined && !authenticated.destroyed,
    emit(stream: BridgeStream, event: BridgeEvent, value: unknown) {
      if (!admitting || !authenticated) return;
      const seq = (sequences.get(stream) ?? 0) + 1;
      try {
        if (send(authenticated, { type: "event", generation: identity.generation, stream, seq, event, value })) {
          sequences.set(stream, seq);
        }
      } catch {
        authenticated.destroy();
      }
    },
    shutdown() {
      if (shutdownRequested) return shutdownRequested;
      admitting = false;
      for (const socket of sockets) if (socket !== authenticated) socket.destroy();
      const socket = authenticated;
      if (!socket) return Promise.resolve();
      shutdownRequested = new Promise<void>((resolve) => {
        const id = randomUUID();
        shutdown = { id, resolve };
        if (!send(socket, { type: "request", id, generation: identity.generation, op: "shutdown", params: null })) resolve();
      });
      return shutdownRequested;
    },
    close,
  };
}

export type RemoteIpc = Awaited<ReturnType<typeof openRemoteIpc>>;
