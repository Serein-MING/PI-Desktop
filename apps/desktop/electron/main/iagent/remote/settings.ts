import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const DEVICE_ID = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[a-f0-9]{64}$/;

export type RemoteBinding = {
  deviceId: string;
  bridgeVersion: string;
  revocationSecret: string;
  enrolled: boolean;
};

export type RemoteSettings = {
  enabled: boolean;
  allowRemoteDesktopApprovals: boolean;
  binding?: RemoteBinding;
  pendingCleanup?: "suspend" | "unlink";
};

const defaults = (): RemoteSettings => ({ enabled: false, allowRemoteDesktopApprovals: true });
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function privateDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error("Invalid Raymond remote data directory");
  if (process.platform !== "win32") chmodSync(path, 0o700);
}

/** Main owns this state. The companion only receives the separate bridge subdirectory. */
export function createRemoteSettingsStore(userData: string) {
  const root = join(userData, "remote-iagent");
  const accounts = join(root, "accounts");
  const accountDirectory = (ownerId: number) => {
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new Error("Invalid Raymond account ID");
    return join(accounts, String(ownerId));
  };
  function ensure(ownerId: number) {
    mkdirSync(userData, { recursive: true, mode: 0o700 });
    privateDirectory(root);
    privateDirectory(accounts);
    const dir = accountDirectory(ownerId);
    privateDirectory(dir);
    return dir;
  }

  return {
    read(ownerId: number): RemoteSettings {
      const dir = accountDirectory(ownerId);
      const path = join(dir, "settings.json");
      try {
        for (const parent of [root, accounts, dir]) {
          if (!lstatSync(parent).isDirectory()) throw new Error("Invalid Raymond remote data directory");
        }
        const file = lstatSync(path);
        if (!file.isFile() || file.size > 16 * 1024) throw new Error("Invalid Raymond remote settings file");
        const value = JSON.parse(readFileSync(path, "utf8")) as RemoteSettings;
        const { binding, pendingCleanup } = value;
        if (binding && (
          !DEVICE_ID.test(binding.deviceId) || typeof binding.bridgeVersion !== "string" ||
          !binding.bridgeVersion || !SECRET.test(binding.revocationSecret) || typeof binding.enrolled !== "boolean"
        )) throw new Error("Invalid Raymond remote binding");
        if (pendingCleanup !== undefined && (!binding || !["suspend", "unlink"].includes(pendingCleanup))) {
          throw new Error("Invalid Raymond remote cleanup marker");
        }
        return {
          enabled: value.enabled === true,
          allowRemoteDesktopApprovals: value.allowRemoteDesktopApprovals !== false,
          ...(binding ? { binding } : {}),
          ...(pendingCleanup ? { pendingCleanup } : {}),
        };
      } catch (error) {
        if (isMissing(error)) return defaults();
        throw error;
      }
    },
    write(ownerId: number, value: RemoteSettings) {
      const dir = ensure(ownerId);
      const temporary = join(dir, `settings-${randomUUID()}.tmp`);
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        try {
          writeFileSync(descriptor, JSON.stringify(value) + "\n");
          fsyncSync(descriptor);
        } finally {
          closeSync(descriptor);
        }
        renameSync(temporary, join(dir, "settings.json"));
        if (process.platform !== "win32") {
          const parent = openSync(dir, "r");
          try { fsyncSync(parent); } finally { closeSync(parent); }
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    owners(): number[] {
      try {
        if (!lstatSync(dirname(accounts)).isDirectory() || !lstatSync(accounts).isDirectory()) return [];
        return readdirSync(accounts, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name))
          .map((entry) => Number(entry.name)).filter(Number.isSafeInteger);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
    },
    bridgeDirectory(ownerId: number): string {
      const path = join(ensure(ownerId), "bridge");
      privateDirectory(path);
      return path;
    },
    removeBridgeDirectory(ownerId: number) {
      // Resolve through checked parents. rm unlinks a symlink at the leaf.
      rmSync(join(ensure(ownerId), "bridge"), { recursive: true, force: true });
    },
  };
}

export type RemoteSettingsStore = ReturnType<typeof createRemoteSettingsStore>;
