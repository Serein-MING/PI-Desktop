import { execFileSync, spawnSync } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseBridgeManifest, readBridgeJson, RELEASE_MANIFEST, verifyBridgeBinary } from "../electron/main/iagent/remote/binary.ts";

export function isSignedMacLane(context, env = process.env) {
  return env.MACOS_SIGN_RELEASE === "true" || (env.MACOS_SIGN_RELEASE !== "false" &&
    env.CSC_IDENTITY_AUTO_DISCOVERY !== "false" &&
    Boolean(context.packager.forceCodeSigning || env.CSC_LINK || env.APPLE_TEAM_ID));
}

export function bridgeResources(context) {
  return context.electronPlatformName === "darwin"
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources", "iagent-bridge")
    : join(context.appOutDir, "resources", "iagent-bridge");
}

export async function packagedBridgeEntries(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const result = [];
  for (const entry of entries) {
    const target = /^(darwin|windows|linux)-(arm64|amd64|386)$/.exec(entry.name);
    if (!entry.isDirectory() || !target) throw new Error(`Invalid staged iAgent bridge entry ${entry.name}`);
    const directory = join(root, entry.name);
    const manifestPath = join(directory, RELEASE_MANIFEST);
    const manifest = parseBridgeManifest(await readBridgeJson(manifestPath), { platform: target[1], arch: target[2] });
    const path = join(directory, manifest.filename);
    result.push({ path, manifestPath, manifest });
  }
  return result;
}

export async function verifyPackagedIagentBridge(root, { teamId, run = signatureCommand } = {}) {
  for (const { path, manifest } of await packagedBridgeEntries(root)) {
    await verifyBridgeBinary(path, manifest);
    if (manifest.platform !== "darwin") continue;
    run("lipo", ["-verify_arch", manifest.arch === "amd64" ? "x86_64" : manifest.arch, path]);
    run("codesign", ["--verify", "--strict", "--verbose=2", path]);
    if (teamId) {
      const identity = run("codesign", ["--display", "--verbose=4", path], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
      // codesign displays signature metadata on stderr.
      const metadata = typeof identity === "string" ? identity : "";
      if (!new RegExp(`^TeamIdentifier=${teamId}$`, "m").test(metadata) ||
          !/^Authority=Developer ID Application:/m.test(metadata) || !/^CodeDirectory .*\(runtime\)/m.test(metadata)) {
        throw new Error("iAgent bridge is missing its Developer ID team or hardened runtime signature");
      }
    }
  }
}

function signatureCommand(binary, args, options) {
  if (binary === "codesign" && args[0] === "--display") {
    // spawnSync is needed to capture the successful command's stderr.
    const { status, stderr, error } = spawnSync(binary, args, { ...options, stdio: ["ignore", "ignore", "pipe"] });
    if (error || status !== 0) throw error ?? new Error("Could not inspect the iAgent bridge signature");
    return stderr;
  }
  return execFileSync(binary, args, options);
}


export default async function afterSign(context) {
  const root = bridgeResources(context);
  if (!(await packagedBridgeEntries(root)).length) return;
  const signed = context.electronPlatformName === "darwin" && isSignedMacLane(context);
  const teamId = signed ? process.env.APPLE_TEAM_ID : undefined;
  if (signed && !/^[A-Z0-9]{10}$/.test(teamId ?? "")) throw new Error("Invalid iAgent bridge signing team");
  await verifyPackagedIagentBridge(root, { teamId });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , app, teamId] = process.argv;
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "") || !(await lstat(app)).isDirectory()) throw new Error("Invalid macOS release verification inputs");
  await verifyPackagedIagentBridge(join(app, "Contents", "Resources", "iagent-bridge"), { teamId, run: signatureCommand });
}
