import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BridgeTarget } from "./native-architecture.ts";

export const BRIDGE_RELEASES = "https://cnb.cool/ai.iagent.dev/PI-Desktop/-/releases/download/";
export const RELEASE_MANIFEST = "iagent-bridge-manifest.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_BINARY_BYTES = 128 * 1024 * 1024;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export type BridgeAsset = BridgeTarget & { filename: string; size: number; sha256: string };
export type BridgeManifest = BridgeAsset & { version: string };
export type BridgeReleaseManifest = { version: string; tag: string; assets: BridgeAsset[] };
export type BridgeDownloadHop = (url: URL, signal: AbortSignal) => Promise<{ redirect: string } | { stream: Readable }>;

export const bridgeTargetName = (target: BridgeTarget) => `${target.platform}-${target.arch}`;
export const bridgeFilename = (target: BridgeTarget) =>
  `iagent-bridge-${bridgeTargetName(target)}${target.platform === "windows" ? ".exe" : ""}`;

export function parseBridgeManifest(value: unknown, target: BridgeTarget): BridgeManifest {
  const manifest = value as Partial<BridgeManifest> | null;
  if (!manifest || manifest.platform !== target.platform || manifest.arch !== target.arch ||
      manifest.filename !== bridgeFilename(target) || typeof manifest.version !== "string" ||
      !VERSION.test(manifest.version) || !Number.isSafeInteger(manifest.size) ||
      manifest.size! < 64 || manifest.size! > MAX_BINARY_BYTES || typeof manifest.sha256 !== "string" ||
      !SHA256.test(manifest.sha256)) throw new Error("Invalid iAgent bridge manifest");
  const { version, platform, arch, filename, size, sha256 } = manifest as BridgeManifest;
  return { version, platform, arch, filename, size, sha256 };
}

export function parseBridgeRelease(value: unknown, tag: string, target: BridgeTarget): BridgeManifest {
  const release = value as Partial<BridgeReleaseManifest> | null;
  if (!release || release.tag !== tag || !Array.isArray(release.assets)) {
    throw new Error("Invalid fixed-tag iAgent bridge release manifest");
  }
  const assets = release.assets.filter((asset) => asset?.platform === target.platform && asset?.arch === target.arch);
  if (assets.length !== 1) throw new Error("No unique iAgent bridge for this release and architecture");
  return parseBridgeManifest({ ...assets[0], version: release.version }, target);
}

export async function readBridgeJson(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw new Error("Invalid iAgent bridge manifest file");
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function inspectBridgeBinary(path: string, target: BridgeTarget) {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.size < 64 || entry.size > MAX_BINARY_BYTES) {
    throw new Error("Invalid iAgent bridge binary file");
  }
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    let matches = false;
    if (bytesRead === header.length && target.platform === "darwin") {
      // The release has one native executable per architecture.
      const magic = header.readUInt32LE();
      const cpu = target.arch === "arm64" ? 0x0100000c : 0x01000007;
      matches = magic === 0xfeedfacf && header.readUInt32LE(4) === cpu && header.readUInt32LE(12) === 2;
    } else if (bytesRead === header.length && target.platform === "windows" && header.readUInt16LE() === 0x5a4d) {
      const offset = header.readUInt32LE(0x3c);
      const pe = Buffer.alloc(26);
      if (offset >= 64 && offset + pe.length <= entry.size && (await file.read(pe, 0, pe.length, offset)).bytesRead === pe.length) {
        const cpu = { arm64: 0xaa64, amd64: 0x8664, "386": 0x014c }[target.arch];
        matches = pe.readUInt32LE() === 0x00004550 && pe.readUInt16LE(4) === cpu &&
          (pe.readUInt16LE(22) & 0x2002) === 0x0002 && pe.readUInt16LE(24) === (target.arch === "386" ? 0x10b : 0x20b);
      }
    } else if (bytesRead === header.length && target.platform === "linux") {
      const cpu = target.arch === "arm64" ? 183 : 62;
      matches = header.readUInt32BE() === 0x7f454c46 && header[4] === 2 &&
        header[5] === 1 && [2, 3].includes(header.readUInt16LE(16)) && header.readUInt16LE(18) === cpu;
    }
    if (!matches || (target.platform !== "windows" && target.arch === "386")) {
      throw new Error("iAgent bridge executable does not match the native target");
    }
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
      size += chunk.length;
      if (size > entry.size) throw new Error("iAgent bridge executable changed while being verified");
      hash.update(chunk);
    }
    if (size !== entry.size) throw new Error("iAgent bridge executable changed while being verified");
    return { size, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

export async function verifyBridgeBinary(path: string, manifest: BridgeManifest): Promise<void> {
  const actual = await inspectBridgeBinary(path, manifest);
  if (actual.size !== manifest.size || actual.sha256 !== manifest.sha256) {
    throw new Error("iAgent bridge SHA-256 or size mismatch");
  }
}

export function isAllowedBridgeRedirect(url: URL): boolean {
  return url.protocol === "https:" && url.origin === "https://asset.cnb.cool" &&
    !url.username && !url.password && !url.hash && /^\/assets\/t\/[^/]/.test(url.pathname) &&
    !/%2f|%5c/i.test(url.pathname);
}

function fetchBridgeHop(fetchImpl: typeof fetch): BridgeDownloadHop {
  return async (url, signal) => {
    const response = await fetchImpl(url, { redirect: "manual", cache: "no-store", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("Invalid iAgent bridge download redirect");
      return { redirect: location };
    }
    if (response.status === 200 && response.body) {
      return { stream: Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>) };
    }
    await response.body?.cancel();
    throw new Error(`iAgent bridge release asset unavailable (HTTP ${response.status})`);
  };
}

async function fixedReleaseFetch(requestHop: BridgeDownloadHop, tag: string, filename: string, signal: AbortSignal): Promise<Readable> {
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(tag) ||
      (filename !== RELEASE_MANIFEST && !/^iagent-bridge-[a-z]+-[a-z0-9]+(?:\.exe)?$/.test(filename))) {
    throw new Error("Invalid fixed-tag iAgent bridge URL");
  }
  let url = new URL(`${BRIDGE_RELEASES}${tag}/${filename}`);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const hop = await requestHop(url, signal);
    if ("redirect" in hop) {
      if (!hop.redirect || redirects === 5) throw new Error("Invalid iAgent bridge download redirect");
      url = new URL(hop.redirect, url);
      if (!isAllowedBridgeRedirect(url)) throw new Error("iAgent bridge download redirect left the CNB asset origin");
    } else {
      return hop.stream;
    }
  }
  throw new Error("Too many iAgent bridge download redirects");
}

async function privateDirectory(path: string) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid iAgent bridge cache directory");
  if (process.platform !== "win32") await chmod(path, 0o700);
}

export async function locateBridgeBinary(options: {
  target: BridgeTarget;
  resourcesPath: string;
  userData: string;
  desktopVersion: string;
  development: boolean;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  requestHop?: BridgeDownloadHop;
}): Promise<{ path: string; version?: string }> {
  const { target, resourcesPath, userData, desktopVersion, development, signal } = options;
  const env = options.env ?? process.env;
  const override = env.PI_DESKTOP_IAGENT_BRIDGE_PATH;
  if (development && override) {
    const sha256 = env.PI_DESKTOP_IAGENT_BRIDGE_SHA256;
    if (!isAbsolute(override) || !sha256 || !SHA256.test(sha256)) {
      throw new Error("The development bridge requires an absolute path and explicit SHA-256");
    }
    const actual = await inspectBridgeBinary(override, target);
    if (actual.sha256 !== sha256) throw new Error("Development iAgent bridge SHA-256 mismatch");
    signal.throwIfAborted();
    return { path: override };
  }
  const directory = join(resourcesPath, "iagent-bridge", bridgeTargetName(target));
  const packaged = await lstat(directory).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (packaged) {
    if (!packaged.isDirectory()) throw new Error("Invalid packaged iAgent bridge directory");
    const manifest = parseBridgeManifest(await readBridgeJson(join(directory, RELEASE_MANIFEST)), target);
    const path = join(directory, manifest.filename);
    await verifyBridgeBinary(path, manifest);
    signal.throwIfAborted();
    return { path, version: manifest.version };
  }

  const tag = `v${desktopVersion}`;
  const requestHop = options.requestHop ?? fetchBridgeHop(options.fetchImpl ?? globalThis.fetch);
  const root = join(userData, "remote-iagent");
  const cache = join(root, "cache");
  await mkdir(userData, { recursive: true, mode: 0o700 });
  await privateDirectory(root);
  await privateDirectory(cache);
  const releaseDirectory = join(cache, tag);
  // Validate before using the release tag in a filesystem path.
  if (basename(tag) !== tag || !VERSION.test(tag)) throw new Error("Invalid Desktop release version");
  await privateDirectory(releaseDirectory);
  const targetDirectory = join(releaseDirectory, bridgeTargetName(target));
  await privateDirectory(targetDirectory);
  const path = join(targetDirectory, bridgeFilename(target));
  const manifestPath = join(targetDirectory, RELEASE_MANIFEST);
  try {
    const manifest = parseBridgeRelease(await readBridgeJson(manifestPath), tag, target);
    await verifyBridgeBinary(path, manifest);
    signal.throwIfAborted();
    return { path, version: manifest.version };
  } catch {
    signal.throwIfAborted();
  }

  const download = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const manifestStream = await fixedReleaseFetch(requestHop, tag, RELEASE_MANIFEST, download);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const raw of manifestStream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    length += chunk.length;
    if (length > MAX_MANIFEST_BYTES) throw new Error("iAgent bridge release manifest exceeds its size limit");
    chunks.push(chunk);
  }
  const rawManifest: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const manifest = parseBridgeRelease(rawManifest, tag, target);
  const temporary = join(targetDirectory, `${randomUUID()}.tmp`);
  const temporaryManifest = `${temporary}.json`;
  try {
    const binaryStream = await fixedReleaseFetch(requestHop, tag, manifest.filename, download);
    let size = 0;
    const sizeGuardTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > manifest.size) callback(new Error("iAgent bridge download exceeds its declared size"));
        else callback(null, chunk);
      },
    });
    await pipeline(
      binaryStream,
      sizeGuardTransform,
      createWriteStream(temporary, { flags: "wx", mode: 0o700 }),
      { signal: download },
    );
    await verifyBridgeBinary(temporary, manifest);
    const file = await open(temporaryManifest, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(rawManifest)); } finally { await file.close(); }
    download.throwIfAborted();
    await rename(temporary, path);
    await rename(temporaryManifest, manifestPath);
    return { path, version: manifest.version };
  } finally {
    await Promise.all([rm(temporary, { force: true }), rm(temporaryManifest, { force: true })]);
  }
}
