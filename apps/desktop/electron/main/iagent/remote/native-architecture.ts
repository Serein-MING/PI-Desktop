import { execFile } from "node:child_process";
import { machine } from "node:os";
import { promisify } from "node:util";

export type BridgePlatform = "darwin" | "windows" | "linux";
export type BridgeArchitecture = "arm64" | "amd64" | "386";
export type BridgeTarget = { platform: BridgePlatform; arch: BridgeArchitecture };

export async function resolveNativeBridgeTarget(
  host: (method: "host.nativeArchitecture") => Promise<{ arch: string }>,
  platform = process.platform,
  processArch = process.arch,
): Promise<BridgeTarget> {
  if (platform === "win32") {
    const { arch } = await host("host.nativeArchitecture");
    if (arch === "arm64" || arch === "x64" || arch === "ia32") {
      return { platform: "windows", arch: arch === "x64" ? "amd64" : arch === "ia32" ? "386" : arch };
    }
  }
  if (platform === "darwin") {
    if (processArch === "arm64") return { platform, arch: "arm64" };
    if (processArch === "x64") {
      // A translated Intel build can still launch a native Apple Silicon helper.
      const { stdout } = await promisify(execFile)("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], {
        timeout: 2_000,
      }).catch(() => ({ stdout: "" }));
      return { platform, arch: stdout.trim() === "1" ? "arm64" : "amd64" };
    }
  }
  if (platform === "linux") {
    const native = machine();
    if (native === "aarch64" || native === "arm64") return { platform, arch: "arm64" };
    if (native === "x86_64") return { platform, arch: "amd64" };
  }
  throw new Error("No Raymond bridge is available for this native architecture");
}
