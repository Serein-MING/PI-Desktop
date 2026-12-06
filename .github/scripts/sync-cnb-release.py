#!/usr/bin/env python3
"""Reconcile immutable desktop release assets and publish verified CNB releases."""

import argparse
import base64
from dataclasses import dataclass
import glob
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

CNB_API_BASE = "https://api.cnb.cool"
CNB_WEB_BASE = "https://cnb.cool"
GITHUB_API_BASE = "https://api.github.com"
PAGE_MAX_BYTES = 4 * 1024 * 1024
STABLE_TAG = r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
RELEASE_TAG = STABLE_TAG + r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
ASSET_NAME = r"[0-9A-Za-z][0-9A-Za-z._-]*"
CHECKSUM_COMMENT = re.compile(r"<!--\s*pi-desktop-installers\s*:\s*(.*?)-->", re.DOTALL)


class SyncError(RuntimeError):
    pass


class HttpStatusError(SyncError):
    def __init__(self, method: str, url: str, status: int):
        self.status = status
        # URLs and response bodies can contain temporary credentials.
        super().__init__(f"{method} {urllib.parse.urlsplit(url).hostname} returned HTTP {status}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


NO_REDIRECT = urllib.request.build_opener(NoRedirect())


def api_request(token, method, url, body=None, headers=None, expected=(200,)):
    req_headers = {"Accept": "application/vnd.cnb.api+json", **(headers or {})}
    if token:
        req_headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with NO_REDIRECT.open(req, timeout=120) as resp:
            if resp.status not in expected:
                raise HttpStatusError(method, url, resp.status)
            raw = resp.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        with error:
            raise HttpStatusError(method, url, error.code) from None
    except (urllib.error.URLError, TimeoutError) as error:
        raise SyncError(f"{method} {urllib.parse.urlsplit(url).hostname} failed ({type(error).__name__})") from None
    except (UnicodeError, ValueError):
        raise SyncError(f"{method} {urllib.parse.urlsplit(url).hostname} returned invalid JSON") from None


def https_url(url: str) -> urllib.parse.SplitResult:
    try:
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme == "https" and parsed.hostname and
                parsed.port in (None, 443) and parsed.username is None and
                parsed.password is None and not parsed.fragment):
            return parsed
    except (TypeError, ValueError):
        pass
    raise SyncError("Expected a valid HTTPS URL without credentials")


@dataclass(frozen=True)
class Asset:
    path: Path
    size: int
    sha256: str
    sha512: str

    @property
    def name(self):
        return self.path.name


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise SyncError("Release JSON contains a duplicate field")
        result[key] = value
    return result


def release_assets(tag: str, body: str, files: list[Path]) -> dict[str, Asset]:
    metadata = CHECKSUM_COMMENT.findall(body)
    if len(metadata) != 1:
        raise SyncError("Release body must contain exactly one installer checksum comment")
    try:
        checksums = json.loads(metadata[0], object_pairs_hook=unique_object)
    except ValueError:
        raise SyncError("Release body contains invalid installer checksum JSON") from None
    if not isinstance(checksums, dict) or not checksums:
        raise SyncError("Release installer checksums must be a nonempty JSON object")

    version = tag[1:]
    installer_names = {f"PI-Desktop-Setup-{version}.exe"}
    installer_names.update(f"PI-Desktop-{version}-{arch}.dmg" for arch in ("arm64", "x64", "universal"))
    assets = {}
    for path in files:
        if not re.fullmatch(ASSET_NAME, path.name) or path.name in assets:
            raise SyncError("Release files must have safe, unique asset names")
        size = 0
        sha256 = hashlib.sha256()
        sha512 = hashlib.sha512()
        with path.open("rb") as stream:
            while chunk := stream.read(1 << 20):
                size += len(chunk)
                sha256.update(chunk)
                sha512.update(chunk)
        if not size:
            raise SyncError(f"Release asset {path.name} is empty")
        assets[path.name] = Asset(path, size, sha256.hexdigest(), base64.b64encode(sha512.digest()).decode("ascii"))

    installers = installer_names.intersection(assets)
    if installers != checksums.keys():
        raise SyncError("Release body checksums must match the tagged installer filenames")
    for name in installers:
        if checksums[name] != assets[name].sha512:
            raise SyncError(f"Release body SHA-512 mismatch for {name}")
    return assets


def missing_assets(release, assets, *, size_field="size"):
    remote_assets = release.get("assets")
    if remote_assets is None and "assets" in release:
        remote_assets = []
    if not isinstance(remote_assets, list):
        raise SyncError("CNB returned an invalid release asset list")

    seen = set()
    for remote in remote_assets:
        name = remote.get("name") if isinstance(remote, dict) else None
        if not isinstance(name, str) or name in seen:
            raise SyncError("CNB returned invalid or duplicate release asset names")
        seen.add(name)
        if name not in assets:
            continue
        local = assets[name]
        size = remote.get(size_field)
        algorithm = remote.get("hash_algo")
        digest = remote.get("hash_value")
        if type(size) is not int or size != local.size:
            raise SyncError(f"CNB asset {name} has a conflicting byte size")
        if (not isinstance(algorithm, str) or algorithm.lower().replace("-", "") != "sha256" or
                not isinstance(digest, str) or digest.lower() != local.sha256):
            raise SyncError(f"CNB asset {name} has a conflicting or unverifiable SHA-256")
    return [asset for name, asset in assets.items() if name not in seen]


def verify_assets(release, assets, *, size_field="size"):
    missing = missing_assets(release, assets, size_field=size_field)
    if missing:
        raise SyncError("CNB release is missing assets: " + ", ".join(asset.name for asset in missing))


def put_file(upload_url: str, asset: Asset):
    https_url(upload_url)
    with asset.path.open("rb") as stream:
        req = urllib.request.Request(
            upload_url,
            data=stream,
            headers={"Content-Length": str(asset.size), "Content-Type": "application/octet-stream"},
            method="PUT",
        )
        try:
            with NO_REDIRECT.open(req, timeout=600) as resp:
                if resp.status not in (200, 201, 204):
                    raise SyncError(f"Upload failed for {asset.name}: HTTP {resp.status}")
        except urllib.error.HTTPError as error:
            with error:
                raise SyncError(f"Upload failed for {asset.name}: HTTP {error.code}") from None
        except (urllib.error.URLError, TimeoutError):
            raise SyncError(f"Upload failed for {asset.name}") from None


def upload_asset(token, release_url, asset: Asset):
    print(f"Uploading {asset.name} ({asset.size} bytes) to CNB...", flush=True)
    meta = api_request(
        token, "POST", release_url + "/asset-upload-url",
        body={"asset_name": asset.name, "size": asset.size, "overwrite": False, "ttl": 0},
        expected=(201,),
    )
    # CNB returns the confirmation path separately from the presigned PUT.
    confirmation = urllib.parse.urljoin(CNB_API_BASE, meta["verify_url"])
    parsed = https_url(confirmation)
    expected_path = urllib.parse.urlsplit(release_url).path + "/asset-upload-confirmation/"
    if parsed.hostname != "api.cnb.cool" or not parsed.path.startswith(expected_path):
        raise SyncError("CNB returned an unexpected upload confirmation URL")
    put_file(meta["upload_url"], asset)
    api_request(token, "POST", confirmation, body={})


def release_network_id(release, tag):
    if not isinstance(release, dict) or release.get("tag_name") != tag:
        raise SyncError("CNB returned the wrong release tag")
    release_id = release.get("id")
    if not isinstance(release_id, str) or not re.fullmatch(ASSET_NAME, release_id):
        raise SyncError("CNB returned an invalid release ID")
    return release_id


def metadata_changes(release, desired):
    patch = {}
    for key, value in desired.items():
        remote = release.get(key)
        if type(remote) is type(value) and remote == value:
            continue
        if key == "is_latest":
            patch["make_latest"] = "true" if value else "false"
        else:
            patch[key] = value
    return patch


def reconcile_release(token, repo, tag, name, body, commitish, prerelease, files, *, verify_public=False):
    if not re.fullmatch(RELEASE_TAG, tag):
        raise SyncError("Expected a versioned desktop release tag")
    assets = release_assets(tag, body, files)
    prerelease = prerelease or re.fullmatch(STABLE_TAG, tag) is None
    target = {
        "name": name or tag,
        "body": body,
        "prerelease": prerelease,
        "draft": False,
        "is_latest": not prerelease,
    }
    releases_url = f"{CNB_API_BASE}/{repo}/-/releases"
    try:
        release = api_request(token, "GET", f"{releases_url}/tags/{tag}")
        created = False
    except HttpStatusError as error:
        if error.status != 404:
            raise
        payload = {
            "tag_name": tag, "name": target["name"], "body": body,
            "draft": True, "prerelease": prerelease, "make_latest": "false",
        }
        if commitish:
            payload["target_commitish"] = commitish
        release = api_request(token, "POST", releases_url, body=payload, expected=(201,))
        created = True
    release_id = release_network_id(release, tag)
    release_url = f"{releases_url}/{release_id}"

    def read_back():
        record = api_request(token, "GET", release_url)
        if release_network_id(record, tag) != release_id:
            raise SyncError("CNB returned the wrong release ID")
        return record

    # Inspect all corresponding assets before uploading anything or changing metadata.
    missing = missing_assets(release, assets)
    draft_target = {**target, "draft": True, "is_latest": False}
    if release.get("draft") is True and not created:
        repairs = metadata_changes(release, draft_target)
        if repairs:
            api_request(token, "PATCH", release_url, body=repairs)
    for asset in missing:
        upload_asset(token, release_url, asset)

    checked = read_back()
    verify_assets(checked, assets)
    was_draft = created or release.get("draft") is True
    if was_draft and metadata_changes(checked, draft_target):
        raise SyncError("CNB draft metadata did not match before publishing")

    changes = metadata_changes(checked, target)
    if changes:
        if was_draft:
            changes["make_latest"] = "false" if prerelease else "true"
            changes["prerelease"] = prerelease
        api_request(token, "PATCH", release_url, body=changes)
        checked = read_back()
        verify_assets(checked, assets)
        if metadata_changes(checked, target):
            raise SyncError("CNB published release metadata did not match")

    if verify_public:
        for attempt in range(4):
            try:
                verify_public_release(repo, tag, body, prerelease, assets)
                break
            except SyncError:
                if attempt == 3:
                    raise
                time.sleep(3 * (attempt + 1))
    print(f"Verified CNB release {tag} -> {CNB_WEB_BASE}/{repo}/-/releases/tag/{tag}", flush=True)


class NextReleasePage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.data = []
        self.reading = False
        self.found = False

    def handle_starttag(self, tag, attrs):
        if tag != "script":
            return
        ids = [value for key, value in attrs if key == "id"]
        types = [value for key, value in attrs if key == "type"]
        if "__NEXT_DATA__" in ids:
            if self.found or ids != ["__NEXT_DATA__"] or types != ["application/json"]:
                raise SyncError("CNB releases page has invalid or duplicate __NEXT_DATA__")
            self.found = self.reading = True

    def handle_data(self, data):
        if self.reading:
            self.data.append(data)

    def handle_endtag(self, tag):
        if tag == "script":
            self.reading = False


def anon_releases(page_url):
    request = urllib.request.Request(page_url, headers={"Accept": "text/html", "Cache-Control": "no-cache"})
    try:
        with NO_REDIRECT.open(request, timeout=30) as response:
            raw = response.read(PAGE_MAX_BYTES + 1)
        if len(raw) > PAGE_MAX_BYTES:
            raise SyncError("CNB releases page exceeds 4 MiB")
        parser = NextReleasePage()
        parser.feed(raw.decode("utf-8"))
        parser.close()
        if not parser.found or parser.reading:
            raise SyncError("CNB releases page is missing complete __NEXT_DATA__")
        releases = json.loads("".join(parser.data))
        for key in ("props", "pageProps", "initialState", "slug", "repo", "index", "releasesInfo", "releases"):
            releases = releases[key]
        if not isinstance(releases, list):
            raise TypeError
        return releases
    except (urllib.error.URLError, TimeoutError):
        raise SyncError("Could not read the anonymous CNB releases page") from None
    except (KeyError, TypeError, ValueError):
        raise SyncError("CNB releases page has malformed release data") from None


def verify_fixed_download(page_url, tag, asset):
    source = f"{page_url}/download/{tag}/{urllib.parse.quote(asset.name, safe='')}"
    req = urllib.request.Request(source, headers={"Cache-Control": "no-cache", "Range": "bytes=0-0"})
    try:
        with NO_REDIRECT.open(req, timeout=30):
            raise SyncError(f"Expected a 302 redirect for {asset.name}")
    except urllib.error.HTTPError as error:
        with error:
            if error.code != 302:
                raise SyncError(f"Expected a 302 redirect for {asset.name}, got HTTP {error.code}") from None
            locations = error.headers.get_all("Location", [])
    except (urllib.error.URLError, TimeoutError):
        raise SyncError(f"Could not request the fixed-tag URL for {asset.name}") from None

    if len(locations) != 1:
        raise SyncError(f"Expected one CNB asset redirect for {asset.name}")
    parsed = https_url(locations[0])
    if (parsed.hostname != "asset.cnb.cool" or not parsed.path.startswith("/assets/t/") or
            len(parsed.path) <= len("/assets/t/") or re.search(r"%2f|%5c|\\", parsed.path, re.I) or
            any(urllib.parse.unquote(segment) in (".", "..") for segment in parsed.path.split("/"))):
        raise SyncError(f"Refused an invalid CDN redirect for {asset.name}")
    request = urllib.request.Request(locations[0], headers={"Range": "bytes=0-0"})
    try:
        with NO_REDIRECT.open(request, timeout=30) as response:
            if (response.status != 206 or response.headers.get("Content-Range") != f"bytes 0-0/{asset.size}" or
                    len(response.read(2)) != 1):
                raise SyncError(f"Invalid CNB CDN range response for {asset.name}")
    except (urllib.error.URLError, TimeoutError):
        raise SyncError(f"Could not verify the CNB CDN range for {asset.name}") from None


def verify_public_release(repo, tag, body, prerelease, assets):
    page_url = f"{CNB_WEB_BASE}/{repo}/-/releases"
    matches = [release for release in anon_releases(page_url)
               if isinstance(release, dict) and release.get("tag_ref") == f"refs/tags/{tag}"]
    if len(matches) != 1:
        raise SyncError("Expected one matching release on the anonymous CNB releases page")
    release = matches[0]
    if (release.get("is_draft") is not False or release.get("is_prerelease") is not prerelease or
            release.get("is_latest") is not (not prerelease) or release.get("body") != body):
        raise SyncError("Anonymous CNB release metadata did not match")
    verify_assets(release, assets, size_field="size_in_byte")
    for asset in assets.values():
        verify_fixed_download(page_url, tag, asset)


def github_release(repo: str, tag: str, token: str):
    base = f"{GITHUB_API_BASE}/repos/{repo}/releases"
    endpoint = "/latest" if tag == "latest" else f"/tags/{urllib.parse.quote(tag, safe='')}"
    release = api_request(
        token, "GET", base + endpoint,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "cnb-release-sync"},
    )
    actual = release.get("tag_name")
    if (not isinstance(actual, str) or not re.fullmatch(RELEASE_TAG, actual) or
            release.get("draft") is not False or
            (actual != tag and tag != "latest") or
            (tag == "latest" and (release.get("prerelease") is not False or not re.fullmatch(STABLE_TAG, actual)))):
        raise SyncError("GitHub returned an invalid published desktop release")
    return release


def download_github_asset(repo: str, asset, token: str, dest: Path):
    asset_id = asset.get("id")
    size = asset.get("size")
    if type(asset_id) is not int or asset_id <= 0 or type(size) is not int or size <= 0:
        raise SyncError(f"GitHub returned invalid asset metadata for {dest.name}")
    req = urllib.request.Request(
        f"{GITHUB_API_BASE}/repos/{repo}/releases/assets/{asset_id}",
        headers={"Accept": "application/octet-stream", "User-Agent": "cnb-release-sync"},
    )
    if token:
        # urllib drops unredirected headers when GitHub hands off to its CDN.
        req.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=600) as response, dest.open("xb") as stream:
            total = 0
            while chunk := response.read(1 << 20):
                total += len(chunk)
                if total > size:
                    break
                stream.write(chunk)
            if total != size:
                raise SyncError(f"GitHub asset download size mismatch for {dest.name}")
    except (urllib.error.URLError, TimeoutError):
        raise SyncError(f"Could not download GitHub asset {dest.name}") from None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cnb-repo")
    parser.add_argument("--tag", default="")
    parser.add_argument("--name", default="")
    parser.add_argument("--body-file", default="")
    parser.add_argument("--commitish", default="")
    parser.add_argument("--prerelease", action="store_true")
    parser.add_argument("--files", nargs="*", default=[])
    parser.add_argument("--from-github-repo", default="")
    parser.add_argument("--from-github-tag", default="")
    parser.add_argument("--resolve-github-tag", action="store_true")
    parser.add_argument("--verify-public", action="store_true")
    args = parser.parse_args()

    gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
    using_github = bool(args.from_github_repo and args.from_github_tag)
    if args.resolve_github_tag:
        if not using_github:
            parser.error("--resolve-github-tag requires --from-github-repo and --from-github-tag")
        release = github_release(args.from_github_repo, args.from_github_tag, gh_token)
        print(release["tag_name"])
        return

    if not args.cnb_repo:
        parser.error("--cnb-repo is required to sync a release")
    token = os.environ.get("CNB_TOKEN", "").strip()
    if not token:
        print("CNB_TOKEN is empty; skipping CNB release sync.")
        return

    if using_github:
        release = github_release(args.from_github_repo, args.from_github_tag, gh_token)
        with tempfile.TemporaryDirectory() as tmp:
            files = []
            for asset in release["assets"]:
                if asset.get("state") != "uploaded":
                    raise SyncError("GitHub release contains an incomplete asset")
                name = asset.get("name")
                if not isinstance(name, str) or not re.fullmatch(ASSET_NAME, name):
                    raise SyncError("GitHub returned an invalid release asset name")
                dest = Path(tmp) / name
                print(f"Downloading {name} from GitHub release {release['tag_name']}...", flush=True)
                download_github_asset(args.from_github_repo, asset, gh_token, dest)
                files.append(dest)
            reconcile_release(
                token, args.cnb_repo, release["tag_name"], release.get("name"),
                release.get("body") or "", release.get("target_commitish"),
                release.get("prerelease") is True, files, verify_public=args.verify_public,
            )
        return

    if not args.tag or not args.body_file:
        parser.error("--tag and --body-file are required for a local release")
    body = Path(args.body_file).read_text(encoding="utf-8")
    files = [Path(file) for pattern in args.files for file in sorted(glob.glob(pattern)) if Path(file).is_file()]
    reconcile_release(
        token, args.cnb_repo, args.tag, args.name, body, args.commitish,
        args.prerelease, files, verify_public=args.verify_public,
    )


if __name__ == "__main__":
    try:
        main()
    except (SyncError, OSError) as error:
        sys.exit(f"CNB release sync failed: {error}")
