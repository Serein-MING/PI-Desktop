import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  bridgeTargetName, isAllowedBridgeRedirect, parseBridgeRelease, readBridgeJson, RELEASE_MANIFEST, verifyBridgeBinary,
} from "../apps/desktop/electron/main/iagent/remote/binary.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const STAGED = join(repo, "target", "iagent-bridge");
const RELEASE = join(repo, "apps", "desktop", "release", "companion");
const TARGETS = [
  { platform: "darwin", arch: "arm64" }, { platform: "darwin", arch: "amd64" },
  { platform: "windows", arch: "amd64" }, { platform: "windows", arch: "arm64" }, { platform: "windows", arch: "386" },
  { platform: "linux", arch: "amd64" }, { platform: "linux", arch: "arm64" },
];
const UPSTREAM_RELEASES = "https://cnb.cool/ai.iagent.dev/iagent-install/-/releases/download/";
const MAX_MANIFEST_BYTES = 64 * 1024;

export const PINNED_IAGENT_BRIDGE = {
  tag: "v0.2.5",
  manifestSha256: "d5a493c4fca77dea17606619d6ea6550fefd43ea1bb8163d2f129f5619ec0686",
  assets: {
    "darwin-arm64": { size: 10_738_770, sha256: "65cb2d2ae4a03bac9e5b460a35da18dc05571f69187d8c346dd7d9e7a9893a72" },
    "darwin-amd64": { size: 11_425_680, sha256: "8192616a6e8853b4c1fe01b1f81d9e56c649fe58066eec9e3e2346fb3a6e7cfb" },
    "windows-amd64": { size: 11_443_712, sha256: "797a4616dd9ebb9e8cdc807e0c1563cfb1df1cb9a8dda7af345f31edd3c81781" },
    "windows-arm64": { size: 10_521_600, sha256: "fbea3e17f9e7aca2a40fb9df7daa6c59080b34ebd805527d9beac51b060d0202" },
    "windows-386": { size: 10_887_168, sha256: "230f24c442ab85160df23828af0025c50ab618b1e72349b91822abdb700ffa30" },
    "linux-amd64": { size: 11_186_360, sha256: "1e2643ba39de82c9f16de78570976c6101d12d487586d2810ed1995778b5d887" },
    "linux-arm64": { size: 10_551_480, sha256: "8083aa9b1aed47936dda2967695b80358fb003a68bd6f10540c9906f37392fd4" },
  },
};

export const releaseFragmentName = (target) => `iagent-bridge-manifest.${bridgeTargetName(target)}.json`;

export async function writeBridgeReleaseFragment(directory, tag, manifest) {
  const { version, ...asset } = manifest;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, releaseFragmentName(asset)), JSON.stringify({ version, tag, assets: [asset] }) + "\n");
}

export function bridgePackageTargets(platform, arch) {
  if (platform === "win32") return TARGETS.filter((target) => target.platform === "windows");
  const goArch = arch === "x64" ? "amd64" : arch;
  return TARGETS.filter((target) => target.platform === platform && target.arch === goArch);
}

async function downloadPinnedBridgeAsset(filename, maxBytes, fetchImpl) {
  let url = new URL(`${UPSTREAM_RELEASES}${PINNED_IAGENT_BRIDGE.tag}/${filename}`);
  const signal = AbortSignal.timeout(120_000);
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(url, { redirect: "manual", cache: "no-store", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects === 5) throw new Error(`Invalid iAgent bridge download redirect for ${filename}`);
      url = new URL(location, url);
      if (!isAllowedBridgeRedirect(url)) throw new Error("iAgent bridge download redirect left the CNB asset origin");
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`iAgent bridge release asset ${filename} unavailable (HTTP ${response.status})`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error(`iAgent bridge download exceeds the size limit for ${filename}`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
}

export async function fetchPinnedIagentBridge({
  outputDir, platform = process.platform, arch = process.arch, fetchImpl = globalThis.fetch,
}) {
  const targets = bridgePackageTargets(platform, arch);
  if (!targets.length) throw new Error("Unsupported iAgent bridge package target");
  const output = resolve(outputDir);
  const pin = PINNED_IAGENT_BRIDGE;
  const manifestBytes = await downloadPinnedBridgeAsset(RELEASE_MANIFEST, MAX_MANIFEST_BYTES, fetchImpl);
  if (createHash("sha256").update(manifestBytes).digest("hex") !== pin.manifestSha256) {
    throw new Error("Pinned iAgent bridge manifest SHA-256 mismatch");
  }
  const release = JSON.parse(manifestBytes.toString("utf8"));
  const manifests = targets.map((target) => {
    const manifest = parseBridgeRelease(release, pin.tag, target);
    const expected = pin.assets[bridgeTargetName(target)];
    if (manifest.size !== expected.size || manifest.sha256 !== expected.sha256) {
      throw new Error(`Pinned iAgent bridge size or SHA-256 mismatch for ${manifest.filename}`);
    }
    return manifest;
  });

  await mkdir(output, { recursive: true });
  const temporary = await mkdtemp(join(output, ".fetch-"));
  try {
    for (const manifest of manifests) {
      const { filename, platform, size } = manifest;
      const binary = await downloadPinnedBridgeAsset(filename, size, fetchImpl);
      const path = join(temporary, filename);
      await writeFile(path, binary, { mode: platform === "windows" ? 0o644 : 0o755 });
      await verifyBridgeBinary(path, manifest);
    }
    // Publish the original manifest only after all requested executables verify.
    await writeFile(join(temporary, RELEASE_MANIFEST), manifestBytes);
    for (const { filename } of manifests) await rename(join(temporary, filename), join(output, filename));
    await rename(join(temporary, RELEASE_MANIFEST), join(output, RELEASE_MANIFEST));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return manifests;
}

export async function prepareIagentBridge({
  source = process.env.PI_DESKTOP_IAGENT_BRIDGE_ARTIFACTS, tag, sourceTag = tag, platform = process.platform,
  arch = process.arch, staging = STAGED, companion = RELEASE,
}) {
  const targets = bridgePackageTargets(platform, arch);
  if (source && !targets.length) throw new Error("Unsupported iAgent bridge package target");
  if (source && [staging, companion].some((directory) => {
    const rel = relative(resolve(directory), resolve(source));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  })) throw new Error("iAgent bridge inputs must be outside the generated output directories");
  const release = source ? await readBridgeJson(join(source, RELEASE_MANIFEST)) : undefined;
  const planned = [];
  if (source) {
    for (const target of targets) {
      const manifest = parseBridgeRelease(release, sourceTag, target);
      const path = join(source, manifest.filename);
      await verifyBridgeBinary(path, manifest);
      planned.push({ manifest, path });
    }
  }

  // Both destinations are dedicated output directories. Clear stale inputs so
  // a local build cannot accidentally package a helper from a different tag.
  await Promise.all([rm(staging, { recursive: true, force: true }), rm(companion, { recursive: true, force: true })]);
  await mkdir(staging, { recursive: true });
  for (const { manifest, path } of planned) {
    const directory = join(staging, bridgeTargetName(manifest));
    const staged = join(directory, manifest.filename);
    await mkdir(directory, { recursive: true });
    await copyFile(path, staged);
    if (manifest.platform !== "windows") await chmod(staged, 0o755);
    await verifyBridgeBinary(staged, manifest);
    await writeFile(join(directory, RELEASE_MANIFEST), JSON.stringify(manifest) + "\n");
    await mkdir(companion, { recursive: true });
    await copyFile(staged, join(companion, manifest.filename));
    await writeBridgeReleaseFragment(companion, tag, manifest);
  }
  return planned.map(({ manifest }) => manifest);
}

/** Release runners contribute unique fragments. Publish only the merged fixture-format manifest. */
export async function assembleIagentBridgeRelease(directory, tag) {
  const entries = await readdir(directory);
  const fragments = entries.filter((name) => /^iagent-bridge-manifest\..+\.json$/.test(name));
  const binaries = entries.filter((name) => /^iagent-bridge-(?:linux|darwin|windows)-/.test(name));
  if (!fragments.length && !binaries.length) return undefined;
  const files = new Set(binaries);
  const assets = [];
  let version;
  for (const name of fragments.sort()) {
    const target = TARGETS.find((entry) => releaseFragmentName(entry) === name);
    if (!target) throw new Error(`Unknown iAgent bridge release fragment ${name}`);
    const fragment = await readBridgeJson(join(directory, name));
    const manifest = parseBridgeRelease(fragment, tag, target);
    if (fragment.assets.length !== 1 || !files.delete(manifest.filename) || (version && manifest.version !== version)) {
      throw new Error("iAgent bridge release fragments disagree with the release assets");
    }
    await verifyBridgeBinary(join(directory, manifest.filename), manifest);
    version = manifest.version;
    const { version: _version, ...asset } = manifest;
    assets.push(asset);
  }
  if (files.size) throw new Error("iAgent bridge release binary is missing its manifest fragment");
  const manifest = { version, tag, assets };
  const destination = join(directory, RELEASE_MANIFEST);
  await writeFile(`${destination}.tmp`, JSON.stringify(manifest) + "\n");
  await rename(`${destination}.tmp`, destination);
  await Promise.all(fragments.map((name) => rm(join(directory, name))));
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "--fetch-pinned") {
    const { values } = parseArgs({
      options: { "fetch-pinned": { type: "string" }, platform: { type: "string" }, arch: { type: "string" } },
    });
    const artifacts = await fetchPinnedIagentBridge({
      outputDir: values["fetch-pinned"], platform: values.platform || undefined, arch: values.arch || undefined,
    });
    console.log(`Verified ${PINNED_IAGENT_BRIDGE.tag} ${RELEASE_MANIFEST} (SHA-256 ${PINNED_IAGENT_BRIDGE.manifestSha256})`);
    for (const { filename, size, sha256, platform, arch } of artifacts) {
      console.log(`Verified ${filename} (${size} bytes, SHA-256 ${sha256}, ${platform}/${arch})`);
    }
  } else if (process.argv[2] === "--assemble-release") {
    await assembleIagentBridgeRelease(resolve(process.argv[3]), process.argv[4]);
  } else {
    const pkg = JSON.parse(await readFile(join(repo, "apps/desktop/package.json"), "utf8"));
    const artifacts = await prepareIagentBridge({
      tag: `v${pkg.version}`, sourceTag: process.env.PI_DESKTOP_IAGENT_BRIDGE_SOURCE_TAG || undefined,
    });
    console.log(artifacts.length ? `Staged ${artifacts.length} iAgent bridge artifact(s)` : "No prebuilt iAgent bridge was supplied");
  }
}
