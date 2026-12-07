import { hostname } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { net, session, type App, type ClientRequestConstructorOptions } from "electron";
import type { IagentRemoteUpdate, IagentUpdate } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { HostProcess } from "../host-process";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import { createIagentIntegration, type IagentIntegration } from "./integration";
import { locateBridgeBinary, type BridgeDownloadHop } from "./remote/binary";
import { resolveNativeBridgeTarget } from "./remote/native-architecture";
import { createRemoteOperations } from "./remote/operations";
import { createRemoteSettingsStore } from "./remote/settings";
import { IagentRemoteSupervisor } from "./remote/supervisor";

export function createElectronBridgeHop(
  requestImpl: (options: ClientRequestConstructorOptions) => Electron.ClientRequest = (options) => net.request(options),
  getSession: () => Electron.Session = () => session.defaultSession,
): BridgeDownloadHop {
  return (url, signal) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // net.fetch cancels manual redirects before their location can be validated.
    const req = requestImpl({
      session: getSession(),
      url: url.href,
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      bypassCustomProtocolHandlers: true,
      headers: { "Cache-Control": "no-cache" },
    });
    let settled = false;
    const rejectPending = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const abort = () => {
      forgetAbort();
      rejectPending(signal.reason);
      req.abort();
    };
    const forgetAbort = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    req.once("error", (error) => {
      forgetAbort();
      rejectPending(error);
    });
    req.once("redirect", (_status, _method, redirect) => {
      if (settled) return;
      forgetAbort();
      settled = true;
      resolve({ redirect });
      req.abort();
    });
    req.once("response", (response) => {
      if (settled) return;
      if (response.statusCode !== 200 || !(response instanceof Readable)) {
        forgetAbort();
        rejectPending(new Error(`Raymond bridge release asset unavailable (HTTP ${response.statusCode})`));
        req.abort();
        return;
      }
      response.once("close", forgetAbort);
      response.once("aborted", () => response.destroy(new Error("Raymond bridge download was interrupted")));
      settled = true;
      resolve({ stream: response });
    });
    if (signal.aborted) {
      abort();
      return;
    }
    req.end();
  });
}

export function installIagentRuntime(options: {
  app: App;
  modelsDevCatalog: ModelsDevCatalog;
  getHost: () => HostProcess | null;
  getBridge: () => AgentHostBridge | null;
  dataDir: string;
  getActiveTurns: () => ReadonlyMap<string, string>;
  onChange: (update: IagentUpdate) => void;
  onRemoteChange: (update: IagentRemoteUpdate) => void;
  onActiveRemoteTurns: (active: boolean) => void;
  onRemoteSessionChanged: (sessionId?: string, approval?: boolean) => void;
  onRefreshError: (area: "account" | "metadata" | "pricing") => void;
  onRemoteError: (message: string) => void;
}) {
  const { app, getHost, onChange, onRefreshError, modelsDevCatalog } = options;
  let invoke: ((channel: string, args: readonly unknown[]) => Promise<unknown>) | undefined;
  const needHost = () => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    return host;
  };
  const userData = app.getPath("userData");
  const iagent: IagentIntegration = createIagentIntegration({
    call: <T,>(method: string, params?: unknown): Promise<T> => {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      return host.call<T>(method, params);
    },
    language: () => app.getLocale(),
    modelsDevCatalog,
    onBackgroundError: onRefreshError,
    onChange,
    createRemote: (account) => new IagentRemoteSupervisor({
      account,
      store: createRemoteSettingsStore(userData),
      deviceName: (hostname().replace(/[\p{Cc}]/gu, "").trim() || "Raymond").slice(0, 80),
      directory: join(userData, "remote-iagent", "ipc"),
      onStatus: (ownerId, status) => options.onRemoteChange({ ownerId, status }),
      warn: options.onRemoteError,
      async locate(signal) {
        const target = await resolveNativeBridgeTarget((method) => needHost().call(method));
        signal.throwIfAborted();
        return locateBridgeBinary({
          target, userData, signal, resourcesPath: process.resourcesPath,
          desktopVersion: app.getVersion(), development: !app.isPackaged,
          requestHop: createElectronBridgeHop(),
        });
      },
      createOperations(context) {
        const bridge = options.getBridge();
        if (!bridge || !invoke) throw new Error("Agent Host is unavailable");
        const host = needHost();
        const isCurrent = () => context.isCurrent() && getHost() === host && host.isAvailable() && options.getBridge() === bridge;
        return createRemoteOperations({
          ...context, dataDir: options.dataDir, host, bridge, invoke,
          iagentImages: {
            status: () => iagent.status(),
            setImageModel: (input) => iagent.setImageModel(input),
          },
          isCurrent,
          activeTurns: options.getActiveTurns(),
          onActiveTurns: options.onActiveRemoteTurns,
          notifyDesktop(sessionId, approval) {
            options.onRemoteSessionChanged(sessionId, approval);
            if (sessionId !== undefined) return;
            // The Raymond catalog event also refreshes settings in the renderer.
            void iagent.status().then((status) => {
              if (isCurrent()) onChange({ status, catalogChanged: true });
            }).catch(() => onRefreshError("account"));
          },
          warn: options.onRemoteError,
        });
      },
    }),
  });
  const refresh = () => {
    if (getHost()?.isAvailable()) void iagent.refresh().catch(() => onRefreshError("account"));
  };
  app.on("browser-window-focus", refresh);
  const timer = setInterval(refresh, 60_000).unref();
  app.once("will-quit", () => {
    clearInterval(timer);
    app.removeListener("browser-window-focus", refresh);
  });
  return {
    iagent,
    startRemote(nextInvoke: NonNullable<typeof invoke>) {
      invoke = nextInvoke;
      iagent.remote?.start();
      refresh();
    },
    managedProviders: () => {
      refresh();
      return iagent.providers();
    },
  };
}
