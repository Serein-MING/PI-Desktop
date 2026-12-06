import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { writeDesktopReleaseNotes } from "../../../scripts/write-desktop-release-notes.mjs";

const require = createRequire(import.meta.url);
const { SemVer } = require("semver");
const { CancellationToken } = require("electron-updater");
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
register(new URL("./helpers/updater-module-stubs.mjs", import.meta.url));
const { createCnbInstallerDownload, ReleaseInstallerProvider } = await import("../electron/main/release-installer-provider.ts");
const { app } = await import("electron");

const page = "https://cnb.cool/ai.iagent.dev/PI-Desktop/-/releases";
const tag = "v0.24.7";
const names = {
  win32: "PI-Desktop-Setup-0.24.7.exe",
  arm64: "PI-Desktop-0.24.7-arm64.dmg",
  x64: "PI-Desktop-0.24.7-x64.dmg",
};
const universalDmg = "PI-Desktop-0.24.7-universal.dmg";
const sourceError = { code: "ERR_UPDATER_CNB_SOURCE" };

function checksum(text) {
  return createHash("sha512").update(text).digest("base64");
}

function releaseWith(installers, overrides = {}) {
  const checksums = Object.fromEntries(installers.map((name) => [name, checksum(name)]));
  return {
    tag_ref: `refs/tags/${tag}`,
    is_draft: false,
    is_prerelease: false,
    is_latest: true,
    published_at: "2026-11-24T09:00:00.100+08:00",
    assets: installers.map((name) => ({
      name,
      size_in_byte: Buffer.byteLength(name),
      path: "https://untrusted.example/installer",
      hash_algo: "sha256",
      hash_value: createHash("sha256").update(name).digest("hex"),
      expired_at: "",
    })),
    body: `<!-- pi-desktop-installers: ${JSON.stringify(checksums)} -->`,
    ...overrides,
  };
}

function releaseHtml(releases) {
  const payload = { props: { pageProps: { initialState: { slug: { repo: { index: { releasesInfo: { releases } } } } } } } };
  return `<script type='application/json' data-test="a > b" id="__NEXT_DATA__">${
    JSON.stringify(payload).replaceAll("<", "\\u003c")
  }</script>`;
}

function providerFor(platform, releases, {
  arch = process.arch, translated = false, installed = "0.24.6",
  respond = () => new Response(releaseHtml(releases)),
} = {}) {
  const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
  const originalTranslation = app.runningUnderARM64Translation;
  const executor = {};
  const netSession = {
    fetch: async (url, options) => {
      assert.equal(url, page);
      assert.equal(options.method, "GET");
      assert.deepEqual(options.headers, { Accept: "text/html" });
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      return respond(options.signal);
    },
  };
  try {
    Object.defineProperty(process, "arch", { ...originalArch, value: arch });
    app.runningUnderARM64Translation = translated;
    const provider = new ReleaseInstallerProvider({}, {
      currentVersion: new SemVer(installed),
      netSession,
    }, { platform, executor });
    assert.equal(typeof executor.download, platform === "win32" ? "function" : "undefined");
    return provider;
  } finally {
    Object.defineProperty(process, "arch", originalArch);
    app.runningUnderARM64Translation = originalTranslation;
  }
}

test("Windows, native macOS and Rosetta select a fixed-tag installer from the CNB release page", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "desktop-release-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dist = join(scratch, "dist");
  const notes = join(scratch, "notes.md");
  await mkdir(dist);
  for (const name of Object.values(names)) await writeFile(join(dist, name), name);
  await writeFile(join(dist, "iagent-bridge-darwin-arm64.tar.gz"), "optional bridge");
  await writeDesktopReleaseNotes(dist, notes, tag.slice(1));
  const body = await readFile(notes, "utf8");
  assert.match(body, /xattr -cr \/Applications\/PI-Desktop\.app/);
  assert.doesNotMatch(body, /iagent-bridge/);
  await writeDesktopReleaseNotes(dist, notes, tag.slice(1));
  assert.equal(await readFile(notes, "utf8"), body);
  await writeDesktopReleaseNotes(dist, notes, tag.slice(1), { macosSigned: true });
  assert.doesNotMatch(await readFile(notes, "utf8"), /xattr/);
  const release = releaseWith(Object.values(names), { body });
  const prerelease = releaseWith([], { tag_ref: "refs/tags/v0.25.0-beta.2", is_prerelease: true });
  const draft = releaseWith([], { tag_ref: "refs/tags/v0.25.0", is_draft: true });
  for (const [platform, arch, translated, name] of [
    ["win32", "x64", false, names.win32],
    ["darwin", "arm64", false, names.arm64],
    ["darwin", "x64", false, names.x64],
    ["darwin", "x64", true, names.arm64],
  ]) {
    const provider = providerFor(platform, [prerelease, draft, release], { arch, translated });
    const info = await provider.getLatestVersion();
    assert.equal(info.version, tag.slice(1));
    assert.equal(info.releaseDate, release.published_at);
    assert.equal(info.sha512, checksum(name));
    const [file] = provider.resolveFiles(info);
    assert.equal(file.url.href, `${page}/download/${tag}/${name}`);
    assert.deepEqual(file.info, { url: name, size: Buffer.byteLength(name), sha512: checksum(name) });
  }

  await writeFile(join(dist, "PI-Desktop-Setup-0.24.6.exe"), "stale installer");
  await assert.rejects(writeDesktopReleaseNotes(dist, notes, tag.slice(1)), /exactly/);
});

test("macOS selects a legacy Universal DMG only when its architecture installer is absent", async () => {
  for (const arch of ["arm64", "x64"]) {
    const older = providerFor("darwin", [releaseWith([universalDmg])], { arch });
    assert.equal((await older.getLatestVersion()).path, universalDmg);
  }
  const candidates = releaseWith([universalDmg, names.arm64]);
  const native = providerFor("darwin", [candidates], { arch: "arm64" });
  assert.equal((await native.getLatestVersion()).path, names.arm64);
  const duplicate = { ...candidates, assets: [...candidates.assets, candidates.assets[1]] };
  await assert.rejects(providerFor("darwin", [duplicate], { arch: "arm64" }).getLatestVersion(), sourceError);
});

test("SemVer prevents a beta downgrade and allows graduation to the same-core stable release", async () => {
  const installed = "v0.25.0-beta.2";
  const old = releaseWith([]);
  const older = await providerFor("win32", [old], { installed }).getLatestVersion();
  assert.equal(older.version, "0.24.7");
  assert.deepEqual(older.files, []);
  assert.deepEqual((await providerFor("win32", [old], { installed: tag }).getLatestVersion()).files, []);

  const next = releaseWith(["PI-Desktop-Setup-0.25.0.exe"], { tag_ref: "refs/tags/v0.25.0" });
  const update = await providerFor("win32", [next], { installed }).getLatestVersion();
  assert.equal(update.version, "0.25.0");
  assert.equal(update.files.length, 1);

  const mislabeledBeta = { ...next, tag_ref: "refs/tags/v0.25.0-beta.2" };
  await assert.rejects(providerFor("win32", [mislabeledBeta]).getLatestVersion(), sourceError);

  const betaVersion = "0.25.0-beta.2";
  const betaName = `PI-Desktop-Setup-${betaVersion}.exe`;
  const provider = providerFor("win32", []);
  const [file] = provider.resolveFiles({ version: betaVersion, files: [{ url: betaName }] });
  assert.equal(file.url.href, `${page}/download/v${betaVersion}/${betaName}`);
  assert.throws(() => provider.resolveFiles({ version: betaVersion, files: [{ url: "../evil.exe" }] }), sourceError);
});

test("CNB source rejects absent, duplicate or malformed data and invalid stable releases", async () => {
  const release = releaseWith([names.win32]);
  const html = releaseHtml([release]);
  const wrongType = html.replace("application/json", "text/javascript");
  const malformed = '<script id="__NEXT_DATA__" type="application/json">{not json}</script>';
  const invalidShape = '<script id="__NEXT_DATA__" type="application/json">{"props":{}}</script>';
  const invalidDates = ["2026-02-30T01:00:00Z", "2026-11-24", "2026-11-24T00:00:00", "2026-11-24T24:00:00Z"];
  for (const content of [
    "<html></html>", html + html, wrongType, malformed, invalidShape, html.replace("</script>", ""),
    releaseHtml([]), releaseHtml([release, release]),
    releaseHtml([{ ...release, tag_ref: "refs/tags/v0.24.7/../../evil" }]),
    ...invalidDates.map((published_at) => releaseHtml([{ ...release, published_at }])),
  ]) {
    await assert.rejects(providerFor("win32", [], { respond: () => new Response(content) }).getLatestVersion(), sourceError);
  }
  const decoy = '<script id="__NEXT_DATA__" type="application/json">bogus</script>';
  const withDecoys = `<!-- ${decoy} --><textarea>${decoy}</textarea>${html}`;
  assert.equal((await providerFor("win32", [], { respond: () => new Response(withDecoys) }).getLatestVersion()).version, "0.24.7");
  await assert.rejects(providerFor("win32", [], {
    respond: () => new Response("Unavailable", { status: 503 }),
  }).getLatestVersion(), { ...sourceError, message: /HTTP 503/ });
});

test("CNB release pages are aborted above 4 MiB even without Content-Length", async () => {
  const cap = 4 * 1024 * 1024;
  const html = Buffer.from(releaseHtml([releaseWith([names.win32])]));
  const exact = Buffer.concat([html, Buffer.alloc(cap - html.length, 32)]);
  const provider = providerFor("win32", [], { respond: () => new Response(exact) });
  assert.equal((await provider.getLatestVersion()).path, names.win32);

  for (const headers of [{}, { "Content-Length": String(cap + 1) }, { "Content-Length": String(html.length) }]) {
    let signal;
    const oversized = providerFor("win32", [], {
      respond(activeSignal) {
        signal = activeSignal;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(exact);
            controller.enqueue(Buffer.from("é"));
            controller.close();
          },
        });
        return new Response(stream, { headers });
      },
    });
    await assert.rejects(oversized.getLatestVersion(), { ...sourceError, message: /exceeds 4 MiB/ });
    assert.equal(signal.aborted, true);
  }
});

test("CNB assets require a unique live installer and a canonical, unambiguous SHA-512", async () => {
  const release = releaseWith([names.win32]);
  const asset = release.assets[0];
  for (const assets of [
    [], [asset, asset], [{ ...asset, path: "" }], [{ ...asset, size_in_byte: 0 }],
    [{ ...asset, size_in_byte: 1.5 }], [{ ...asset, size_in_byte: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...asset, expired_at: "2020-01-01T00:00:00Z" }], [{ ...asset, expired_at: "invalid" }],
  ]) {
    await assert.rejects(providerFor("win32", [{ ...release, assets }]).getLatestVersion(), {
      ...sourceError, message: /unique, valid installer/,
    });
  }

  const valid = checksum(names.win32);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const nonCanonical = valid.slice(0, -3) + alphabet[alphabet.indexOf(valid.at(-3)) + 1] + "==";
  assert.deepEqual(Buffer.from(nonCanonical, "base64"), Buffer.from(valid, "base64"));
  for (const body of [
    "", release.body + "\n" + release.body,
    '<!-- pi-desktop-installers: {oops} -->',
    `<!-- pi-desktop-installers: {"${names.win32}":"${valid}","${names.win32}":"${valid}"} -->`,
    ...[nonCanonical, Buffer.alloc(63).toString("base64"), Buffer.alloc(65).toString("base64")]
      .map((hash) => release.body.replace(valid, hash)),
  ]) {
    await assert.rejects(providerFor("win32", [{ ...release, body }]).getLatestVersion(), {
      ...sourceError, message: /unique installer checksum/,
    });
  }
});

function downloadTransport(results) {
  const requests = [];
  const request = (options) => {
    const index = requests.push(options) - 1;
    const client = new EventEmitter();
    client.abort = () => {
      client.emit("abort");
      client.emit("close");
    };
    client.end = () => {
      queueMicrotask(() => {
        const result = results[index];
        if (typeof result === "string") {
          client.emit("redirect", 302, "GET", result);
        } else {
          client.emit("response", result);
        }
      });
    };
    return client;
  };
  const session = { partition: "electron-updater" };
  return { requests, session, download: createCnbInstallerDownload(() => session, request) };
}

function fileResponse(contents, length, statusCode = 200) {
  return Object.assign(Readable.from(contents), {
    statusCode,
    headers: { "content-length": String(length) },
  });
}

const initialInstaller = new URL(`${page}/download/${tag}/${names.win32}`);
const cdn = "https://asset.cnb.cool/assets/t/installer?signature=secret-value";

test("installer redirects use the dedicated session and omit credentials on every hop", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "desktop-installer-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dest = join(scratch, names.win32);
  const bytes = "Windows installer";
  const progress = [];
  const { download, requests, session } = downloadTransport([
    cdn, cdn + "&hop=2", fileResponse([Buffer.from(bytes)], bytes.length),
  ]);
  assert.equal(await download(initialInstaller, dest, {
    sha512: checksum(bytes),
    cancellationToken: new CancellationToken(),
    headers: { Authorization: "Bearer secret", Cookie: "credential=secret" },
    onProgress: (event) => progress.push(event.percent),
  }), dest);
  assert.equal(await readFile(dest, "utf8"), bytes);
  assert.deepEqual(progress, [100]);
  assert.deepEqual(requests.map(({ url }) => url), [initialInstaller.href, cdn, cdn + "&hop=2"]);
  for (const request of requests) {
    assert.equal(request.session, session);
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "manual");
    assert.deepEqual(request.headers, { "Cache-Control": "no-cache" });
  }
});

test("installer transport blocks non-CNB entry URLs, invalid redirect targets and excessive redirects", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "desktop-installer-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dest = join(scratch, names.win32);
  const options = { sha512: checksum("fixture"), cancellationToken: new CancellationToken() };
  const invalidStart = downloadTransport([]);
  for (const url of [cdn, `${page}/latest/download/${names.win32}`, `${initialInstaller.href}?x=1`]) {
    await assert.rejects(invalidStart.download(new URL(url), dest, options), /Invalid fixed-tag/);
  }
  assert.equal(invalidStart.requests.length, 0);

  for (const url of [
    "http://asset.cnb.cool/assets/t/installer",
    "https://asset.cnb.cool.evil.test/assets/t/installer",
    "https://user:pass@asset.cnb.cool/assets/t/installer",
    "https://asset.cnb.cool:8443/assets/t/installer",
    "https://asset.cnb.cool/assets/t/../installer",
    "https://asset.cnb.cool/assets/t/..%2finstaller",
    "file:///assets/t/installer",
    initialInstaller.href,
  ]) {
    const invalid = downloadTransport([url]);
    await assert.rejects(invalid.download(initialInstaller, dest, options), /refused an invalid or excessive redirect/);
    assert.equal(invalid.requests.length, 1);
  }

  const looping = downloadTransport(Array(6).fill(cdn));
  await assert.rejects(looping.download(initialInstaller, dest, options), /excessive redirect/);
  assert.equal(looping.requests.length, 6);
});

test("installer transport removes partial downloads after stream failure and checksum mismatch", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "desktop-installer-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dest = join(scratch, names.win32);
  const options = { sha512: checksum("intact installer"), cancellationToken: new CancellationToken() };
  async function* failedDownload() {
    yield Buffer.from("partial installer");
    throw new Error(`Stream failed from ${cdn}`);
  }
  const failed = downloadTransport([cdn, fileResponse(failedDownload(), 100)]);
  await assert.rejects(failed.download(initialInstaller, dest, options), {
    message: "Stream failed from [CNB asset URL]",
  });
  await assert.rejects(readFile(dest), { code: "ENOENT" });
  const corrupt = downloadTransport([cdn, fileResponse([Buffer.from("broken")], 6)]);
  await assert.rejects(corrupt.download(initialInstaller, dest, options), /SHA-512 checksum mismatch/);
  await assert.rejects(readFile(dest), { code: "ENOENT" });
});

test("cancellation aborts an installer request still waiting for response headers", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "desktop-installer-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dest = join(scratch, names.win32);
  const sent = Promise.withResolvers();
  const client = new EventEmitter();
  client.end = () => {
    client.emit("close");
    sent.resolve();
  };
  client.abort = t.mock.fn();
  const download = createCnbInstallerDownload(() => ({}), () => client);
  const cancellationToken = new CancellationToken();
  const result = download(initialInstaller, dest, { sha512: checksum("installer"), cancellationToken });
  await sent.promise;
  cancellationToken.cancel();
  await assert.rejects(result, /cancelled/);
  assert.equal(client.abort.mock.callCount(), 1);
  await assert.rejects(readFile(dest), { code: "ENOENT" });
});
