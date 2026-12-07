import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as electron from "electron";
import type { ClientRequestConstructorOptions, IncomingMessage, Session } from "electron";
import electronUpdater from "electron-updater";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import type { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider";
import type { ResolvedUpdateFileInfo } from "electron-updater/out/types";

const { Provider } = electronUpdater;
export const CNB_RELEASES_PAGE = "https://raymondkm.top/releases"; // TODO(rebrand): point at your fork releases page
const DOWNLOAD_BASE = CNB_RELEASES_PAGE + "/download/";
const ASSET_ORIGIN = "https://asset.cnb.cool";
const RELEASE_PAGE_MAX_BYTES = 4 * 1024 * 1024;
const RELEASE_PAGE_TIMEOUT_MS = 15_000;
const MAX_INSTALLER_REDIRECTS = 5;
const STABLE_TAG = /^refs\/tags\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const DOWNLOAD_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;
const RFC3339 = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

type InstallerTarget = "win32" | "arm64" | "x64";
type DownloadInstaller = ElectronHttpExecutor["download"];
type RequestInstaller = (options: ClientRequestConstructorOptions) => Electron.ClientRequest;

class ReleaseSourceError extends Error {
  readonly code = "ERR_UPDATER_CNB_SOURCE";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parts = RFC3339.exec(value);
  if (!parts) return undefined;
  const [, year, month, day] = parts;
  const endOfMonth = new Date(0);
  endOfMonth.setUTCFullYear(Number(year), Number(month), 0);
  const time = Date.parse(value);
  return Number(day) <= endOfMonth.getUTCDate() && Number.isFinite(time) ? time : undefined;
}

async function fetchReleasePage(session: Session): Promise<string> {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(RELEASE_PAGE_TIMEOUT_MS)]);
  try {
    const response = await session.fetch(CNB_RELEASES_PAGE, {
      method: "GET",
      headers: { Accept: "text/html" },
      credentials: "omit",
      redirect: "error",
      bypassCustomProtocolHandlers: true,
      signal,
    });
    if (response.status !== 200 || !response.body) {
      throw new ReleaseSourceError(`CNB releases page returned HTTP ${response.status}`);
    }
    if (Number(response.headers.get("content-length")) > RELEASE_PAGE_MAX_BYTES) {
      throw new ReleaseSourceError("CNB releases page exceeds 4 MiB");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let html = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return html + decoder.decode();
        bytes += value.byteLength;
        if (bytes > RELEASE_PAGE_MAX_BYTES) {
          throw new ReleaseSourceError("CNB releases page exceeds 4 MiB");
        }
        html += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    abort.abort();
    if (error instanceof ReleaseSourceError) throw error;
    throw new ReleaseSourceError("Could not read the CNB releases page");
  }
}

function releaseList(html: string): unknown[] {
  // Scan complete tags and skip comments and raw-text elements. A tag-like
  // string inside an attribute or another script cannot be the Next.js data.
  const markup = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^<>"'])*)>/gi;
  let data: string | undefined;
  for (let tag = markup.exec(html); tag; tag = markup.exec(html)) {
    const name = tag[1]?.toLowerCase();
    if (!name || !/^(script|style|textarea|title|xmp|iframe|noembed|noframes)$/.test(name)) continue;
    const closing = new RegExp(`</${name}\\s*>`, "gi");
    closing.lastIndex = markup.lastIndex;
    const end = closing.exec(html);
    if (name === "script") {
      const ids: string[] = [];
      const types: string[] = [];
      const attributes = /([^\s"'=<>/`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      for (const [, attr, doubleQuoted, singleQuoted, bare] of tag[2].matchAll(attributes)) {
        const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
        if (attr.toLowerCase() === "id") ids.push(value);
        if (attr.toLowerCase() === "type") types.push(value.toLowerCase());
      }
      if (ids.includes("__NEXT_DATA__")) {
        if (data !== undefined || ids.length !== 1 || types.length !== 1 ||
            types[0] !== "application/json" || !end) {
          throw new ReleaseSourceError("CNB releases page has invalid or duplicate __NEXT_DATA__");
        }
        data = html.slice(markup.lastIndex, end.index);
      }
    }
    if (!end) break;
    markup.lastIndex = closing.lastIndex;
  }

  if (data === undefined) throw new ReleaseSourceError("CNB releases page is missing __NEXT_DATA__");
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new ReleaseSourceError("CNB releases page has malformed __NEXT_DATA__ JSON");
  }
  for (const key of ["props", "pageProps", "initialState", "slug", "repo", "index", "releasesInfo", "releases"]) {
    payload = object(payload)?.[key];
  }
  if (!Array.isArray(payload)) throw new ReleaseSourceError("CNB releases page is missing the release list");
  return payload;
}

function canonicalSha512(value: unknown): value is string {
  if (typeof value !== "string" || !SHA512_BASE64.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 64 && decoded.toString("base64") === value;
}

function installerChecksum(body: unknown, filename: string): string {
  const checksums = typeof body === "string"
    ? [...body.matchAll(/<!--\s*pi-desktop-installers\s*:\s*([\s\S]*?)-->/g)]
    : [];
  if (checksums.length === 1) {
    try {
      const metadata = checksums[0][1];
      const hashes = object(JSON.parse(metadata));
      // A JSON object can contain duplicate names even though JSON.parse
      // retains only the last value. Count its members before trusting it.
      const members = [...metadata.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gs)]
        .filter((match) => match[1] !== undefined);
      if (hashes && members.length === Object.keys(hashes).length &&
          canonicalSha512(hashes[filename])) {
        return hashes[filename];
      }
    } catch {
      // Expose a source error without echoing untrusted release notes.
    }
  }
  throw new ReleaseSourceError("The latest CNB release is missing a valid, unique installer checksum");
}

function installerName(version: string, target: InstallerTarget | "universal"): string {
  return target === "win32" ? `Raymond-Setup-${version}.exe` : `Raymond-${version}-${target}.dmg`;
}

function installerUpdate(
  releases: unknown[],
  target: InstallerTarget,
  currentVersion: AppUpdater["currentVersion"],
): UpdateInfo {
  const latest = releases.map(object).filter((release) =>
    release?.is_latest === true && release.is_draft === false && release.is_prerelease === false,
  );
  const release = latest[0];
  const tag = release?.tag_ref;
  const version = typeof tag === "string" ? STABLE_TAG.exec(tag)?.[1] : undefined;
  const releaseDate = release?.published_at;
  if (latest.length !== 1 || !release || !version ||
      typeof releaseDate !== "string" || timestamp(releaseDate) === undefined) {
    throw new ReleaseSourceError("CNB did not return a unique, valid latest stable desktop release");
  }

  let comparison: number;
  try {
    comparison = currentVersion.compare(version);
  } catch {
    throw new ReleaseSourceError("CNB returned an invalid stable desktop version");
  }
  if (comparison >= 0) return { version, releaseDate, files: [], path: "", sha512: "" };

  const assets = (Array.isArray(release.assets) ? release.assets : []).map(object);
  const preferred = installerName(version, target);
  let filename = preferred;
  let matches = assets.filter((asset) => asset?.name === preferred);
  if (matches.length === 0 && target !== "win32") {
    filename = installerName(version, "universal");
    matches = assets.filter((asset) => asset?.name === filename);
  }
  const asset = matches[0];
  const size = asset?.size_in_byte;
  const expiry = asset?.expired_at;
  if (matches.length !== 1 || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
      typeof asset?.path !== "string" || !asset.path.trim() ||
      (expiry !== "" && expiry !== null && (timestamp(expiry) ?? -Infinity) <= Date.now())) {
    throw new ReleaseSourceError("The latest CNB release is missing a unique, valid installer for this platform");
  }

  const sha512 = installerChecksum(release.body, filename);
  return { version, releaseDate, files: [{ url: filename, size, sha512 }], path: filename, sha512 };
}

function isInstallerName(version: string, filename: string): boolean {
  return (["win32", "arm64", "x64", "universal"] as const)
    .some((target) => filename === installerName(version, target));
}

function isFixedInstallerUrl(url: URL): boolean {
  if (!url.href.startsWith(DOWNLOAD_BASE) || url.search || url.hash) return false;
  const [tag, filename, ...rest] = url.href.slice(DOWNLOAD_BASE.length).split("/");
  return rest.length === 0 && tag.startsWith("v") && DOWNLOAD_VERSION.test(tag.slice(1)) &&
    isInstallerName(tag.slice(1), filename);
}

function isAssetRedirect(url: URL): boolean {
  return url.protocol === "https:" && url.origin === ASSET_ORIGIN &&
    !url.username && !url.password && !url.hash &&
    url.pathname.startsWith("/assets/t/") && url.pathname.length > "/assets/t/".length &&
    !/%2f|%5c/i.test(url.pathname);
}

export function redactCnbAssetUrls(message: string): string {
  return message.replace(
    /https?:\/\/(?:[^/\s"'<>]*@)?asset\.cnb\.cool(?=[:/?#\s"'<>]|$)[^\s"'<>]*/gi,
    "[CNB asset URL]",
  );
}

function requestInstaller(
  request: RequestInstaller,
  session: Session,
  url: URL,
  signal: AbortSignal,
): Promise<{ redirect: string } | { response: IncomingMessage & Readable }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // Each hop starts with fresh headers and explicitly omits session
    // credentials. The redirect event alone never sends the next request.
    const req = request({
      session,
      url: url.href,
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      bypassCustomProtocolHandlers: true,
      headers: { "Cache-Control": "no-cache" },
    });
    const abort = () => {
      reject(signal.reason);
      req.abort();
    };
    const forgetAbort = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    // The ClientRequest is a Writable. Its close event can occur after
    // sending the request, before the response has even arrived.
    req.once("error", (error) => {
      forgetAbort();
      reject(error);
    });
    req.once("redirect", (_status, _method, redirect) => {
      forgetAbort();
      resolve({ redirect });
      req.abort();
    });
    req.once("response", (response) => {
      if (response.statusCode !== 200 || !(response instanceof Readable)) {
        forgetAbort();
        reject(new Error(`Unexpected CNB installer response (HTTP ${response.statusCode})`));
        req.abort();
        return;
      }
      response.once("close", forgetAbort);
      response.once("aborted", () => response.destroy(new Error("Installer download was interrupted")));
      resolve({ response });
    });
    req.end();
  });
}

async function downloadInstaller(
  url: URL,
  destination: string,
  options: Parameters<DownloadInstaller>[2],
  session: Session,
  request: RequestInstaller,
  signal: AbortSignal,
): Promise<string> {
  if (!isFixedInstallerUrl(url) || !canonicalSha512(options.sha512)) {
    throw new Error("Invalid fixed-tag CNB installer download");
  }
  let result = await requestInstaller(request, session, url, signal);
  for (let hops = 0; "redirect" in result; hops += 1) {
    const target = URL.parse(result.redirect);
    if (hops >= MAX_INSTALLER_REDIRECTS || !target || !isAssetRedirect(target)) {
      throw new Error("CNB installer download refused an invalid or excessive redirect");
    }
    result = await requestInstaller(request, session, target, signal);
  }

  const digest = createHash("sha512");
  const total = Number(result.response.headers["content-length"]);
  const started = Date.now();
  let lastProgressAt = started;
  let lastProgressBytes = 0;
  let transferred = 0;
  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      digest.update(chunk);
      transferred += chunk.length;
      const now = Date.now();
      if (options.onProgress && Number.isSafeInteger(total) && total > 0 &&
          (now - lastProgressAt >= 1_000 || transferred === total)) {
        options.onProgress({
          total,
          delta: transferred - lastProgressBytes,
          transferred,
          percent: Math.min(100, 100 * transferred / total),
          bytesPerSecond: Math.round(1_000 * transferred / Math.max(1, now - started)),
        });
        lastProgressAt = now;
        lastProgressBytes = transferred;
      }
      callback(null, chunk);
    },
  });
  await pipeline(result.response, progress, createWriteStream(destination, { flags: "wx" }), { signal });
  if (digest.digest("base64") !== options.sha512) {
    throw new Error("CNB installer SHA-512 checksum mismatch");
  }
  return destination;
}

export function createCnbInstallerDownload(
  getSession: () => Session,
  request: RequestInstaller = (options) => electron.net.request(options),
): DownloadInstaller {
  return async (url, destination, options) => {
    const abort = new AbortController();
    let transfer: Promise<string> | undefined;
    try {
      return await options.cancellationToken.createPromise<string>((resolve, reject, onCancel) => {
        onCancel(() => abort.abort());
        transfer = downloadInstaller(url, destination, options, getSession(), request, abort.signal);
        void transfer.then(resolve, reject);
      });
    } catch (error) {
      abort.abort();
      // Cancellation rejects before the transfer closes its output stream.
      await transfer?.catch(() => undefined);
      await rm(destination, { force: true });
      if (error instanceof Error) {
        const message = redactCnbAssetUrls(error.message);
        if (message !== error.message) throw new Error(message);
      }
      throw error;
    }
  };
}

/** Discover the installer for this device without separate updater assets. */
export class ReleaseInstallerProvider extends Provider<UpdateInfo> {
  private readonly target: InstallerTarget;
  private readonly updater: AppUpdater;

  constructor(_options: unknown, updater: AppUpdater, options: ProviderRuntimeOptions) {
    super(options);
    if (options.platform !== "win32" && options.platform !== "darwin") {
      throw new Error("The desktop installer provider requires Windows or macOS");
    }
    const macArch = process.arch === "arm64" || electron.app.runningUnderARM64Translation ? "arm64" : "x64";
    this.target = options.platform === "win32" ? "win32" : macArch;
    this.updater = updater;
    if (this.target === "win32") {
      // Keep electron-updater's NSIS cache, signature check, and installer
      // handoff. Replace its transport on the same electron-updater partition.
      options.executor.download = createCnbInstallerDownload(() => updater.netSession);
    }
  }

  async getLatestVersion(): Promise<UpdateInfo> {
    const html = await fetchReleasePage(this.updater.netSession);
    return installerUpdate(releaseList(html), this.target, this.updater.currentVersion);
  }

  resolveFiles(update: UpdateInfo): ResolvedUpdateFileInfo[] {
    return update.files.map((info) => {
      if (!DOWNLOAD_VERSION.test(update.version) || !isInstallerName(update.version, info.url)) {
        throw new ReleaseSourceError("Invalid CNB installer name");
      }
      return { url: new URL(`${DOWNLOAD_BASE}v${update.version}/${info.url}`), info };
    });
  }
}
