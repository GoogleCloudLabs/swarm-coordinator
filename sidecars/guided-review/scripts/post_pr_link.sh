#!/usr/bin/env bash
# AGENT_UNIT: Idempotently formats and posts Guided PR Review links and wave brief markers to GitHub PRs (skips cleanly when disabled or unset).
# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
set -euo pipefail

exec python3 - "$@" <<'PY'
import argparse, fnmatch, json, os, re, sys, urllib.error, urllib.parse, urllib.request
from pathlib import Path

MARKER = "<!-- guided-pr-review-link -->"
GEN_PATS = "uv.lock poetry.lock package-lock.json pnpm-lock.yaml yarn.lock cargo.lock go.sum gemfile.lock composer.lock *.min.js *.min.css *_pb2.py *.pb.go *.snap *.golden *_generated.* *.gen.go".split()
TEST_PATS = "*_test.go *.test.* *.spec.* test_*.* *_test.* conftest.py *_fixture.* *.fixture.*".split()
TEST_DIRS = set("tests test __tests__ __mocks__ fixtures __fixtures__ testdata".split())
STYLE_EXTS = set(".css .scss .sass .less .styl .svg .png .jpg .jpeg .webp .gif .ico .ttf .eot .otf".split())
SRC_EXTS = set(".go .py .js .mjs .cjs .jsx .ts .tsx .vue .svelte .rs .rb .java .kt .c .cc .cpp .h .hpp .cs .php .swift .scala .sh .bash .sql".split())

def die(msg: str) -> None:
    print(f"error: {msg}", file=sys.stderr); sys.exit(1)

def skip(reason: str) -> None:
    print(f"Guided PR Review link skipped: {reason}.", file=sys.stderr); sys.exit(0)

def classify_path(raw: str) -> str:
    parts = [s for s in re.sub(r"^(?:\./)+", "", raw.replace("\\", "/").strip()).lstrip("/").lower().split("/") if s]
    name, ext = (parts[-1] if parts else ""), Path(parts[-1]).suffix if parts else ""
    if "generated" in parts[:-1] or any(fnmatch.fnmatch(name, p) for p in GEN_PATS): return "other"
    if any(seg in TEST_DIRS for seg in parts[:-1]) or any(fnmatch.fnmatch(name, p) for p in TEST_PATS): return "test"
    if ext in STYLE_EXTS or ext.startswith(".woff"): return "style"
    return "prod" if ext in SRC_EXTS else "other"

def compute_breakdown(files: list[dict]) -> dict[str, tuple[int, int]]:
    totals = {k: [0, 0] for k in ("prod", "test", "style", "other")}
    for item in files:
        b = classify_path(str(item.get("filename") or item.get("path") or ""))
        totals[b][0] += max(0, int(item.get("additions") or 0))
        totals[b][1] += max(0, int(item.get("deletions") or 0))
    return {k: (v[0], v[1]) for k, v in totals.items()}

def redact(text: str, token: str) -> str: return text.replace(token, "[REDACTED]") if token else text
def api_request(method: str, url: str, token: str, payload: dict | None = None):
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "guided-pr-review-action"}
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    if data is not None: headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return (json.loads(raw) if raw.strip() else {}), resp.headers
    except urllib.error.HTTPError as exc:
        detail = redact(exc.read().decode("utf-8", errors="replace"), token)
        die(f"GitHub API {method} {url} failed with HTTP {exc.code}: {detail[:200]}")
    except urllib.error.URLError as exc:
        die(f"GitHub API {method} {url} error: {redact(str(exc.reason), token)}")

def api_get_paginated(start_url: str, token: str) -> list[dict]:
    origin, items, url = urllib.parse.urlparse(start_url)[:2], [], start_url
    for _ in range(50):
        if not url: break
        page, headers = api_request("GET", url, token)
        if isinstance(page, list): items.extend(page)
        url = None
        for part in (headers.get("Link") or "").split(","):
            m = re.search(r'<([^>]+)>\s*;\s*rel="next"', part)
            if m and urllib.parse.urlparse(m.group(1))[:2] == origin:
                url = m.group(1); break
    return items

def load_wave_brief_block(brief_path: str) -> str:
    p = Path(brief_path) if brief_path else None
    if not p or not p.exists(): return ""
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"warning: ignoring invalid wave_brief.json at {brief_path}: {exc}", file=sys.stderr)
        return ""
    return f"\n<!-- guided-review-bundle: {json.dumps(parsed, separators=(',', ':')).replace('-->', '--\\u003e')} -->"

def format_comment(app_url: str, repo: str, pr: str, bd: dict[str, tuple[int, int]], brief_path: str) -> str:
    review_url = f"{app_url.rstrip('/')}/review/{repo}/pull/{pr}"
    rows = "\n".join(
        f"| {lbl} | +{bd[k][0]} | -{bd[k][1]} |"
        for lbl, k in (("Production", "prod"), ("Tests", "test"), ("Styles", "style"), ("Other", "other"))
    )
    return (
        f"{MARKER}\n## Guided PR Review\n\n**[Open Guided Review]({review_url})**\n\n"
        f"| Category | Additions | Deletions |\n| --- | ---: | ---: |\n{rows}{load_wave_brief_block(brief_path)}\n"
    )

def resolve_pr_number(raw: str) -> str:
    if raw.strip(): return raw.strip()
    ev_path = os.environ.get("GITHUB_EVENT_PATH", "").strip()
    if ev_path and Path(ev_path).is_file():
        try:
            ev = json.loads(Path(ev_path).read_text(encoding="utf-8"))
            num = (ev.get("pull_request") or ev.get("issue") or {}).get("number")
            return str(num).strip() if num is not None else ""
        except (OSError, ValueError): return ""
    return ""

def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--format-only", action="store_true")
    ap.add_argument("--enabled", default=os.environ.get("GUIDED_REVIEW_ENABLED", "true"))
    ap.add_argument("--review-app-url", default=os.environ.get("REVIEW_APP_URL", ""))
    ap.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    ap.add_argument("--pr", default=os.environ.get("PR_NUMBER", ""))
    ap.add_argument("--wave-brief", default=os.environ.get("WAVE_BRIEF_PATH", ".agents/coordinator/runtime/wave_brief.json"))
    ap.add_argument("--files-json", default=os.environ.get("FILES_JSON_PATH", ""))
    ap.add_argument("--api-url", default=os.environ.get("GITHUB_API_URL", "https://api.github.com"))
    args = ap.parse_args()
    if args.enabled.strip().lower() in ("false", "0", "no", "off"): skip("enabled is false")
    if not args.review_app_url.strip(): skip("review_app_url is empty")
    app_url, repo, pr = args.review_app_url.strip().rstrip("/"), args.repo.strip(), resolve_pr_number(args.pr)
    api_url, token = (args.api_url.strip() or "https://api.github.com").rstrip("/"), os.environ.get("GITHUB_TOKEN", "").strip()
    if not re.match(r"^https?://", app_url): die("REVIEW_APP_URL must start with http:// or https://")
    if not re.match(r"^[^/\s]+/[^/\s]+$", repo) or ".." in repo.split("/"): die("GITHUB_REPOSITORY is required in <owner>/<repo> format")
    if not pr.isdigit() or int(pr) <= 0: die("PR_NUMBER is required and must be a positive integer")
    if not args.format_only and not token: die("GITHUB_TOKEN is required when posting PR comments")
    files = json.loads(Path(args.files_json).read_text(encoding="utf-8")) if args.files_json else ([] if args.format_only else api_get_paginated(f"{api_url}/repos/{repo}/pulls/{pr}/files?per_page=100", token))
    body = format_comment(app_url, repo, pr, compute_breakdown(files), args.wave_brief.strip())
    if args.format_only: sys.stdout.write(body); return
    comments = api_get_paginated(f"{api_url}/repos/{repo}/issues/{pr}/comments?per_page=100", token)
    existing = next((c for c in comments if MARKER in str(c.get("body") or "")), None)
    if existing and existing.get("id"):
        api_request("PATCH", f"{api_url}/repos/{repo}/issues/comments/{existing['id']}", token, {"body": body})
    else:
        api_request("POST", f"{api_url}/repos/{repo}/issues/{pr}/comments", token, {"body": body})

if __name__ == "__main__":
    main()
PY
