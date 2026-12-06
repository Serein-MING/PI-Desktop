import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

/**
 * End-to-end structure test for the signed local macOS lane.
 *
 * The lane was broken by a rewrite that turned two electron-builder flags into
 * two commands but kept the line continuation, so the notarization script
 * became a positional argument of electron-builder while a second command kept
 * pointing at a deleted script. Nothing failed until a real signed run weeks
 * later. This drives the whole script against stub tooling in a temporary
 * repository root, so the command structure, the flag set, and the phase order
 * are pinned without a certificate, a network, or a real package build.
 */

const scripts = new URL("../../../scripts/", import.meta.url);
const LANE_SCRIPTS = [
  "release-macos.sh",
  "notarize-and-staple-macos-release-dmg.sh",
  "verify-macos-release.sh",
  "macos-signing-watchdog.mjs",
  "macos-codesign-shim.sh",
  "macos-stapler-retry-shim.sh",
  "macos-bundle-inventory.mjs",
];
const SIGNING_IDENTITY = "Developer ID Application: Fixture Publisher (ABCDE12345)";
const SUBMISSION_ID = "11111111-2222-3333-4444-555555555555";

test("release jobs serialize CNB writes by the resolved tag and keep branch mirroring separate", async () => {
  const release = await readFile(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
  const sync = await readFile(new URL("../../../.github/workflows/cnb-sync.yml", import.meta.url), "utf8");
  const publishCnb = release.split("\n  publish_cnb:\n")[1];
  const [mirror, mirrorRelease] = sync.split("\n  sync_release:\n");
  assert.match(publishCnb, /group: cnb-release-\$\{\{ github\.ref_name \}\}/);
  assert.match(mirrorRelease, /group: cnb-release-\$\{\{ needs\.resolve_release\.outputs\.tag \}\}/);
  for (const job of [publishCnb, mirrorRelease]) {
    assert.match(job, /cancel-in-progress: false\s+queue: max/);
    assert.match(job, /--verify-public/);
    assert.match(job, /refs\/tags\/.*:refs\/tags\//);
    assert.doesNotMatch(job, /refs\/heads\/main|--force|--tags/);
  }
  assert.match(mirror, /refs\/remotes\/origin\/main:refs\/heads\/main/);
  assert.match(mirror, /--resolve-github-tag/);
  assert.doesNotMatch(mirror, /--force|--tags/);
});

test("all release lanes fetch the pinned bridge and require its packaged and published assets", async () => {
  const release = await readFile(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
  const build = release.split("\n  build:\n")[1].split("\n  publish:\n")[0];
  const fetchStep = "- name: Fetch and verify pinned iAgent bridge companion";
  assert.match(build, new RegExp(`- name: Install dependencies\\n[^\\n]+\\n\\s+${fetchStep}`));
  const fetch = build.slice(build.indexOf(fetchStep), build.indexOf("- name: Package universal Windows installer"));
  assert.match(fetch, /--fetch-pinned "\$bridge_artifacts" --arch "\$\{MACOS_ARCH:-\}"/);
  assert.match(fetch, /PI_DESKTOP_IAGENT_BRIDGE_ARTIFACTS=%s\\nPI_DESKTOP_IAGENT_BRIDGE_SOURCE_TAG=v0\.2\.4/);
  assert.match(fetch, />> "\$GITHUB_ENV"/);
  assert.match(build, /resources\/iagent-bridge\/\$\{bridgeTargetName\(target\)\}/);
  assert.match(build, /Resources\/iagent-bridge\/darwin-\$bridge_arch/);
  assert.match(build, /name: dist-bridge-.*\n\s+if-no-files-found: error/);
  assert.match(release, /--assemble-release dist "\$GITHUB_REF_NAME"\n\s+test -s dist\/iagent-bridge-manifest\.json/);
  assert.match(release, /files: dist\/\*/);
});

async function writeStubs(bin, log, repoRoot) {
  await mkdir(bin, { recursive: true });
  const stubs = {
    // The lane's only job here is to call the toolchain in the documented
    // order; the packaging stub produces the artifacts the later steps expect.
    pnpm: `#!/usr/bin/env bash
printf 'pnpm %s\\n' "$*" >> "${log}"
case "$*" in
  *'run dist:mac'*)
    app="${repoRoot}/apps/desktop/release/mac-${process.arch}/PI-Desktop.app"
    mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/bin"
    : > "$app/Contents/MacOS/PI-Desktop"
    : > "$app/Contents/Resources/bin/pi-desktop-host-core"
    printf 'disk image' > "${repoRoot}/apps/desktop/release/PI-Desktop-0.0.0-${process.arch}.dmg"
    ;;
esac
exit 0
`,
    codesign: `#!/usr/bin/env bash
printf 'codesign %s\\n' "$*" >> "${log}"
if [[ "$*" == *"-dv"* ]]; then
  echo "Authority=${SIGNING_IDENTITY}" >&2
  echo "TeamIdentifier=ABCDE12345" >&2
  echo "flags=0x10000(runtime)" >&2
fi
exit 0
`,
    spctl: `#!/usr/bin/env bash
printf 'spctl %s\\n' "$*" >> "${log}"
echo "source=Notarized Developer ID" >&2
exit 0
`,
    xcrun: `#!/usr/bin/env bash
printf 'xcrun %s\\n' "$*" >> "${log}"
case "$1 $2" in
  "notarytool submit")
    echo "  id: ${SUBMISSION_ID}"
    echo "  status: Accepted"
    ;;
  "stapler staple")
    printf ' with a stapled ticket' >> "$3"
    ;;
esac
exit 0
`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), body);
    await chmod(join(bin, name), 0o755);
  }
}

test(
  "the signed local macOS lane packages the native installer and notarizes the DMG",
  { skip: process.platform !== "darwin" ? "macOS-only lane" : false },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-desktop-macos-lane-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    const repoRoot = join(root, "repo");
    const bin = join(root, "bin");
    const log = join(root, "calls.log");
    await mkdir(join(repoRoot, "scripts"), { recursive: true });
    await mkdir(join(repoRoot, "apps/desktop"), { recursive: true });
    for (const name of LANE_SCRIPTS) {
      await cp(new URL(name, scripts), join(repoRoot, "scripts", name));
    }
    await chmod(join(repoRoot, "scripts", "release-macos.sh"), 0o755);
    await writeStubs(bin, log, repoRoot);

    const result = spawnSync("bash", [join(repoRoot, "scripts", "release-macos.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        APPLE_ID: "release@example.com",
        APPLE_APP_SPECIFIC_PASSWORD: "app-specific-password",
        APPLE_TEAM_ID: "ABCDE12345",
        MAC_SIGNING_IDENTITY: SIGNING_IDENTITY,
        STAPLE_DELAY_SECONDS: "1",
      },
    });

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const calls = (await readFile(log, "utf8")).trim().split("\n");

    const builderCall = calls.find((line) => line.includes("run dist:mac"));
    assert.ok(builderCall, "the lane invokes the shared packaging command");
    assert.match(builderCall, /run dist:mac /);
    assert.doesNotMatch(builderCall, /-c\.extraMetadata\.piMacUpdates=true/);
    assert.match(
      await readFile(join(repoRoot, "scripts", "release-macos.sh"), "utf8"),
      /PI_STAPLER_MAX_ATTEMPTS="\$\{PI_STAPLER_MAX_ATTEMPTS:-6\}"/,
      "the local signed lane enables the same bounded app stapling retries",
    );
    assert.match(builderCall, /-c\.mac\.identity=Fixture Publisher \(ABCDE12345\)/);
    assert.match(builderCall, /-c\.mac\.forceCodeSigning=true/);
    assert.match(builderCall, /-c\.mac\.notarize=true/);
    assert.doesNotMatch(
      builderCall,
      /notarize-and-staple-macos-release-dmg\.sh/,
      "the DMG script must be a command, not an electron-builder argument",
    );

    // The lane must submit, staple, and verify exactly once, in that order.
    const indexOfCall = (pattern) => calls.findIndex((line) => pattern.test(line));
    const submitIndex = indexOfCall(/^xcrun notarytool submit /);
    const stapleIndex = indexOfCall(/^xcrun stapler staple /);
    const validateIndex = calls.findIndex((line) => /^xcrun stapler validate /.test(line));
    const verifyIndex = calls.findIndex((line) => /verify-macos-release\.sh|^codesign -dv/.test(line));
    assert.ok(submitIndex > -1 && stapleIndex > submitIndex, "the DMG is submitted before stapling");
    assert.ok(validateIndex > stapleIndex, "the stapled ticket is validated");
    assert.ok(verifyIndex > validateIndex, "verification happens after stapling");
    assert.equal(
      calls.filter((line) => /^xcrun notarytool submit /.test(line)).length,
      1,
      "one DMG submission",
    );
    const releaseDir = join(repoRoot, "apps/desktop/release");
    const dmg = `PI-Desktop-0.0.0-${process.arch}.dmg`;
    assert.equal(await readFile(join(releaseDir, dmg), "utf8"), "disk image with a stapled ticket");

    // The packaging phase stays wrapped, and the watchdog reports its summary.
    assert.match(result.stdout, /\[sign\] summary label=release-macos-/);
    assert.match(result.stdout, /Analyzing the packaged app bundle/);
    assert.doesNotMatch(result.stdout, /STALL/);
  },
);
