import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { IAGENT_ORIGIN, type IagentRemoteStatus } from "@pi-desktop/shared";
import type { IagentAccount, IagentSession } from "../account.ts";
import {
  BRIDGE_CAPABILITIES, BridgeRpcError, bridgeObject, openRemoteIpc,
  type BridgeIdentity, type RemoteIpc,
} from "./ipc-server.ts";
import type { RemoteOperations } from "./operations.ts";
import { DEVICE_ID, type RemoteBinding, type RemoteSettingsStore } from "./settings.ts";

const control = "/site-api/coding/desktop";
const PROTOCOL_TIMEOUT = 30_000;
const CLEANUP_INTERVAL = 60_000;
const STDOUT_LINE_LIMIT = 64 * 1024;

type LineChild = ReturnType<typeof observeChild>;
type Attempt = {
  owner: IagentSession;
  generation: string;
  cancel: AbortController;
  child?: LineChild;
  ipc?: RemoteIpc;
  operations?: RemoteOperations;
  stopping?: Promise<void>;
  ready?: boolean;
};

type SupervisorOptions = {
  account: Pick<IagentAccount, "session" | "authenticated" | "assertSession">;
  store: RemoteSettingsStore;
  deviceName: string;
  directory: string;
  testServer?: string;
  locate(signal: AbortSignal): Promise<{ path: string; version?: string }>;
  createOperations(options: BridgeIdentity & {
    bridgeVersion: string;
    mediaSeed: Buffer;
    isCurrent(): boolean;
    allowDesktopApprovals(): boolean;
    emit: RemoteIpc["emit"];
  }): RemoteOperations;
  onStatus(ownerId: number, status: IagentRemoteStatus): void;
  warn(message: string): void;
  fetchImpl?: typeof fetch;
  spawnChild?: (path: string, args: string[]) => ChildProcessWithoutNullStreams;
  openIpc?: typeof openRemoteIpc;
  graceMs?: number;
  killTimeoutMs?: number;
  protocolTimeoutMs?: number;
};

function safeBridgeErrorReason(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : "";
  const reason = message
    .replace(/https?:\/\/\S+|iac_\S+|Bearer\s+\S+/gi, "[redacted]")
    .replace(/(["'])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\r\n]*?\1/g, "[redacted]")
    .replace(/(?:\/[^\s/]+){2,}|[A-Za-z]:[\\/][^\s]+|\\\\[^\s]+|[A-Za-z0-9_+\/-]{24,}={0,2}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trimEnd();
  return reason || undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // A failed child can settle its second handshake before it is awaited.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

async function until<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = deferred<never>();
  const canceled = () => abort.reject(signal?.reason);
  signal?.addEventListener("abort", canceled, { once: true });
  try {
    return await Promise.race([
      promise, abort.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Raymond bridge operation timed out")), ms);
      }),
    ]);
  } finally {
    signal?.removeEventListener("abort", canceled);
    clearTimeout(timer);
  }
}

function observeChild(child: ChildProcessWithoutNullStreams, onMessage: (message: Record<string, unknown>) => void, onFailure: () => void) {
  const terminated = deferred<void>();
  let exited = false;
  let closed = false;
  let spawnFailed = false;
  let pending = "";
  let invalid = false;
  const settle = () => {
    if ((exited || spawnFailed) && closed) terminated.resolve();
  };
  child.once("exit", () => { exited = true; settle(); });
  child.once("close", () => { closed = true; settle(); });
  child.on("error", () => {
    if (!child.pid) spawnFailed = true;
    settle();
    onFailure();
  });
  child.stdin.on("error", () => onFailure());
  // Never forward child output to Desktop logs. It can contain private paths.
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (invalid) return;
    pending += chunk;
    try {
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        if (newline > STDOUT_LINE_LIMIT) throw new Error("Oversize bridge status");
        const parsed = bridgeObject(JSON.parse(pending.slice(0, newline)));
        pending = pending.slice(newline + 1);
        if (!parsed) throw new Error("Invalid bridge status");
        onMessage(parsed);
      }
      if (pending.length > STDOUT_LINE_LIMIT) throw new Error("Oversize bridge status");
    } catch {
      invalid = true;
      onFailure();
    }
  });
  return {
    child,
    terminated: terminated.promise,
    hasExited: () => exited || spawnFailed,
    send(value: unknown, end = false) {
      const line = JSON.stringify(value) + "\n";
      if (end) child.stdin.end(line);
      else child.stdin.write(line);
    },
  };
}

function spawnBridge(path: string, args: string[]) {
  // Account credentials live in IagentAccount. The companion only needs an
  // OS environment, its own data directory and credentials received on stdin.
  const env: NodeJS.ProcessEnv = {};
  const allowed = /^(?:PATH|HOME|USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
  for (const [key, value] of Object.entries(process.env)) if (allowed.test(key)) env[key] = value;
  return spawn(path, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
}

function validVersion(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/.test(value);
}

function validCapabilities(value: unknown): boolean {
  return Array.isArray(value) && value.length === BRIDGE_CAPABILITIES.length &&
    new Set(value).size === BRIDGE_CAPABILITIES.length && BRIDGE_CAPABILITIES.every((capability) => value.includes(capability));
}

export class IagentRemoteSupervisor {
  private readonly fetchImpl: typeof fetch;
  private readonly options: SupervisorOptions;
  private readonly server: string;
  private readonly retiring = new Set<Attempt>();
  private tail = Promise.resolve();
  private account?: IagentSession;
  private current?: Attempt;
  private state: IagentRemoteStatus["state"] = "disabled";
  private peers: number | undefined;
  private running = false;
  private quitting = false;
  private interval?: ReturnType<typeof setInterval>;
  private expires?: ReturnType<typeof setTimeout>;
  private cleanupPending = false;

  constructor(options: SupervisorOptions) {
    this.options = options;
    const testServer = options.testServer ? new URL(options.testServer) : undefined;
    if (testServer && !/^http:\/\/127\.0\.0\.1:\d+$/.test(testServer.origin)) {
      throw new Error("Invalid Raymond bridge test origin");
    }
    this.server = testServer?.origin ?? IAGENT_ORIGIN;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  status(ownerId: number): IagentRemoteStatus {
    const { enabled, allowRemoteDesktopApprovals, binding, pendingCleanup } = this.options.store.read(ownerId);
    const active = this.account?.user.id === ownerId;
    return {
      enabled, allowRemoteDesktopApprovals,
      state: active ? this.state : "disabled",
      deviceName: this.options.deviceName,
      ...(binding ? { deviceId: binding.deviceId } : {}),
      ...(active && this.peers !== undefined ? { peers: this.peers } : {}),
      ...(pendingCleanup ? { cleanupPending: true } : {}),
    };
  }

  start() {
    if (this.running || this.quitting) return;
    this.running = true;
    void this.options.account.session().then((session) => this.observeAccount(session)).catch(() => {
      this.options.warn("Could not load Raymond remote account");
    }).finally(() => this.retryCleanup());
    this.interval = setInterval(() => this.retryCleanup(), CLEANUP_INTERVAL).unref();
  }

  observeAccount(session: IagentSession | undefined) {
    if (!this.running || this.quitting) return;
    if (session && (session.expired || session.expiresAt <= Date.now())) {
      if (this.account === session) void this.invalidateAccount(session).catch(() => this.options.warn("Raymond remote account cutoff failed"));
      return;
    }
    if (this.account === session) return;
    if (this.account) void this.invalidateAccount(this.account).catch(() => this.options.warn("Raymond remote account cutoff failed"));
    this.account = session;
    this.state = "disabled";
    this.peers = undefined;
    if (!session) return;
    const saved = this.options.store.read(session.user.id);
    if (saved.enabled) this.launch(session);
    else this.publish(session.user.id);
  }

  /** Called before IagentAccount clears credentials. Do not wait on account HTTP here. */
  invalidateAccount(session: IagentSession): Promise<void> {
    const ownerId = session.user.id;
    const stopping = this.current?.owner === session ? this.cutoff() : this.stopRetiring(ownerId);
    if (this.account === session) {
      this.state = "disabled";
      this.peers = undefined;
      this.account = undefined;
      clearTimeout(this.expires);
    }
    try {
      const saved = this.options.store.read(ownerId);
      if (saved.enabled || saved.binding) this.options.store.write(ownerId, {
        ...saved, enabled: false, ...(saved.binding ? { pendingCleanup: "unlink" } : {}),
      });
      this.retryCleanup();
      return stopping;
    } catch (error) {
      // Stop the local side even if the settings filesystem is unavailable.
      return stopping.then(() => { throw error; });
    }
  }

  async setEnabled(session: IagentSession, enabled: boolean) {
    this.assertAccount(session);
    const ownerId = session.user.id;
    const saved = this.options.store.read(ownerId);
    if (!enabled) {
      const stopped = this.cutoff();
      this.peers = undefined;
      this.state = "disabled";
      try {
        this.options.store.write(ownerId, {
          ...saved, enabled: false,
          ...(saved.binding ? { pendingCleanup: saved.pendingCleanup === "unlink" || !saved.binding.enrolled ? "unlink" : "suspend" } : {}),
        });
        this.publish(ownerId);
        this.retryCleanup();
      } finally {
        await stopped;
      }
    } else {
      this.options.store.write(ownerId, { ...saved, enabled: true });
      if (!this.current) this.launch(session);
    }
    return this.status(ownerId);
  }

  setAllowDesktopApprovals(session: IagentSession, allowed: boolean) {
    this.assertAccount(session);
    const ownerId = session.user.id;
    this.options.store.write(ownerId, { ...this.options.store.read(ownerId), allowRemoteDesktopApprovals: allowed });
    this.current?.operations?.approvalsChanged();
    this.publish(ownerId);
    return this.status(ownerId);
  }

  retry(session: IagentSession) {
    this.assertAccount(session);
    if (this.options.store.read(session.user.id).enabled) {
      void this.cutoff().catch(() => this.options.warn("Could not stop the previous Raymond bridge"));
      this.launch(session);
    } else this.retryCleanup();
    return this.status(session.user.id);
  }

  async disconnect(session: IagentSession) {
    this.assertAccount(session);
    await this.invalidateAccount(session);
    if (this.account === undefined && this.running && !this.quitting && !session.expired && session.expiresAt > Date.now()) {
      this.options.account.assertSession(session);
      this.observeAccount(session);
    }
    return this.status(session.user.id);
  }

  isEnabled() {
    if (this.quitting || !this.account) return false;
    try { return this.options.store.read(this.account.user.id).enabled; }
    catch { return false; }
  }

  catalogChanged() { this.current?.operations?.catalogChanged(); }

  async shutdownForInstallOrQuit(): Promise<void> {
    this.quitting = true;
    clearInterval(this.interval);
    clearTimeout(this.expires);
    try {
      await Promise.all([this.cutoff(), this.stopRetiring()]);
    } catch (error) {
      this.state = "error";
      if (this.account) this.publish(this.account.user.id);
      throw error;
    }
  }

  shutdownForQuitOrUpdate() { return this.shutdownForInstallOrQuit(); }

  private assertAccount(session: IagentSession) {
    this.options.account.assertSession(session);
    if (!this.running || this.quitting || session.expiresAt <= Date.now()) {
      throw new BridgeRpcError("DESKTOP_UNAVAILABLE", "Raymond account or Desktop is unavailable");
    }
    this.observeAccount(session);
  }

  private live(attempt: Attempt) {
    return !this.quitting && this.current === attempt && this.account === attempt.owner &&
      this.account.user.id === attempt.owner.user.id && !attempt.cancel.signal.aborted &&
      !attempt.owner.expired && attempt.owner.expiresAt > Date.now();
  }

  private assertAttempt(attempt: Attempt) {
    if (!this.live(attempt)) throw new BridgeRpcError("STALE", "The Raymond bridge generation has been replaced");
    this.options.account.assertSession(attempt.owner);
  }

  private publish(ownerId: number) {
    this.options.onStatus(ownerId, this.status(ownerId));
  }

  private queue(action: () => Promise<void>) {
    const promise = this.tail.then(action);
    this.tail = promise.catch(() => undefined);
    return promise;
  }

  private watchExpiry(attempt: Attempt) {
    clearTimeout(this.expires);
    const timeout = Math.min(2_147_483_647, Math.max(1, attempt.owner.expiresAt - Date.now()));
    this.expires = setTimeout(() => {
      if (this.current !== attempt) return;
      if (attempt.owner.expiresAt > Date.now() && !attempt.owner.expired) this.watchExpiry(attempt);
      else void this.invalidateAccount(attempt.owner).catch(() => this.options.warn("Raymond remote expiry cleanup failed"));
    }, timeout).unref();
  }

  private launch(owner: IagentSession) {
    const attempt: Attempt = { owner, generation: randomUUID(), cancel: new AbortController() };
    this.current = attempt;
    this.state = "connecting";
    this.peers = undefined;
    this.watchExpiry(attempt);
    this.publish(owner.user.id);
    void this.queue(async () => {
      try {
        await this.connect(attempt);
      } catch (error) {
        if (this.current !== attempt) return;
        this.state = "error";
        this.peers = undefined;
        await this.cutoff().catch(() => this.options.warn("Could not stop the Raymond bridge"));
        if (this.account === owner && this.state === "error") this.publish(owner.user.id);
        const reason = safeBridgeErrorReason(error);
        this.options.warn(reason ? `Could not connect the Raymond remote bridge: ${reason}` : "Could not connect the Raymond remote bridge");
      }
    }).catch(() => this.options.warn("Could not update Raymond remote bridge state"));
  }

  private retryCleanup() {
    if (this.quitting || this.cleanupPending) return;
    this.cleanupPending = true;
    void this.queue(async () => {
      try {
        for (const ownerId of this.options.store.owners()) {
          if (this.quitting) break;
          if (this.current?.owner.user.id === ownerId) continue;
          try { await this.cleanup(ownerId); }
          catch { this.options.warn("Raymond remote binding cleanup is pending"); }
        }
      } finally {
        this.cleanupPending = false;
      }
    }).catch(() => this.options.warn("Could not read pending Raymond binding cleanup"));
  }

  private async cleanup(ownerId: number) {
    const settings = this.options.store.read(ownerId);
    const binding = settings.binding;
    const action = settings.pendingCleanup ?? (binding && !binding.enrolled ? "unlink" : undefined);
    if (!binding || !action) return;
    await this.stopRetiring(ownerId);
    const result = await this.fetchImpl(`${this.server}${control}/binding`, {
      method: "POST", redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${binding.revocationSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: binding.deviceId, action }),
      signal: AbortSignal.timeout(10_000),
    });
    await result.body?.cancel();
    // The control plane reports an absent binding as 403. Only unlink can
    // settle locally on that response, because it discards the old identity.
    if (result.status !== 204 && !(action === "unlink" && result.status === 403)) {
      throw new Error("Raymond remote binding cleanup did not complete");
    }
    const latest = this.options.store.read(ownerId);
    if (latest.binding?.revocationSecret !== binding.revocationSecret ||
        (latest.pendingCleanup ?? (latest.binding?.enrolled ? undefined : "unlink")) !== action) return;
    if (action === "unlink") this.options.store.removeBridgeDirectory(ownerId);
    this.options.store.write(ownerId, {
      ...latest, pendingCleanup: undefined, ...(action === "unlink" ? { binding: undefined } : {}),
    });
    if (this.account?.user.id === ownerId) this.publish(ownerId);
  }

  private async connect(attempt: Attempt) {
    this.assertAttempt(attempt);
    const ownerId = attempt.owner.user.id;
    const signal = attempt.cancel.signal;
    await this.stopRetiring();
    this.assertAttempt(attempt);
    await this.cleanup(ownerId);
    this.assertAttempt(attempt);
    const configResponse = await this.fetchImpl(`${this.server}/site-api/coding/config`, {
      redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    this.assertAttempt(attempt);
    if (!configResponse.ok) {
      await configResponse.body?.cancel();
      throw new Error("Raymond Coding configuration is unavailable");
    }
    const config = bridgeObject(await configResponse.json());
    this.assertAttempt(attempt);
    if (config?.piDesktopEnrollmentVersion !== 1) throw new Error("Raymond Desktop enrollment is unavailable");
    const binary = await this.options.locate(signal);
    this.assertAttempt(attempt);
    const dir = this.options.store.bridgeDirectory(ownerId);
    let binding = this.options.store.read(ownerId).binding;
    if (!binding?.enrolled) {
      binding = await this.enroll(attempt, binary, dir);
      this.assertAttempt(attempt);
    }
    // Executables may be replaced by a Desktop update without replacing the
    // installed binding. The ready hello and announcement carry the new version.
    const bridgeVersion = binary.version ?? binding.bridgeVersion;
    await this.options.account.authenticated(attempt.owner, `${control}/announce`, {
      deviceId: binding.deviceId, name: this.options.deviceName, bridgeVersion, capabilities: BRIDGE_CAPABILITIES,
    });
    this.assertAttempt(attempt);
    const identity: BridgeIdentity = {
      generation: attempt.generation, ownerId, deviceId: binding.deviceId, server: this.server,
    };
    const ipc = await (this.options.openIpc ?? openRemoteIpc)({
      identity, directory: this.options.directory, bridgeVersion: binary.version,
      handle: async (request) => {
        this.assertAttempt(attempt);
        if (!attempt.operations) throw new BridgeRpcError("DESKTOP_UNAVAILABLE", "Desktop bridge is starting");
        return attempt.operations.handle(request);
      },
    });
    if (!this.live(attempt)) {
      await ipc.close();
      this.assertAttempt(attempt);
    }
    attempt.ipc = ipc;
    attempt.operations = this.options.createOperations({
      ...identity, bridgeVersion,
      mediaSeed: createHmac("sha256", Buffer.from(binding.revocationSecret, "hex")).update("pi-image:v1").digest(),
      isCurrent: () => this.live(attempt),
      allowDesktopApprovals: () => this.live(attempt) && this.options.store.read(ownerId).allowRemoteDesktopApprovals,
      emit: ipc.emit,
    });
    const ready = deferred<void>();
    const child = observeChild(
      (this.options.spawnChild ?? spawnBridge)(binary.path, ["bridge", "--data", dir]),
      (line) => {
        if (!this.live(attempt) || line.generation !== attempt.generation) return;
        switch (line.type) {
          case "ready":
            if (attempt.ready || line.deviceId !== identity.deviceId || !validVersion(line.bridgeVersion) ||
                (binary.version !== undefined && line.bridgeVersion !== binary.version) ||
                !validCapabilities(line.capabilities) || !ipc.authenticated()) {
              ready.reject(new Error("Invalid Raymond bridge readiness"));
              break;
            }
            attempt.ready = true;
            this.state = "ready";
            this.publish(ownerId);
            ready.resolve();
            break;
          case "status":
            if (line.state === "stopped") {
              if (attempt.ready) this.failed(attempt);
              else ready.reject(new Error("Raymond bridge stopped before becoming ready"));
              break;
            }
            if (line.state === "reconnecting" || line.state === "connecting" || line.state === "ready") {
              this.state = attempt.ready ? line.state : "connecting";
              this.peers = typeof line.peers === "number" && Number.isSafeInteger(line.peers) && line.peers >= 0 ? line.peers : undefined;
              this.publish(ownerId);
            }
            break;
          case "revoked":
            if (line.deviceId === identity.deviceId) this.revoked(attempt);
            break;
          case "error":
            if (attempt.ready) this.failed(attempt);
            else ready.reject(new Error("Raymond bridge could not connect"));
            break;
        }
      },
      () => {
        if (attempt.ready) this.failed(attempt);
        else ready.reject(new Error("Raymond bridge process failed"));
      },
    );
    attempt.child = child;
    void child.terminated.then(() => {
      if (attempt.ready) this.failed(attempt);
      else ready.reject(new Error("Raymond bridge stopped before becoming ready"));
    });
    child.send(ipc.bootstrap);
    await until(ready.promise, this.options.protocolTimeoutMs ?? PROTOCOL_TIMEOUT, signal);
    this.assertAttempt(attempt);
  }

  private async enroll(attempt: Attempt, binary: { path: string; version?: string }, dir: string): Promise<RemoteBinding> {
    const ownerId = attempt.owner.user.id;
    const signal = attempt.cancel.signal;
    const timeout = this.options.protocolTimeoutMs ?? PROTOCOL_TIMEOUT;
    const identity = deferred<{ deviceId: string; bridgeVersion: string }>();
    const enrolled = deferred<Record<string, unknown>>();
    const failure = () => {
      const error = new Error("Raymond bridge enrollment failed");
      identity.reject(error);
      enrolled.reject(error);
    };
    let phase: "identity" | "key" | "enrolled" = "identity";
    const child = observeChild(
      (this.options.spawnChild ?? spawnBridge)(binary.path, ["enroll", "--data", dir, "--pi-desktop", "--server", this.server]),
      (line) => {
        if (!this.live(attempt)) return;
        if (phase === "identity" && line.type === "identity" && typeof line.deviceId === "string" && DEVICE_ID.test(line.deviceId) &&
            validVersion(line.bridgeVersion) && (binary.version === undefined || line.bridgeVersion === binary.version)) {
          phase = "key";
          identity.resolve({ deviceId: line.deviceId, bridgeVersion: line.bridgeVersion });
        } else if (phase === "enrolled" && line.type === "enrolled") enrolled.resolve(line);
        else failure();
      }, failure,
    );
    attempt.child = child;
    void child.terminated.then(failure);
    const device = await until(identity.promise, timeout, signal);
    this.assertAttempt(attempt);
    const revocationSecret = randomBytes(32).toString("hex");
    const binding: RemoteBinding = { ...device, revocationSecret, enrolled: false };
    this.options.store.write(ownerId, {
      ...this.options.store.read(ownerId), binding, pendingCleanup: "unlink",
    });
    const key = await this.options.account.authenticated<{ key?: string; expiresAt?: unknown }>(
      attempt.owner, `${control}/device-key`, {
        ...device, name: this.options.deviceName, capabilities: BRIDGE_CAPABILITIES,
        revocationHash: createHash("sha256").update(revocationSecret).digest("hex"),
      },
    );
    this.assertAttempt(attempt);
    if (typeof key?.key !== "string" || !/^iac_[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{32}$/.test(key.key) ||
        (typeof key.expiresAt !== "string" && typeof key.expiresAt !== "number")) throw new Error("Invalid Raymond device key");
    phase = "enrolled";
    child.send({ key: key.key, owner: String(ownerId), server: this.server }, true);
    const confirmed = await until(enrolled.promise, timeout, signal);
    this.assertAttempt(attempt);
    if (confirmed.owner !== ownerId || confirmed.deviceId !== device.deviceId || confirmed.bridgeVersion !== device.bridgeVersion) {
      throw new Error("Raymond enrollment identity changed");
    }
    await until(child.terminated, timeout, signal);
    this.assertAttempt(attempt);
    attempt.child = undefined;
    const complete = { ...binding, enrolled: true };
    this.options.store.write(ownerId, { ...this.options.store.read(ownerId), binding: complete, pendingCleanup: undefined });
    return complete;
  }

  private revoked(attempt: Attempt) {
    const ownerId = attempt.owner.user.id;
    const stopping = this.cutoff();
    this.state = "revoked";
    this.peers = undefined;
    const saved = this.options.store.read(ownerId);
    this.options.store.write(ownerId, { ...saved, enabled: false, ...(saved.binding ? { pendingCleanup: "unlink" } : {}) });
    this.publish(ownerId);
    void this.queue(async () => {
      await stopping;
      const latest = this.options.store.read(ownerId);
      if (latest.binding?.revocationSecret !== saved.binding?.revocationSecret || latest.pendingCleanup !== "unlink") return;
      this.options.store.removeBridgeDirectory(ownerId);
      this.options.store.write(ownerId, { ...latest, binding: undefined, pendingCleanup: undefined });
      if (this.account?.user.id === ownerId) this.publish(ownerId);
    }).catch(() => this.retryCleanup());
  }

  private failed(attempt: Attempt) {
    if (this.current !== attempt) return;
    this.state = "error";
    this.peers = undefined;
    void this.cutoff().catch(() => this.options.warn("Could not stop the Raymond bridge"));
    this.publish(attempt.owner.user.id);
  }

  private cutoff() {
    const attempt = this.current;
    if (!attempt) return Promise.resolve();
    this.current = undefined;
    clearTimeout(this.expires);
    attempt.cancel.abort();
    attempt.operations?.stopAdmission();
    this.retiring.add(attempt);
    return this.stop(attempt);
  }

  private stopRetiring(ownerId?: number) {
    return Promise.all([...this.retiring]
      .filter((attempt) => ownerId === undefined || attempt.owner.user.id === ownerId)
      .map((attempt) => this.stop(attempt))).then(() => undefined);
  }

  private stop(attempt: Attempt): Promise<void> {
    if (attempt.stopping) return attempt.stopping;
    attempt.stopping = (async () => {
      const child = attempt.child;
      const ipc = attempt.ipc;
      const disposed = attempt.operations?.dispose();
      void disposed?.catch(() => this.options.warn("Could not cancel queued Raymond remote work"));
      if (child) {
        // Keep stdin open until the companion replies to shutdown.
        if (ipc?.authenticated()) void ipc.shutdown().then(() => child.child.stdin.end());
        else child.child.stdin.end();
        try {
          await until(child.terminated, this.options.graceMs ?? 2_000);
        } catch {
          if (!child.hasExited()) child.child.kill("SIGKILL");
          await until(child.terminated, this.options.killTimeoutMs ?? 2_000);
        } finally {
          await ipc?.close();
        }
      } else {
        await ipc?.close();
      }
      if (disposed) await until(disposed, this.options.killTimeoutMs ?? 2_000);
      this.retiring.delete(attempt);
    })().finally(() => { attempt.stopping = undefined; });
    return attempt.stopping;
  }
}
