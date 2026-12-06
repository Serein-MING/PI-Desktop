import { hostname } from "node:os";
import { join } from "node:path";
import type { App } from "electron";
import type { IagentRemoteUpdate, IagentUpdate } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { HostProcess } from "../host-process";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import { createIagentIntegration } from "./integration";
import { locateBridgeBinary } from "./remote/binary";
import { resolveNativeBridgeTarget } from "./remote/native-architecture";
import { createRemoteOperations } from "./remote/operations";
import { createRemoteSettingsStore } from "./remote/settings";
import { IagentRemoteSupervisor } from "./remote/supervisor";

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
  const iagent = createIagentIntegration({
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
      deviceName: (hostname().replace(/[\p{Cc}]/gu, "").trim() || "PI-Desktop").slice(0, 80),
      directory: join(userData, "remote-iagent", "ipc"),
      onStatus: (ownerId, status) => options.onRemoteChange({ ownerId, status }),
      warn: options.onRemoteError,
      async locate(signal) {
        const target = await resolveNativeBridgeTarget((method) => needHost().call(method));
        signal.throwIfAborted();
        return locateBridgeBinary({
          target, userData, signal, resourcesPath: process.resourcesPath,
          desktopVersion: app.getVersion(), development: !app.isPackaged,
        });
      },
      createOperations(context) {
        const bridge = options.getBridge();
        if (!bridge || !invoke) throw new Error("Agent Host is unavailable");
        const host = needHost();
        return createRemoteOperations({
          ...context, dataDir: options.dataDir, host, bridge, invoke,
          isCurrent: () => context.isCurrent() && getHost() === host && host.isAvailable() && options.getBridge() === bridge,
          activeTurns: options.getActiveTurns(),
          onActiveTurns: options.onActiveRemoteTurns,
          notifyDesktop: options.onRemoteSessionChanged,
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
