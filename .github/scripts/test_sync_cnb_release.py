import base64
from email.message import Message
import hashlib
from importlib import util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse
import urllib.request

SPEC = util.spec_from_file_location("sync_cnb_release", Path(__file__).with_name("sync-cnb-release.py"))
sync = util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync
SPEC.loader.exec_module(sync)

REPO = "ai.iagent.dev/PI-Desktop"
GITHUB_REPO = "example/PI-Desktop"
TOKEN = "cnb-test-token"
TAG = "v0.24.7"
RELEASES_API = f"{sync.CNB_API_BASE}/{REPO}/-/releases"
ASSET_CDN = "https://asset.cnb.cool/assets/t"
SECRET_QUERY = "?signed=publish-gate-secret"
BRIDGE = "iagent-bridge-windows-amd64.zip"


class Response(io.BytesIO):
    def __init__(self, value, status=200, headers=None):
        if isinstance(value, (dict, list)):
            value = json.dumps(value).encode()
        super().__init__(value)
        self.status = status
        self.headers = Message()
        for name, content in (headers or {}).items():
            self.headers[name] = content


def http_error(request, status, **headers):
    response = Response(b"upstream diagnostic with temporary credentials", status, headers)
    return urllib.error.HTTPError(request.full_url, status, "", response.headers, response)


def asset_metadata(name, content):
    return {
        "name": name,
        "size": len(content),
        "hash_algo": "SHA-256",
        "hash_value": hashlib.sha256(content).hexdigest(),
    }


def html_page(releases):
    payload = {"props": {"pageProps": {"initialState": {"slug": {"repo": {
        "index": {"releasesInfo": {"releases": releases}},
    }}}}}}
    escaped = json.dumps(payload).replace("<", r"\u003c")
    return f"<html><script type='application/json' id='__NEXT_DATA__'>{escaped}</script></html>".encode()


class CnbServer:
    def __init__(self, tag):
        self.tag = tag
        self.release_url = RELEASES_API + "/42"
        self.page_url = f"{sync.CNB_WEB_BASE}/{REPO}/-/releases"
        self.release = None
        self.events = []
        self.stored_files = {}
        self.pending = {}
        self.lookup_status = None
        self.fail_upload = None
        self.readback_changes = {}
        self.public_override = None
        self.redirect_override = None
        self.cdn_status = 206
        self.cdn_content_range = None

    def public_release(self):
        release = self.release
        return {
            "tag_ref": "refs/tags/" + self.tag,
            "body": release["body"],
            "is_draft": release["draft"],
            "is_latest": release["is_latest"],
            "is_prerelease": release["prerelease"],
            "assets": [{**asset, "size_in_byte": asset["size"]} for asset in release["assets"]],
        }

    def respond(self, request, *, timeout):
        method = request.get_method()
        url = request.full_url
        parsed = urllib.parse.urlsplit(url)
        auth = request.get_header("Authorization")
        if parsed.hostname == "api.cnb.cool":
            if auth != f"Bearer {TOKEN}":
                raise AssertionError("CNB API call is missing its token")
            return self.authenticated(request, method, url)
        if auth is not None or request.get_header("Cookie") is not None:
            raise AssertionError("Anonymous or presigned request received credentials")
        if parsed.hostname == "upload.cnb.cool":
            name = parsed.path.removeprefix("/")
            self.events.append(("upload", name))
            if name == self.fail_upload:
                raise http_error(request, 503)
            self.stored_files[name] = request.data.read()
            assert int(request.get_header("Content-length")) == len(self.stored_files[name])
            return Response(b"", 204)
        if url == self.page_url:
            self.events.append(("public", "list"))
            if self.public_override is not None:
                return Response(self.public_override)
            return Response(html_page([self.public_release()]))
        if url.startswith(f"{self.page_url}/download/{self.tag}/"):
            name = parsed.path.rsplit("/", 1)[-1]
            if name not in self.stored_files:
                raise AssertionError(f"Fixed-tag request for unknown asset {name}")
            self.events.append(("public", name))
            location = self.redirect_override or f"{ASSET_CDN}/{name}{SECRET_QUERY}"
            raise http_error(request, 302, Location=location)
        if url.startswith(ASSET_CDN + "/"):
            name = parsed.path.rsplit("/", 1)[-1]
            self.events.append(("range", name))
            if request.get_header("Range") != "bytes=0-0":
                raise AssertionError("CDN request must ask for exactly one byte")
            content = self.stored_files[name]
            content_range = self.cdn_content_range or f"bytes 0-0/{len(content)}"
            return Response(content[:1], self.cdn_status, {"Content-Range": content_range})
        raise AssertionError(f"Unexpected endpoint: {method} {parsed.hostname}{parsed.path}")

    def authenticated(self, request, method, url):
        if method == "GET" and url == f"{RELEASES_API}/tags/{self.tag}":
            self.events.append(("get", "tag"))
            if self.lookup_status is not None or self.release is None:
                raise http_error(request, self.lookup_status or 404)
            return Response(self.release)
        if method == "GET" and url == self.release_url:
            self.events.append(("get", "id"))
            return Response({**self.release, **self.readback_changes})

        body = json.loads(request.data)
        if method == "POST" and url == RELEASES_API:
            if self.release is not None:
                raise AssertionError("Attempted to recreate an existing release")
            self.events.append(("create", body))
            self.release = {
                "id": "42",
                "assets": [],
                **{key: body[key] for key in ("tag_name", "name", "body", "draft", "prerelease")},
                "is_latest": body["make_latest"] == "true",
            }
            return Response(self.release, 201)
        if method == "POST" and url == self.release_url + "/asset-upload-url":
            name = body["asset_name"]
            self.events.append(("reserve", body))
            if any(asset["name"] == name for asset in self.release["assets"]):
                raise AssertionError("Attempted to overwrite an existing release asset")
            self.pending[name] = body
            return Response({
                "upload_url": f"https://upload.cnb.cool/{name}{SECRET_QUERY}",
                "verify_url": f"{self.release_url}/asset-upload-confirmation/temporary-token/{name}",
            }, 201)
        if method == "POST" and url.startswith(self.release_url + "/asset-upload-confirmation/"):
            name = url.rsplit("/", 1)[-1]
            self.events.append(("confirm", name))
            record = asset_metadata(name, self.stored_files[name])
            assert self.pending.pop(name)["size"] == record["size"]
            self.release["assets"].append(record)
            return Response(record)
        if method == "PATCH" and url == self.release_url:
            self.events.append(("patch", body.copy()))
            if "make_latest" in body:
                self.release["is_latest"] = body.pop("make_latest") == "true"
            self.release.update(body)
            return Response(self.release)
        raise AssertionError(f"Unexpected CNB operation: {method} {url}")


class SyncReleaseTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.directory = Path(self.scratch.name)
        self.changes = self.make_artifacts(TAG)
        self.server = CnbServer(TAG)
        opener = patch.object(sync.NO_REDIRECT, "open", side_effect=lambda *args, **kwargs: self.server.respond(*args, **kwargs))
        opener.start()
        self.addCleanup(opener.stop)
        printer = patch("builtins.print")
        printer.start()
        self.addCleanup(printer.stop)

    def make_artifacts(self, tag):
        version = tag[1:]
        filenames = [f"PI-Desktop-Setup-{version}.exe"]
        filenames += [f"PI-Desktop-{version}-{arch}.dmg" for arch in ("arm64", "x64")]
        paths = []
        notes = {}
        content = {}
        for name in [*filenames, BRIDGE]:
            path = self.directory / name
            fixture = f"release bytes for {name}".encode()
            path.write_bytes(fixture)
            paths.append(path)
            content[name] = fixture
            if name != BRIDGE:
                notes[name] = base64.b64encode(hashlib.sha512(fixture).digest()).decode()
        body = f"Release notes\n\n<!-- pi-desktop-installers: {json.dumps(notes)} -->\n"
        return body, paths, content

    def reconcile(self, *, tag=TAG, verify_public=False, prerelease=False):
        body, paths, _ = self.changes
        sync.reconcile_release(
            TOKEN, REPO, tag, f"iAgent Desktop {tag}", body, "abcdef", prerelease, paths,
            verify_public=verify_public,
        )

    def seed_release(self, *, draft=False, filled=()):
        body, _, contents = self.changes
        self.server.release = {
            "id": "42", "tag_name": self.server.tag, "name": f"iAgent Desktop {self.server.tag}",
            "body": body, "draft": draft, "is_latest": not draft, "prerelease": False,
            "assets": [asset_metadata(name, contents[name]) for name in filled],
        }
        self.server.stored_files = {name: contents[name] for name in filled}

    def test_stable_creates_draft_verifies_assets_and_body_then_publishes(self):
        self.reconcile()
        events = self.server.events
        self.assertEqual(events[:2], [
            ("get", "tag"),
            ("create", {
                "tag_name": TAG, "name": f"iAgent Desktop {TAG}", "body": self.changes[0],
                "draft": True, "prerelease": False, "make_latest": "false", "target_commitish": "abcdef",
            }),
        ])
        self.assertEqual(events[-3:], [
            ("get", "id"),
            ("patch", {"draft": False, "prerelease": False, "make_latest": "true"}),
            ("get", "id"),
        ])
        self.assertEqual([event[1] for event in events if event[0] == "confirm"], list(self.changes[2]))
        self.assertTrue(all(event[1]["overwrite"] is False for event in events if event[0] == "reserve"))
        self.assertFalse(self.server.release["draft"])
        self.assertTrue(self.server.release["is_latest"])

    def test_beta_tag_and_explicit_prerelease_never_become_latest(self):
        for tag, explicit in [("v0.25.0-beta.2", False), (TAG, True)]:
            with self.subTest(tag=tag, explicit=explicit):
                self.server = CnbServer(tag)
                self.changes = self.make_artifacts(tag)
                self.reconcile(tag=tag, prerelease=explicit)
                create = next(body for op, body in self.server.events if op == "create")
                publish = next(body for op, body in self.server.events if op == "patch")
                for meta in (create, publish):
                    self.assertIs(meta["prerelease"], True)
                    self.assertEqual(meta["make_latest"], "false")
                self.assertFalse(self.server.release["draft"])
                self.assertFalse(self.server.release["is_latest"])

    def test_partial_upload_keeps_draft_and_retry_fills_only_missing_files(self):
        self.server.fail_upload = BRIDGE
        with self.assertRaisesRegex(sync.SyncError, "Upload failed.*HTTP 503"):
            self.reconcile()
        self.assertTrue(self.server.release["draft"])
        self.assertEqual(len(self.server.release["assets"]), 3)
        self.assertNotIn("patch", [op for op, _ in self.server.events])

        self.server.fail_upload = None
        self.server.events.clear()
        self.reconcile()
        self.assertEqual([data for op, data in self.server.events if op == "confirm"], [BRIDGE])
        self.assertNotIn("create", [op for op, _ in self.server.events])
        self.assertFalse(self.server.release["draft"])

    def test_wrong_draft_readback_body_blocks_publication_and_a_retry_repairs_it(self):
        self.server.readback_changes = {"body": "Truncated notes"}
        with self.assertRaisesRegex(sync.SyncError, "draft metadata"):
            self.reconcile()
        self.assertTrue(self.server.release["draft"])
        self.assertNotIn("patch", [op for op, _ in self.server.events])

        self.server.readback_changes.clear()
        self.server.release["body"] = "Notes that need repair"
        self.server.events.clear()
        self.reconcile()
        self.assertNotIn("upload", [op for op, _ in self.server.events])
        patches = [body for op, body in self.server.events if op == "patch"]
        self.assertEqual(patches[0], {"body": self.changes[0]})
        self.assertFalse(self.server.release["draft"])

    def test_corrupt_asset_readback_after_upload_blocks_publication(self):
        name = self.changes[1][0].name
        self.server.readback_changes = {"assets": [asset_metadata(name, b"corrupt readback")]}
        with self.assertRaisesRegex(sync.SyncError, "conflicting byte size"):
            self.reconcile()
        self.assertTrue(self.server.release["draft"])
        self.assertNotIn("patch", [op for op, _ in self.server.events])

    def test_existing_release_backfills_missing_companion_and_repairs_metadata(self):
        names = list(self.changes[2])
        self.seed_release(filled=names[:-1])
        self.server.release.update(body="Old notes", prerelease=True, is_latest=False)
        self.reconcile()
        self.assertEqual([data for op, data in self.server.events if op == "confirm"], [BRIDGE])
        self.assertNotIn("create", [op for op, _ in self.server.events])
        patches = [body for op, body in self.server.events if op == "patch"]
        self.assertEqual(patches, [{"body": self.changes[0], "prerelease": False, "make_latest": "true"}])

        self.server.events.clear()
        self.reconcile()
        self.assertEqual(self.server.events, [("get", "tag"), ("get", "id")])

    def test_existing_size_or_sha256_conflict_aborts_before_any_mutation(self):
        name = self.changes[1][1].name
        for overrides, reason in [
            ({"size": 1}, "byte size"),
            ({"hash_value": "ab" * 32}, "SHA-256"),
            ({"hash_algo": "sha1"}, "SHA-256"),
        ]:
            with self.subTest(overrides=overrides):
                self.seed_release(filled=[name])
                self.server.release["assets"][0].update(overrides)
                self.server.release["body"] = "Stale body"
                self.server.events.clear()
                with self.assertRaisesRegex(sync.SyncError, f"conflicting .*{reason}"):
                    self.reconcile()
                self.assertEqual(self.server.events, [("get", "tag")])

    def test_only_404_enters_create_and_error_diagnostics_omit_response_body(self):
        for status in (401, 403, 429, 500, 503):
            with self.subTest(status=status):
                self.server.lookup_status = status
                self.server.events.clear()
                with self.assertRaises(sync.HttpStatusError) as raised:
                    self.reconcile()
                self.assertEqual(raised.exception.status, status)
                self.assertNotIn("temporary credentials", str(raised.exception))
                self.assertEqual(self.server.events, [("get", "tag")])

    def test_local_checksum_mismatch_stops_before_network_requests(self):
        self.changes[1][0].write_bytes(b"wrong installer")
        with self.assertRaisesRegex(sync.SyncError, "body SHA-512 mismatch"):
            self.reconcile()
        self.assertEqual(self.server.events, [])

    def test_latest_resolution_uses_github_latest_endpoint_and_prints_exact_tag(self):
        stable = {"tag_name": TAG, "draft": False, "prerelease": False}
        args = ["sync-cnb-release.py", "--resolve-github-tag", "--from-github-repo", GITHUB_REPO, "--from-github-tag", "latest"]
        with patch.object(sync, "api_request", return_value=stable) as api, patch.object(sys, "argv", args), \
                patch.dict(sync.os.environ, {"GITHUB_TOKEN": "github-test-token"}), patch("builtins.print") as output:
            sync.main()
        api.assert_called_once_with(
            "github-test-token", "GET", f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest",
            headers={"Accept": "application/vnd.github+json", "User-Agent": "cnb-release-sync"},
        )
        output.assert_called_once_with(TAG)

        for record in [
            {**stable, "tag_name": "v0.25.0-beta.2"},
            {**stable, "draft": True},
            {**stable, "prerelease": True},
        ]:
            with patch.object(sync, "api_request", return_value=record):
                with self.assertRaisesRegex(sync.SyncError, "invalid published desktop release"):
                    sync.github_release(GITHUB_REPO, "latest", "")

    def test_github_mirror_passes_uploaded_companions_to_cnb_and_keeps_auth_off_redirects(self):
        body, _, contents = self.changes
        gh_assets = [
            {"id": index, "name": name, "state": "uploaded", "size": len(contents[name])}
            for index, name in enumerate(contents, start=1)
        ]
        gh_release = {"name": f"iAgent Desktop {TAG}", "tag_name": TAG, "body": body, "draft": False,
                      "prerelease": False, "assets": gh_assets, "target_commitish": "main"}
        args = ["sync-cnb-release.py", "--cnb-repo", REPO, "--from-github-repo", GITHUB_REPO,
                "--from-github-tag", TAG]

        def github_response(request, *, timeout):
            self.assertEqual(request.get_header("Authorization"), "Bearer gh-test")
            self.assertTrue(request.full_url.startswith(f"https://api.github.com/repos/{GITHUB_REPO}/releases/assets/"))
            redirected = urllib.request.HTTPRedirectHandler().redirect_request(
                request, None, 302, "Found", None, "https://release-assets.githubusercontent.com/asset?sig=test",
            )
            self.assertIsNone(redirected.get_header("Authorization"))
            index = int(request.full_url.rsplit("/", 1)[-1]) - 1
            return Response(contents[gh_assets[index]["name"]])

        with patch.object(sync, "github_release", return_value=gh_release), \
                patch.object(urllib.request, "urlopen", side_effect=github_response), \
                patch.dict(sync.os.environ, {"CNB_TOKEN": TOKEN, "GITHUB_TOKEN": "gh-test"}), \
                patch.object(sys, "argv", args):
            sync.main()
        self.assertEqual(self.server.stored_files, contents)

    def test_anonymous_gate_reads_html_and_verifies_fixed_tag_and_one_byte_for_each_asset(self):
        self.reconcile(verify_public=True)
        expected = [("public", "list")]
        for name in self.changes[2]:
            expected += [("public", name), ("range", name)]
        self.assertEqual([event for event in self.server.events if event[0] in ("public", "range")], expected)
        self.assertEqual(self.server.events[-len(expected):], expected)

    def test_anonymous_gate_rejects_duplicate_data_untrusted_redirects_and_invalid_ranges(self):
        self.seed_release(filled=self.changes[2])
        body, paths, _ = self.changes
        assets = sync.release_assets(TAG, body, paths)
        page = html_page([self.server.public_release()])
        for content in [page + page, b"<html></html>", page.replace(b"</script>", b"")]:
            self.server.public_override = content
            with self.assertRaisesRegex(sync.SyncError, "__NEXT_DATA__"):
                sync.verify_public_release(REPO, TAG, body, False, assets)
        self.server.public_override = None
        for candidate in [
            "http://asset.cnb.cool/assets/t/file",
            "https://bad.example/assets/t/file",
            "https://asset.cnb.cool/assets/t/%2e%2e/file",
            "https://user:password@asset.cnb.cool/assets/t/file",
        ]:
            self.server.redirect_override = candidate + SECRET_QUERY
            self.server.events.clear()
            with self.assertRaises(sync.SyncError) as failure:
                sync.verify_public_release(REPO, TAG, body, False, assets)
            self.assertNotIn(SECRET_QUERY, str(failure.exception))
            self.assertNotIn("range", [op for op, _ in self.server.events])
        self.server.redirect_override = None
        for status, content_range in [(200, None), (206, "bytes 1-1/999")]:
            self.server.cdn_status = status
            self.server.cdn_content_range = content_range
            with self.assertRaisesRegex(sync.SyncError, "Invalid CNB CDN range response"):
                sync.verify_public_release(REPO, TAG, body, False, assets)


if __name__ == "__main__":
    unittest.main()
