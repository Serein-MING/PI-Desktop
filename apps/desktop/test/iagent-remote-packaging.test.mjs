import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  BRIDGE_RELEASES, RELEASE_MANIFEST, bridgeFilename, inspectBridgeBinary,
  isAllowedBridgeRedirect, locateBridgeBinary,
} from "../electron/main/iagent/remote/binary.ts";
import { resolveNativeBridgeTarget } from "../electron/main/iagent/remote/native-architecture.ts";
import { bridgeMacSigningIdentity, packIagentBridge } from "../build/iagent-bridge-after-pack.mjs";
import { verifyPackagedIagentBridge } from "../build/iagent-bridge-after-sign.mjs";
import {
  assembleIagentBridgeRelease, bridgePackageTargets, fetchPinnedIagentBridge,
  PINNED_IAGENT_BRIDGE, prepareIagentBridge, releaseFragmentName,
} from "../../../scripts/prepare-iagent-bridge.mjs";

const version = "1.2.3";
const desktopVersion = "0.25.0";
const tag = `v${desktopVersion}`;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const upstreamUrl = "https://cnb.cool/ai.iagent.dev/iagent-install/-/releases/download/v0.2.5/";

function executable(platform, arch) {
  const bytes = Buffer.alloc(128);
  if (platform === "darwin") {
    bytes.writeUInt32LE(0xfeedfacf);
    bytes.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
    bytes.writeUInt32LE(2, 12);
  } else if (platform === "windows") {
    bytes.writeUInt16LE(0x5a4d);
    bytes.writeUInt32LE(64, 0x3c);
    bytes.writeUInt32LE(0x00004550, 64);
    bytes.writeUInt16LE({ arm64: 0xaa64, amd64: 0x8664, "386": 0x014c }[arch], 68);
    bytes.writeUInt16LE(0x0002, 86);
    bytes.writeUInt16LE(arch === "386" ? 0x10b : 0x20b, 88);
  } else {
    bytes.writeUInt32BE(0x7f454c46);
    bytes[4] = 2;
    bytes[5] = 1;
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
  }
  return bytes;
}

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-iagent-packaging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function releaseFor(target, bytes = executable(target.platform, target.arch)) {
  return { version, tag, assets: [{ ...target, filename: bridgeFilename(target), size: bytes.length, sha256: hash(bytes) }] };
}

function pinnedManifestBytes() {
  const assets = Object.entries(PINNED_IAGENT_BRIDGE.assets).map(([name, pin]) => {
    const [platform, arch] = name.split("-");
    return { platform, arch, filename: bridgeFilename({ platform, arch }), ...pin };
  });
  return Buffer.from(JSON.stringify({ version: "0.2.5", tag: "v0.2.5", assets }, null, 2) + "\n");
}

test("pinned bridge selection matches each macOS and Windows package lane", () => {
  assert.deepEqual(bridgePackageTargets("darwin", "arm64"), [{ platform: "darwin", arch: "arm64" }]);
  assert.deepEqual(bridgePackageTargets("darwin", "x64"), [{ platform: "darwin", arch: "amd64" }]);
  assert.deepEqual(bridgePackageTargets("win32", "x64"), [
    { platform: "windows", arch: "amd64" }, { platform: "windows", arch: "arm64" }, { platform: "windows", arch: "386" },
  ]);
});

test("pinned fetch rejects any change to the upstream manifest bytes before downloading binaries", async (t) => {
  const outputDir = await temp(t);
  const requests = [];
  const modified = Buffer.concat([pinnedManifestBytes(), Buffer.from(" ")]);
  await assert.rejects(fetchPinnedIagentBridge({
    outputDir, platform: "darwin", arch: "arm64",
    async fetchImpl(url) {
      requests.push(url.href);
      return new Response(modified);
    },
  }), /Pinned iAgent bridge manifest SHA-256 mismatch/);
  assert.deepEqual(requests, [upstreamUrl + RELEASE_MANIFEST]);
  assert.deepEqual(await readdir(outputDir), []);
});

test("pinned fetch follows CNB asset redirects and rejects a same-size executable with the wrong hash", async (t) => {
  const outputDir = await temp(t);
  const manifestBytes = pinnedManifestBytes();
  assert.equal(hash(manifestBytes), PINNED_IAGENT_BRIDGE.manifestSha256);
  const filename = "iagent-bridge-darwin-amd64";
  const assetUrl = "https://asset.cnb.cool/assets/t/release/";
  const bytes = Buffer.alloc(PINNED_IAGENT_BRIDGE.assets["darwin-amd64"].size);
  executable("darwin", "amd64").copy(bytes);
  const requests = [];
  await assert.rejects(fetchPinnedIagentBridge({
    outputDir, platform: "darwin", arch: "x64",
    async fetchImpl(url, options) {
      assert.equal(options.redirect, "manual");
      requests.push(url.href);
      if (url.href === assetUrl + RELEASE_MANIFEST) return new Response(manifestBytes);
      if (url.href === assetUrl + filename) return new Response(bytes);
      if (url.href === upstreamUrl + RELEASE_MANIFEST || url.href === upstreamUrl + filename) {
        return new Response(null, { status: 302, headers: { Location: assetUrl + basename(url.pathname) } });
      }
      assert.fail(`Unexpected request to ${url.href}`);
    },
  }), /iAgent bridge SHA-256 or size mismatch/);
  assert.deepEqual(requests, [upstreamUrl + RELEASE_MANIFEST, assetUrl + RELEASE_MANIFEST, upstreamUrl + filename, assetUrl + filename]);
  assert.deepEqual(await readdir(outputDir), []);
});

test("pinned fetch rejects external and credentialed redirects and follows at most five hops", async (t) => {
  const outputDir = await temp(t);
  const options = { outputDir, platform: "darwin", arch: "arm64" };
  const redirect = (location) => new Response(null, { status: 302, headers: { Location: location } });
  for (const location of ["https://other.test/assets/t/file", "https://user:pass@asset.cnb.cool/assets/t/file"]) {
    await assert.rejects(fetchPinnedIagentBridge({
      ...options, fetchImpl: async () => redirect(location),
    }), /download redirect left the CNB asset origin/);
  }
  let requests = 0;
  await assert.rejects(fetchPinnedIagentBridge({
    ...options, fetchImpl: async () => redirect(`https://asset.cnb.cool/assets/t/hop-${++requests}`),
  }), /Invalid iAgent bridge download redirect/);
  assert.equal(requests, 6);
});

test("Host architecture wins under Windows emulation and PE/Mach-O machines must match", async (t) => {
  const root = await temp(t);
  for (const [host, arch] of [["arm64", "arm64"], ["x64", "amd64"], ["ia32", "386"]]) {
    const target = await resolveNativeBridgeTarget(async (method) => {
      assert.equal(method, "host.nativeArchitecture");
      return { arch: host };
    }, "win32", "ia32");
    assert.deepEqual(target, { platform: "windows", arch });
    const path = join(root, bridgeFilename(target));
    await writeFile(path, executable("windows", arch));
    assert.equal((await inspectBridgeBinary(path, target)).size, 128);
    await assert.rejects(inspectBridgeBinary(path, { ...target, arch: arch === "arm64" ? "amd64" : "arm64" }), /native target/);
  }
  const machO = join(root, "mac");
  await writeFile(machO, executable("darwin", "arm64"));
  await assert.rejects(inspectBridgeBinary(machO, { platform: "darwin", arch: "amd64" }), /native target/);
});

test("development override requires explicit SHA-256; fixed-tag fallback verifies, caches, and restricts redirects", { timeout: 5_000 }, async (t) => {
  const userData = await temp(t);
  const target = { platform: "linux", arch: "amd64" };
  const data = executable(target.platform, target.arch);
  const asset = releaseFor(target, data);
  const explicit = join(userData, "bridge");
  await writeFile(explicit, data);
  const common = {
    target, userData, resourcesPath: join(userData, "missing"), development: true, desktopVersion,
    signal: new AbortController().signal,
  };
  await assert.rejects(locateBridgeBinary({
    ...common, env: { PI_DESKTOP_IAGENT_BRIDGE_PATH: explicit },
  }), /explicit SHA-256/);
  await assert.rejects(locateBridgeBinary({
    ...common, env: { PI_DESKTOP_IAGENT_BRIDGE_PATH: explicit, PI_DESKTOP_IAGENT_BRIDGE_SHA256: "0".repeat(64) },
  }), /SHA-256 mismatch/);
  assert.deepEqual(await locateBridgeBinary({
    ...common, env: { PI_DESKTOP_IAGENT_BRIDGE_PATH: explicit, PI_DESKTOP_IAGENT_BRIDGE_SHA256: hash(data) },
  }), { path: explicit });

  const fetches = [];
  const binaryName = bridgeFilename(target);
  const urlFor = (name) => `${BRIDGE_RELEASES}${tag}/${name}`;
  const assetUrl = `https://asset.cnb.cool/assets/t/release/${binaryName}`;
  const options = {
    ...common, development: false, env: {},
    async fetchImpl(input, init) {
      assert.equal(init.redirect, "manual");
      const url = String(input);
      fetches.push(url);
      if (url === urlFor(RELEASE_MANIFEST)) return Response.json(asset);
      if (url === urlFor(binaryName)) return new Response(null, { status: 302, headers: { Location: assetUrl } });
      assert.equal(url, assetUrl);
      return new Response(data);
    },
  };
  const located = await locateBridgeBinary(options);
  assert.equal(located.version, version);
  assert.deepEqual(await readFile(located.path), data);
  assert.deepEqual(fetches, [urlFor(RELEASE_MANIFEST), urlFor(binaryName), assetUrl]);
  assert.deepEqual(await locateBridgeBinary({ ...options, fetchImpl: async () => assert.fail("verified cache was ignored") }), located);
  if (process.platform !== "win32") assert.equal((await stat(located.path)).mode & 0o777, 0o700);
  assert.equal(isAllowedBridgeRedirect(new URL("https://asset.cnb.cool/assets/t/file?token=fixture")), true);
  assert.equal(isAllowedBridgeRedirect(new URL("https://asset.cnb.cool/assets/elsewhere")), false);
  await rm(located.path);
  await assert.rejects(locateBridgeBinary({
    ...options,
    fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/assets/t/a" } }),
  }), /left the CNB asset origin/);
});

test("bridge download follows and caches a release through the request-hop transport", async (t) => {
  const userData = await temp(t);
  const target = { platform: "linux", arch: "amd64" };
  const data = executable(target.platform, target.arch);
  const binaryName = bridgeFilename(target);
  const manifestUrl = `${BRIDGE_RELEASES}${tag}/${RELEASE_MANIFEST}`;
  const binaryUrl = `${BRIDGE_RELEASES}${tag}/${binaryName}`;
  const assetUrl = "https://asset.cnb.cool/assets/t/release/";
  const requests = [];
  const options = {
    target, userData, resourcesPath: join(userData, "missing"), development: false, desktopVersion,
    signal: new AbortController().signal, env: {},
    fetchImpl: async () => assert.fail("requestHop was ignored"),
    async requestHop(url, signal) {
      signal.throwIfAborted();
      requests.push(url.href);
      if (url.href === manifestUrl || url.href === binaryUrl) return { redirect: assetUrl + basename(url.pathname) };
      if (url.href === assetUrl + RELEASE_MANIFEST) {
        return { stream: Readable.from([JSON.stringify(releaseFor(target, data))]) };
      }
      assert.equal(url.href, assetUrl + binaryName);
      return { stream: Readable.from([data]) };
    },
  };
  const located = await locateBridgeBinary(options);
  assert.equal(located.version, version);
  assert.deepEqual(await readFile(located.path), data);
  assert.deepEqual(requests, [manifestUrl, assetUrl + RELEASE_MANIFEST, binaryUrl, assetUrl + binaryName]);
  assert.deepEqual(await locateBridgeBinary({
    ...options, requestHop: async () => assert.fail("verified cache was ignored"),
  }), located);
});

test("bridge request hops reject unsafe redirects and follow at most five redirects", async (t) => {
  const userData = await temp(t);
  const options = {
    target: { platform: "linux", arch: "amd64" }, userData, resourcesPath: join(userData, "missing"),
    development: false, desktopVersion, signal: new AbortController().signal, env: {},
  };
  for (const redirect of [
    "https://elsewhere.test/assets/t/file",
    "https://asset.cnb.cool/assets/t/path%2ffile",
    "https://asset.cnb.cool/assets/t/path%5Cfile",
  ]) {
    const requests = [];
    await assert.rejects(locateBridgeBinary({
      ...options,
      async requestHop(url) {
        requests.push(url.href);
        return { redirect };
      },
    }), /left the CNB asset origin/);
    assert.deepEqual(requests, [`${BRIDGE_RELEASES}${tag}/${RELEASE_MANIFEST}`]);
  }

  let requests = 0;
  await assert.rejects(locateBridgeBinary({
    ...options,
    requestHop: async () => ({ redirect: `https://asset.cnb.cool/assets/t/hop-${++requests}` }),
  }), /Invalid iAgent bridge download redirect/);
  assert.equal(requests, 6);
});

test("macOS helper is staged from the upstream tag and published with its post-sign hash under the desktop tag", { timeout: 5_000 }, async (t) => {
  const root = await temp(t);
  const source = join(root, "input");
  const staging = join(root, "target");
  const outDir = join(root, "release");
  const companion = join(outDir, "companion");
  const target = { platform: "darwin", arch: "arm64" };
  const binaryName = bridgeFilename(target);
  const appOutDir = join(outDir, "mac-arm64");
  const separateResources = join(appOutDir, "PI-Desktop.app", "Contents", "Resources", "iagent-bridge");
  const baseBinary = executable("darwin", "arm64");
  await mkdir(source);
  await writeFile(join(source, binaryName), baseBinary);
  const sourceTag = "v0.2.5";
  const release = { ...releaseFor(target, baseBinary), tag: sourceTag };
  await writeFile(join(source, RELEASE_MANIFEST), JSON.stringify(release));
  const inputs = { source, tag, platform: "darwin", arch: "arm64", staging, companion };
  await assert.rejects(prepareIagentBridge(inputs), /Invalid fixed-tag iAgent bridge release manifest/);
  await prepareIagentBridge({ ...inputs, sourceTag });
  const fragment = join(companion, releaseFragmentName(target));
  assert.deepEqual(JSON.parse(await readFile(fragment, "utf8")), { ...release, tag });

  const bundle = join(separateResources, "darwin-arm64");
  await mkdir(bundle, { recursive: true });
  const manifestPath = join(bundle, RELEASE_MANIFEST);
  const staged = join(staging, "darwin-arm64");
  for (const name of [binaryName, RELEASE_MANIFEST]) await writeFile(join(bundle, name), await readFile(join(staged, name)));
  const packagedPath = join(bundle, binaryName);
  const signedBinary = Buffer.concat([baseBinary, Buffer.from("test signature bytes")]);
  const signingCalls = [];
  const context = {
    appOutDir, outDir, arch: 3, electronPlatformName: "darwin", packager: { appInfo: { productFilename: "PI-Desktop", version: desktopVersion } },
  };
  const { writeFileSync } = await import("node:fs");
  await packIagentBridge(context, {
    env: { MACOS_SIGN_RELEASE: "false" },
    run(binary, args) {
      signingCalls.push([binary, args]);
      if (binary === "codesign" && args[0] === "--force") writeFileSync(packagedPath, signedBinary);
    },
  });
  assert.deepEqual(signingCalls[0], ["codesign", ["--force", "--sign", "-", "--timestamp=none", packagedPath]]);
  assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).sha256, hash(signedBinary));
  assert.deepEqual(await readFile(join(companion, binaryName)), signedBinary);
  assert.deepEqual(JSON.parse(await readFile(fragment, "utf8")), releaseFor(target, signedBinary));
  const manifest = await assembleIagentBridgeRelease(companion, tag);
  assert.deepEqual(manifest, releaseFor(target, signedBinary));
  assert.deepEqual(JSON.parse(await readFile(join(companion, RELEASE_MANIFEST))), manifest);

  await verifyPackagedIagentBridge(separateResources, {
    teamId: "ABCD123456",
    run(binary, args) {
      if (binary === "lipo") assert.deepEqual(args, [packagedPath, "-verify_arch", "arm64"]);
      if (args[0] === "--display") {
        return "Authority=Developer ID Application: Example (ABCD123456)\nTeamIdentifier=ABCD123456\nCodeDirectory v=20500 size=400 flags=0x10000(runtime)\n";
      }
    },
  });
  await verifyPackagedIagentBridge(separateResources, { run: () => "" });
  await writeFile(packagedPath, baseBinary);
  await assert.rejects(verifyPackagedIagentBridge(separateResources), /SHA-256 or size mismatch/);
  assert.equal(basename(packagedPath), binaryName);

  const fakeHash = "0".repeat(40);
  const signing = await bridgeMacSigningIdentity({
    packager: { codeSigningInfo: { value: Promise.resolve({ keychainFile: "builder.keychain" }) } },
  }, { MACOS_SIGN_RELEASE: "true", APPLE_TEAM_ID: "ABCD123456" }, (cmd, argv) => {
    assert.equal(cmd, "security");
    assert.equal(argv.at(-1), "builder.keychain");
    return `  1) ${fakeHash} "Developer ID Application: Example (ABCD123456)"\n`;
  });
  assert.deepEqual(signing, { identity: fakeHash, keychainFile: "builder.keychain" });
});
