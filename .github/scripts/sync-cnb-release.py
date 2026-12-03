#!/usr/bin/env python3
"""Sync a release and its binary assets to a CNB repository via CNB OpenAPI."""

import argparse
import glob
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

CNB_API_BASE = "https://api.cnb.cool"


def api_request(token: str, method: str, url: str, body=None, headers=None, expected=(200, 201)):
    req_headers = {"Accept": "application/vnd.cnb.api+json"}
    if token:
        req_headers["Authorization"] = f"Bearer {token}"
    if headers:
        req_headers.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read().decode("utf-8")
            if resp.status not in expected:
                raise RuntimeError(f"{method} {url} -> HTTP {resp.status}: {raw}")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {url} -> HTTP {exc.code}: {err_body}") from exc


def put_file(upload_url: str, path: Path):
    size = path.stat().st_size
    with path.open("rb") as stream:
        req = urllib.request.Request(
            upload_url,
            data=stream,
            headers={
                "Content-Length": str(size),
                "Content-Type": "application/octet-stream",
            },
            method="PUT",
        )
        with urllib.request.urlopen(req, timeout=600) as resp:
            if resp.status not in (200, 201, 204):
                raise RuntimeError(f"PUT upload failed for {path.name}: HTTP {resp.status}")


def download_github_asset(url: str, gh_token: str, dest: Path):
    headers = {"User-Agent": "cnb-release-sync"}
    if gh_token:
        headers["Authorization"] = f"Bearer {gh_token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=600) as resp, dest.open("wb") as out:
        while chunk := resp.read(1 << 20):
            out.write(chunk)


def ensure_cnb_release(token: str, cnb_repo: str, tag: str, name: str, body: str, commitish: str, prerelease: bool):
    tag_q = urllib.parse.quote(tag, safe="")
    try:
        return api_request(token, "GET", f"{CNB_API_BASE}/{cnb_repo}/-/releases/tags/{tag_q}", expected=(200,))
    except RuntimeError:
        payload = {
            "tag_name": tag,
            "name": name or tag,
            "body": body or "",
            "draft": False,
            "prerelease": prerelease,
            "make_latest": "false" if prerelease else "true",
        }
        if commitish:
            payload["target_commitish"] = commitish
        return api_request(token, "POST", f"{CNB_API_BASE}/{cnb_repo}/-/releases", body=payload, expected=(201,))


def upload_assets(token: str, cnb_repo: str, release_id: str, files: list[Path]):
    for file_path in files:
        size = file_path.stat().st_size
        print(f"Uploading {file_path.name} ({size} bytes) to {cnb_repo}...", flush=True)
        meta = api_request(
            token,
            "POST",
            f"{CNB_API_BASE}/{cnb_repo}/-/releases/{release_id}/asset-upload-url",
            body={"asset_name": file_path.name, "size": size, "overwrite": True, "ttl": 0},
            expected=(201,),
        )
        put_file(meta["upload_url"], file_path)
        verify_path = urllib.parse.urlparse(meta["verify_url"]).path
        api_request(token, "POST", CNB_API_BASE + verify_path, body={}, expected=(200,))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cnb-repo", required=True)
    parser.add_argument("--tag", default="")
    parser.add_argument("--name", default="")
    parser.add_argument("--body-file", default="")
    parser.add_argument("--commitish", default="")
    parser.add_argument("--prerelease", action="store_true")
    parser.add_argument("--files", nargs="*", default=[])
    parser.add_argument("--from-github-repo", default="")
    parser.add_argument("--from-github-tag", default="")
    args = parser.parse_args()

    token = os.environ.get("CNB_TOKEN", "").strip()
    if not token:
        print("CNB_TOKEN is empty; skipping CNB release sync.")
        return

    if args.from_github_repo and args.from_github_tag:
        gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
        gh_headers = {"Accept": "application/vnd.github+json", "User-Agent": "cnb-release-sync"}
        if gh_token:
            gh_headers["Authorization"] = f"Bearer {gh_token}"
        if args.from_github_tag == "latest":
            gh_url = f"https://api.github.com/repos/{args.from_github_repo}/releases?per_page=10"
            releases = api_request("", "GET", gh_url, headers=gh_headers, expected=(200,))
            published = [r for r in releases if not r.get("draft")]
            if not published:
                raise RuntimeError("No published GitHub release found")
            gh_rel = published[0]
        else:
            tag_q = urllib.parse.quote(args.from_github_tag, safe="")
            gh_url = f"https://api.github.com/repos/{args.from_github_repo}/releases/tags/{tag_q}"
            gh_rel = api_request("", "GET", gh_url, headers=gh_headers, expected=(200,))

        tag = gh_rel["tag_name"]
        rel = ensure_cnb_release(
            token,
            args.cnb_repo,
            tag,
            gh_rel.get("name") or tag,
            gh_rel.get("body") or "",
            gh_rel.get("target_commitish") or "",
            bool(gh_rel.get("prerelease")),
        )
        with tempfile.TemporaryDirectory() as tmp:
            files = []
            for asset in gh_rel.get("assets", []):
                if asset.get("state") != "uploaded":
                    continue
                dest = Path(tmp) / asset["name"]
                print(f"Downloading {asset['name']} from GitHub release {tag}...", flush=True)
                download_github_asset(asset["browser_download_url"], gh_token, dest)
                files.append(dest)
            upload_assets(token, args.cnb_repo, rel["id"], files)
        print(f"Synced GitHub release {tag} -> https://cnb.cool/{args.cnb_repo}/-/releases/tag/{tag}")
        return

    if not args.tag:
        raise RuntimeError("--tag is required when not using --from-github-tag")

    body = Path(args.body_file).read_text(encoding="utf-8") if args.body_file else ""
    expanded: list[Path] = []
    for pattern in args.files:
        matches = sorted(glob.glob(pattern))
        expanded.extend(Path(m) for m in matches if Path(m).is_file())
    if not expanded:
        raise RuntimeError(f"No release files matched: {args.files}")

    rel = ensure_cnb_release(
        token,
        args.cnb_repo,
        args.tag,
        args.name or args.tag,
        body,
        args.commitish,
        args.prerelease or ("-" in args.tag),
    )
    upload_assets(token, args.cnb_repo, rel["id"], expanded)
    print(f"Published CNB release {args.tag} -> https://cnb.cool/{args.cnb_repo}/-/releases/tag/{args.tag}")


if __name__ == "__main__":
    main()
