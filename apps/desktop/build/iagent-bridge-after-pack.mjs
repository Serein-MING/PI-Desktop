import { execFileSync } from "node:child_process";
import { chmod, copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectBridgeBinary, verifyBridgeBinary } from "../electron/main/iagent/remote/binary.ts";
import { writeBridgeReleaseFragment } from "../../../scripts/prepare-iagent-bridge.mjs";
import { bridgeResources, isSignedMacLane, packagedBridgeEntries } from "./iagent-bridge-after-sign.mjs";

export async function bridgeMacSigningIdentity(context, env = process.env, run = execFileSync) {
  if (!isSignedMacLane(context, env)) return { identity: "-" };
  const teamId = env.APPLE_TEAM_ID;
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "")) throw new Error("A Developer ID team is required to sign the iAgent bridge");
  // Reuse the temporary keychain electron-builder creates from CSC_LINK.
  const { keychainFile } = await context.packager.codeSigningInfo.value;
  const identities = run("security", [
    "find-identity", "-v", "-p", "codesigning", ...(keychainFile ? [keychainFile] : []),
  ], { encoding: "utf8" });
  const qualifier = context.packager.platformSpecificBuildOptions?.identity ?? env.CSC_NAME;
  const matches = [...identities.matchAll(/^\s*\d+\) ([A-Fa-f0-9]{40}) "Developer ID Application: ([^"]+)"\s*$/gm)]
    .filter((entry) => entry[2].endsWith(`(${teamId})`) && (!qualifier || entry[0].includes(qualifier)));
  if (matches.length !== 1) throw new Error("Could not find the configured iAgent bridge Developer ID signing identity");
  return { identity: matches[0][1], keychainFile };
}

export async function packIagentBridge(context, { env = process.env, run = execFileSync } = {}) {
  const root = bridgeResources(context);
  const entries = await packagedBridgeEntries(root);
  if (!entries.length) return;
  const mac = context.electronPlatformName === "darwin";
  const signing = mac ? await bridgeMacSigningIdentity(context, env, run) : undefined;
  if (mac && (entries.length !== 1 || entries[0].manifest.platform !== "darwin" ||
      entries[0].manifest.arch !== (context.arch === 3 ? "arm64" : "amd64") || ![1, 3].includes(context.arch))) {
    throw new Error("iAgent bridge architecture differs from the macOS package lane");
  }
  const tag = `v${context.packager.appInfo.version}`;
  const companion = join(context.outDir, "companion");
  for (const { path, manifestPath, manifest } of entries) {
    await verifyBridgeBinary(path, manifest);
    if (manifest.platform !== "windows") await chmod(path, 0o755);
    if (signing) {
      const { identity, keychainFile } = signing;
      if (identity === "-") run("codesign", ["--force", "--sign", "-", "--timestamp=none", path]);
      else run("codesign", [
        "--force", "--sign", identity, "--options", "runtime", "--timestamp",
        ...(keychainFile ? ["--keychain", keychainFile] : []), path,
      ]);
      run("lipo", ["-verify_arch", manifest.arch === "amd64" ? "x86_64" : manifest.arch, path]);
      run("codesign", ["--verify", "--strict", "--verbose=2", path]);
    }
    const signed = { ...manifest, ...(await inspectBridgeBinary(path, manifest)) };
    await writeFile(manifestPath, JSON.stringify(signed) + "\n");
    await writeBridgeReleaseFragment(companion, tag, signed);
    await copyFile(path, join(companion, signed.filename));
  }
}

export default packIagentBridge;
