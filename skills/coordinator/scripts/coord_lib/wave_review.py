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

"""`coord_cli.py wave-review`: the structured review payload for a wave preview branch.

Reads only the local git history and the files under `.agents/coordinator/runtime/`, and
never touches the network. For every changed file it reports a risk tier (`must_read`,
`skim` or `collapsed`), its `AGENT_UNIT:` header, the tickets and commits behind it, and
the acceptance checks its tests cover. It then groups the files three ways: by risk, by
ticket, and as virtual files for the project's workflow profile. Each chapter carries a
short context card. Output is deterministic: no clock values are included.

The ledger flags (`--comment`, `--approve`, `--request-fixes`, `--status`) are handled by
`coord_lib.wave_review_ledger`.
"""

from __future__ import annotations

import argparse
import ast
import codecs
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import quote, urlsplit

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_CONFIG,
    DEFAULT_RUNTIME_REL,
    DEFAULT_TICKETS_REL,
    detect_default_branch,
    discover_repo_root,
    discover_worktree_root,
    load_coordinator_config,
    parse_git_remote_url,
    parse_iso_timestamp,
)
from coord_lib.path_policy import (
    is_effective_sensitive_path,
    is_ignored_coord_diff_path,
    matches_any_pattern,
)
from coord_lib.risk_band import SOURCE_LINES_MEDIUM_MIN, _all_transition_records
from coord_lib.transitions import (
    FOCUS_EVENTS,
    MAX_FOCUS_ITEMS,
    MAX_FOCUS_NOTE_LEN,
    clean_focus_note,
    normalize_focus_path,
)
from coord_lib.wave_gate import WAVE_RECEIPTS_NAME
from coord_lib.wave_review_ledger import (
    LedgerError,
    _row_wave,
    compute_wave_review_status,
    normalize_rel_path,
    read_wave_review_rows,
    resolve_commit,
    run_ledger_action,
    wave_from_ref,
)
from coord_lib.workflow_profiles import (
    AGENT_UNIT_MARKER,
    SOURCE_SUFFIXES,
    resolve_workflow_settings,
)
from coord_lib.worktrees_gates import _read_gate_receipt_map

SCHEMA_VERSION = 1
TIER_ORDER = ("must_read", "skim", "collapsed")
TIER_TITLES = {"must_read": "Must Read", "skim": "Skim", "collapsed": "Collapsed"}
SPLIT_MIN_CHANGED_LINES = 150
MAX_PROMPTS = 6
MAX_BLOB_BYTES = 2_000_000
LARGEST_CHANGE_FLOOR = 2
LARGEST_CHANGE_REASON = "Largest production change in this review."
MAX_FOCUS_REASON_TOTAL_LEN = 240
MUST_READ_WEIGHTS = {
    "reviewer_focus": 100,
    "hotspot": 50,
    "sensitive_path": 40,
    "concurrency_path": 30,
    "state_transition": 30,
    "shared_contract": 30,
    "protected_wiring": 30,
    "large_diff": 25,
    "largest_change": 10,
}
COLLAPSE_SIGNALS = (
    "generated",
    "binary",
    "pure_rename",
    "test_file",
    "style_asset",
    "non_source",
)
TEST_HELPER_GLOBS: tuple[str, ...] = (
    "**/conftest.py",
    "**/*_fixture.*",
    "**/*.fixture.*",
    "**/fixtures/**",
    "**/__fixtures__/**",
    "**/__tests__/**",
    "**/__mocks__/**",
)
STYLE_ASSET_EXACT_SUFFIXES = frozenset(
    {
        ".css", ".scss", ".sass", ".less", ".styl",
        ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico",
        ".ttf", ".eot", ".otf",
    }
)  # fmt: skip
UI_COMPONENT_SUFFIXES = frozenset({".jsx", ".tsx", ".vue", ".svelte", ".html", ".htm", ".astro"})
JS_TS_SUFFIXES = frozenset({".js", ".mjs", ".cjs", ".ts"})
UI_DIR_SEGMENTS = frozenset(
    {
        "ui", "component", "components", "view", "views", "page", "pages",
        "panel", "panels", "modal", "modals", "frontend", "client", "web",
    }
)  # fmt: skip
LINE_BREAKDOWN_BUCKETS: tuple[str, ...] = (
    "core_logic",
    "ui_components",
    "styling_assets",
    "tests_fixtures",
)
CONCURRENCY_TOKENS = frozenset(
    {
        "lock", "locks", "locking", "mutex", "mutexes", "thread", "threads", "threading",
        "async", "asyncio", "queue", "queues", "atomic", "atomics", "concurrency",
        "concurrent", "semaphore", "semaphores", "race", "races",
        "websocket", "websockets", "socket", "sockets",
    }
)  # fmt: skip
STATE_TRANSITION_TOKENS = frozenset({"transition", "transitions", "statemachine", "fsm"})
SENSITIVE_TOKENS = frozenset(
    {
        "auth", "authn", "authz", "token", "tokens", "secret", "secrets", "credential",
        "credentials", "password", "passwords", "permission", "permissions", "acl", "rbac",
        "crypto", "sign", "signature", "session", "sessions",
    }
)  # fmt: skip
WAVE_BRIEF_NAME = "wave_brief.json"
REVIEW_BUNDLE_SCHEMA_VERSION = "1.0"
PORTABLE_GENERATED_PATTERNS: tuple[str, ...] = (
    "uv.lock",
    "poetry.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "cargo.lock",
    "go.sum",
    "gemfile.lock",
    "composer.lock",
    "*.min.js",
    "*.min.css",
    "*_pb2.py",
    "*.pb.go",
    "*.snap",
    "*.golden",
    "*_generated.*",
    "*.gen.go",
)
PORTABLE_SOURCE_SUFFIXES: frozenset[str] = frozenset(SOURCE_SUFFIXES) | frozenset(
    {
        ".go",
        ".py",
        ".js",
        ".mjs",
        ".cjs",
        ".jsx",
        ".ts",
        ".tsx",
        ".vue",
        ".svelte",
        ".rs",
        ".rb",
        ".java",
        ".kt",
        ".c",
        ".cc",
        ".cpp",
        ".h",
        ".hpp",
        ".cs",
        ".php",
        ".swift",
        ".scala",
        ".sh",
        ".bash",
        ".sql",
    }
)
PORTABLE_STATUS_MAP: dict[str, str] = {
    "A": "added",
    "M": "modified",
    "D": "removed",
    "R": "renamed",
    "C": "copied",
    "added": "added",
    "modified": "modified",
    "removed": "removed",
    "deleted": "removed",
    "renamed": "renamed",
    "copied": "copied",
}
SENSITIVE_ENV_VARS: tuple[str, ...] = (
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OAUTH_CLIENT_SECRET",
    "SESSION_SECRET",
)
_UNIT_COMMENT_PREFIXES: tuple[str, ...] = ("//", "#", "/*", "<!--", "--")
_UNIT_COMMENT_CLOSERS: tuple[str, ...] = ("*/", "-->", "--}}", "#}", '"""', "'''")
_UNIT_ROLE_SEPARATORS: tuple[str, ...] = (" | ", " — ", " -- ")
_REPO_SLUG_RE = re.compile(r"^[^/\s]+/[^/\s]+$")
_REPO_SLUG_SEG_RE = re.compile(r"^[A-Za-z0-9._-]+$")
PORTABLE_ALLOWED_SOURCES: frozenset[str] = frozenset({"wave_preview", "github", "local"})
PORTABLE_ALLOWED_TIERS: frozenset[str] = frozenset(
    {"must_read", "skim", "tests", "styles", "generated"}
)
PORTABLE_ALLOWED_SEVERITIES: frozenset[str] = frozenset({"high", "medium", "low"})
_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
_URL_CREDS_RE = re.compile(r"([a-z][a-z0-9+.-]*://)([^/\s@?#]+)@", re.IGNORECASE)
_BEARER_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}", re.IGNORECASE)
_KNOWN_TOKEN_RE = re.compile(
    r"\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}"
    r"|AIza[0-9A-Za-z_-]{15,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b"
)
_KV_SECRET_RE = re.compile(
    r"(?i)\b(token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)"
    r"(\s*[:=]\s*)([^\s,'\";]+)"
)
_FILE_URI_RE = re.compile(r"file://[^\s,'\")\]}>]+", re.IGNORECASE)
_ABS_POSIX_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_.:/-])/(?:home|Users|Volumes|usr|tmp|var|etc|opt|private|mnt|root|google)"
    r"/[^\s,'\")\]}>]+"
)
_WIN_PATH_RE = re.compile(r"(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s,'\")\]}>]+")
_RAW_EVENT_TAG_RE = re.compile(
    r"\b(?:ADV_CHANGES_NEEDED|ADV_REVIEW_CLEAN|TESTS_CHANGES_NEEDED|TESTS_APPROVED|"
    r"WEAK_TESTS|BOUNCE|REOPENED|CODE_BUG)\b"
)
_RAW_ORIGIN_PREFIX_RE = re.compile(
    r"(?:\[\s*(?:ORIGIN\s*[:=]\s*)?(?:SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)\s*\]"
    r"|\bORIGIN\s*[:=]\s*(?:SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)?\b"
    r"|^\s*(?:SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)\s*[:\-])"
)
_BOILERPLATE_ROUND_RE = re.compile(
    r"Ticket\s+#\d+\s+needed\s+\d+\s+adversarial\s+round\(s\)\s+and\s+\d+\s+bounce\(s\)"
    r"(?:;\s*re-check the fixes in [^.]*)?\."
)
_BOILERPLATE_REREAD_RE = re.compile(
    r"Re-read\s+\S+;\s+it drew extra review rounds or a wave fix comment\."
)
_TICKET_REF_RE = re.compile(r"(?<![\w&/])#(\d+)\b")
_MERGE_BRANCH_RE = re.compile(r"Merge (?:remote-tracking )?branch '([^']+)'")
_BRANCH_TICKETS_RE = re.compile(r"(\d+(?:-\d+)*)(?=-[A-Za-z]|$)")
_AC_LINE_RE = re.compile(r"^\s*(?:[-*]\s*)?(?:\[[ xX]\]\s*)?AC(\d+)\s*[:.)\-]\s*(.+?)\s*$", re.M)
_PY_AC_TEST_RE = re.compile(r"^\s*(?:async\s+)?def\s+(test_((?:ac\d+_)+)\w*)\s*\(", re.M | re.I)
_JS_AC_TEST_RE = re.compile(r"\b(?:it|test)\s*\(\s*([\"'`])((?:(?!\1).)*?\bAC\d+\b(?:(?!\1).)*)\1")
_AC_NUM_RE = re.compile(r"\bAC(\d+)\b", re.I)
_HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$")
_CAMEL_RE = re.compile(r"([a-z0-9])([A-Z])")
_CAT_FILE_NO_BODY = (b" missing", b" ambiguous", b" submodule", b" excluded", b" dangling")
_CAT_FILE_TYPES = frozenset({b"blob", b"tree", b"commit", b"tag"})


class ReviewError(Exception):
    """A request `wave-review` refuses. The message is shown to the caller as is."""


def _git(cwd: Path, *args: str, input_bytes: bytes | None = None) -> tuple[int, bytes]:
    proc = subprocess.run(
        ["git", "-C", str(cwd), "-c", "core.quotePath=false", *args],
        input=input_bytes,
        capture_output=True,
        check=False,
    )
    return proc.returncode, proc.stdout


def _git_text(cwd: Path, *args: str) -> str:
    code, out = _git(cwd, *args)
    if code != 0:
        raise ReviewError(f"git {' '.join(args[:2])} failed in {cwd}.")
    return out.decode("utf-8", errors="replace")


def _resolve_ref(git_dir: Path, ref: str, *, allow_origin: bool = True) -> tuple[str, str] | None:
    sha = resolve_commit(git_dir, ref)
    if sha:
        return ref, sha
    if allow_origin and ref != "HEAD" and not ref.startswith("origin/"):
        origin_ref = f"origin/{ref}"
        sha = resolve_commit(git_dir, origin_ref)
        if sha:
            return origin_ref, sha
    return None


def _resolve_base(git_dir: Path, cfg: dict[str, Any], explicit: str | None) -> tuple[str, str]:
    if explicit:
        found = _resolve_ref(git_dir, explicit)
        if not found:
            raise ReviewError(f"Cannot resolve base {explicit!r} to a commit.")
        return found
    names = [str(cfg.get("base_branch") or "").strip(), detect_default_branch(git_dir), "main"]
    for name in dict.fromkeys(n for n in names if n):
        found = _resolve_ref(git_dir, name)
        if found:
            return found
    raise ReviewError("Cannot resolve the base branch; pass --base.")


def _current_branch(git_dir: Path) -> str:
    code, out = _git(git_dir, "symbolic-ref", "--short", "-q", "HEAD")
    return out.decode("utf-8", errors="replace").strip() if code == 0 else ""


def _tokens(text: str) -> set[str]:
    spaced = _CAMEL_RE.sub(r"\1 \2", text)
    return {t for t in re.split(r"[^a-z0-9]+", spaced.lower()) if t}


def _is_source(path: str) -> bool:
    return PurePosixPath(path).suffix.lower() in SOURCE_SUFFIXES


def _is_style_or_asset(path: str) -> bool:
    suffix = PurePosixPath(path).suffix.lower()
    return suffix in STYLE_ASSET_EXACT_SUFFIXES or suffix.startswith(".woff")


def _is_test_path(path: str, cfg: dict[str, Any]) -> bool:
    base = [str(x) for x in (cfg.get("test_file_globs") or DEFAULT_CONFIG["test_file_globs"])]
    return matches_any_pattern(path, [*base, *TEST_HELPER_GLOBS])


def _categorize_file(entry: dict[str, Any], cfg: dict[str, Any]) -> str:
    path = entry["path"]
    if _is_test_path(path, cfg):
        return "tests_fixtures"
    if _is_style_or_asset(path) or entry.get("binary"):
        return "styling_assets"
    posix = PurePosixPath(path)
    suffix = posix.suffix.lower()
    dirs = {part.lower() for part in posix.parts[:-1]}
    if suffix in UI_COMPONENT_SUFFIXES or (
        suffix in JS_TS_SUFFIXES and bool(dirs & UI_DIR_SEGMENTS)
    ):
        return "ui_components"
    return "core_logic"


def _allocate_percentages(counts: list[int], total: int) -> list[float]:
    if total <= 0:
        return [0.0] * len(counts)
    exact_tenths = [(count * 1000.0) / total for count in counts]
    floors = [int(math.floor(val)) for val in exact_tenths]
    remainder = 1000 - sum(floors)
    order = sorted(range(len(counts)), key=lambda idx: (-(exact_tenths[idx] - floors[idx]), idx))
    for idx in order[:remainder]:
        floors[idx] += 1
    return [round(val / 10.0, 1) for val in floors]


def _build_line_breakdown(files: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    totals: dict[str, dict[str, int]] = {
        bucket: {"files": 0, "added": 0, "removed": 0, "changed_lines": 0}
        for bucket in LINE_BREAKDOWN_BUCKETS
    }
    for entry in files:
        bucket = entry["category"]
        row = totals[bucket]
        row["files"] += 1
        row["added"] += entry["added"]
        row["removed"] += entry["removed"]
        row["changed_lines"] += entry["changed_lines"]
    total_changed = sum(totals[b]["changed_lines"] for b in LINE_BREAKDOWN_BUCKETS)
    pcts = _allocate_percentages(
        [totals[b]["changed_lines"] for b in LINE_BREAKDOWN_BUCKETS],
        total_changed,
    )
    return {
        bucket: {**totals[bucket], "pct": pct}
        for bucket, pct in zip(LINE_BREAKDOWN_BUCKETS, pcts, strict=True)
    }


def _parse_numstat(raw: bytes) -> list[dict[str, Any]]:
    """Entries of `git diff --numstat -z -M`, in git's order."""
    parts = raw.decode("utf-8", errors="replace").split("\0")
    entries: list[dict[str, Any]] = []
    i = 0
    while i < len(parts):
        head = parts[i]
        i += 1
        if not head:
            continue
        added_s, removed_s, path = (head.split("\t", 2) + ["", ""])[:3]
        old_path = None
        if not path and i + 1 < len(parts):
            old_path, path = parts[i], parts[i + 1]
            i += 2
        binary = added_s == "-" or removed_s == "-"
        added = 0 if binary else int(added_s or 0)
        removed = 0 if binary else int(removed_s or 0)
        entries.append(
            {"path": path, "old_path": old_path, "added": added, "removed": removed,
             "binary": binary}
        )  # fmt: skip
    return entries


def _parse_name_status(raw: bytes) -> dict[str, str]:
    parts = raw.decode("utf-8", errors="replace").split("\0")
    status: dict[str, str] = {}
    i = 0
    while i < len(parts):
        code = parts[i]
        i += 1
        if not code:
            continue
        letter = code[:1]
        if letter in {"R", "C"}:
            path = parts[i + 1] if i + 1 < len(parts) else ""
            i += 2
        else:
            path = parts[i] if i < len(parts) else ""
            i += 1
        status[path] = letter
    return status


def _patch_path(raw: str, prefix: str) -> str | None:
    """The repo path in a patch header field (`a/x`, `b/x`, a quoted name or /dev/null)."""
    text = raw.rstrip("\t")
    if text.startswith('"') and text.endswith('"') and len(text) >= 2:
        body = text[1:-1].encode("utf-8")
        text = codecs.escape_decode(body)[0].decode("utf-8", errors="replace")
    if text == "/dev/null":
        return None
    return text[len(prefix) :] if prefix and text.startswith(prefix) else text


def _parse_patch(raw: bytes) -> dict[str, list[dict[str, Any]]]:
    """Hunks of a `-U0 --src-prefix=a/ --dst-prefix=b/` patch, keyed by repo path.

    Each file block is matched by its own header (`+++ b/<path>`, `rename to <path>`, or
    `--- a/<path>` for a deletion), never by position: a type change prints two blocks
    for one file, and their hunks are merged under that path.
    """
    by_path: dict[str, list[dict[str, Any]]] = {}
    hunks: list[dict[str, Any]] | None = None
    header: dict[str, str | None] = {}
    hunk: dict[str, Any] | None = None
    new_line = 0

    def block_path() -> str | None:
        return header.get("new") or header.get("rename") or header.get("old")

    for line in raw.decode("utf-8", errors="replace").split("\n"):
        if line.startswith("diff --git "):
            header = {}
            hunks = None
            hunk = None
            continue
        if hunks is None:
            if line.startswith("--- "):
                header["old"] = _patch_path(line[4:], "a/")
            elif line.startswith("+++ "):
                header["new"] = _patch_path(line[4:], "b/")
            elif line.startswith(("rename to ", "copy to ")):
                header["rename"] = _patch_path(line.split(" to ", 1)[1], "")
        match = _HUNK_RE.match(line)
        if match:
            path = block_path()
            if path is None:
                continue
            hunks = by_path.setdefault(path, [])
            old_start, old_count, new_start, new_count, context = match.groups()
            hunk = {
                "header": line,
                "old_start": int(old_start),
                "old_count": int(old_count) if old_count is not None else 1,
                "new_start": int(new_start),
                "new_count": int(new_count) if new_count is not None else 1,
                "context": context.strip(),
                "added_lines": [],
                "removed": 0,
                "lines": [line],
            }
            new_line = int(new_start)
            hunks.append(hunk)
            continue
        if hunk is None:
            continue
        if line.startswith("+"):
            hunk["added_lines"].append(new_line)
            hunk["lines"].append(line)
            new_line += 1
        elif line.startswith("-"):
            hunk["removed"] += 1
            hunk["lines"].append(line)
        elif line.startswith("\\"):
            hunk["lines"].append(line)
    return by_path


def _read_blobs(git_dir: Path, head_sha: str, paths: list[str]) -> dict[str, str]:
    """New-side text of each path, read with one `git cat-file --batch` call."""
    if not paths:
        return {}
    request = "".join(f"{head_sha}:{p}\n" for p in paths).encode("utf-8")
    code, out = _git(git_dir, "cat-file", "--batch", input_bytes=request)
    if code != 0:
        return {}
    texts: dict[str, str] = {}
    pos = 0
    for path in paths:
        end = out.find(b"\n", pos)
        if end < 0:
            break
        header_line = out[pos:end]
        pos = end + 1
        # Only "<oid> <type> <size>" is followed by content. "<name> missing",
        # "<name> ambiguous", "<oid> submodule" (a gitlink) and the like have none; the
        # name may hold spaces, so the suffix is checked first.
        if header_line.endswith(_CAT_FILE_NO_BODY):
            continue
        header = header_line.rsplit(b" ", 2)
        if len(header) != 3 or header[1] not in _CAT_FILE_TYPES or not header[2].isdigit():
            continue
        size = int(header[2])
        blob = out[pos : pos + size]
        pos += size + 1
        if header[1] != b"blob" or size > MAX_BLOB_BYTES or b"\0" in blob[:8000]:
            continue
        texts[path] = blob.decode("utf-8", errors="replace")
    return texts


def _parse_agent_unit(text: str | None) -> dict[str, str] | None:
    if not text:
        return None
    lines = text.splitlines()[:2]
    first = lines[0] if lines else ""
    if first.startswith("#!"):
        first = lines[1] if len(lines) > 1 else ""
    idx = first.find(AGENT_UNIT_MARKER)
    if idx < 0:
        return None
    summary = first[idx + len(AGENT_UNIT_MARKER) :].strip()
    for closer in ("*/", "-->", "--}}", "#}", '"""', "'''"):
        if summary.endswith(closer):
            summary = summary[: -len(closer)].rstrip()
    return {"summary": summary, "raw": first.strip()}


def _ticket_refs(text: str) -> list[int]:
    return sorted({int(n) for n in _TICKET_REF_RE.findall(text or "") if int(n) > 0})


def _branch_tickets(subject: str) -> list[int]:
    match = _MERGE_BRANCH_RE.search(subject or "")
    if not match:
        return []
    segment = match.group(1).rstrip("/").split("/")[-1]
    found = _BRANCH_TICKETS_RE.match(segment)
    if not found:
        return []
    return sorted({int(n) for n in found.group(1).split("-") if int(n) > 0})


def _collect_lineage(git_dir: Path, merge_base: str, head_sha: str) -> list[dict[str, Any]]:
    """Commits on the branch, oldest first, each with its tickets and files."""
    raw = _git_text(
        git_dir,
        "log",
        "--topo-order",
        "--reverse",
        "-M",
        "--name-only",
        "--format=%x1e%H%x1f%P%x1f%ct%x1f%s%x1f%b%x1f",
        f"{merge_base}..{head_sha}",
        "--",
    )
    commits: list[dict[str, Any]] = []
    for chunk in raw.split("\x1e"):
        if not chunk.strip():
            continue
        fields = chunk.split("\x1f")
        if len(fields) < 6:
            continue
        sha, parents, ctime, subject, body, rest = fields[:6]
        parent_list = parents.split()
        is_merge = len(parent_list) > 1
        own = _ticket_refs(f"{subject}\n{body}")
        if is_merge:
            own = sorted(set(own) | set(_branch_tickets(subject)))
        commits.append(
            {
                "sha": sha,
                "parents": parent_list,
                "subject": subject.strip(),
                "body": body,
                "ctime": int(ctime or 0),
                "is_merge": is_merge,
                "own_tickets": own,
                "tickets": list(own),
                "files": sorted({f.strip() for f in rest.splitlines() if f.strip()}),
            }
        )
    by_sha = {c["sha"]: c for c in commits}

    def reach(start: str) -> set[str]:
        seen: set[str] = set()
        stack = [start]
        while stack:
            cur = stack.pop()
            if cur in seen or cur not in by_sha:
                continue
            seen.add(cur)
            stack.extend(by_sha[cur]["parents"])
        return seen

    for merge in commits:
        if not merge["is_merge"] or not merge["tickets"]:
            continue
        mainline = reach(merge["parents"][0])
        for side in merge["parents"][1:]:
            for sha in reach(side) - mainline:
                member = by_sha[sha]
                if not member["tickets"]:
                    member["tickets"] = list(merge["tickets"])
    return commits


def _ticket_history(records: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    """Per ticket: adversarial rounds, bounces and the findings since the last REOPENED."""
    history: dict[int, dict[str, Any]] = {}
    for rec in records:
        try:
            issue = int(rec.get("issue") or 0)
        except (TypeError, ValueError):
            continue
        if issue <= 0:
            continue
        event = str(rec.get("event") or "").upper()
        entry = history.setdefault(
            issue, {"rounds": set(), "unnumbered": 0, "bounces": 0, "findings": []}
        )
        if event == "REOPENED":
            history[issue] = {"rounds": set(), "unnumbered": 0, "bounces": 0, "findings": []}
            continue
        if event in {"ADV_CHANGES_NEEDED", "ADV_REVIEW_CLEAN"}:
            rnd = rec.get("round")
            if isinstance(rnd, int) and not isinstance(rnd, bool) and rnd > 0:
                entry["rounds"].add(rnd)
            else:
                entry["unnumbered"] += 1
        if event == "BOUNCE":
            entry["bounces"] += 1
        if event in {"ADV_CHANGES_NEEDED", "BOUNCE"}:
            entry["findings"].append(rec)
    out: dict[int, dict[str, Any]] = {}
    for issue, entry in history.items():
        rounds = max(max(entry["rounds"]), len(entry["rounds"])) if entry["rounds"] else 0
        rounds = rounds or entry["unnumbered"]
        has_code_bug = any(
            str(rec.get("origin") or "").upper() == "CODE_BUG" for rec in entry["findings"]
        )
        out[issue] = {
            "rounds": rounds,
            "bounces": entry["bounces"],
            "findings": entry["findings"],
            "hotspot": has_code_bug,
        }
    return out


def _epoch(ts: Any) -> int | None:
    try:
        stamp = parse_iso_timestamp(str(ts or "") or None)
    except ValueError:
        return None
    return int(stamp.timestamp()) if stamp else None


def _same_commit_oid(a: str, b: str) -> bool:
    la = str(a or "").strip().lower()
    lb = str(b or "").strip().lower()
    return len(la) >= 7 and len(lb) >= 7 and (la.startswith(lb) or lb.startswith(la))


def format_focus_reason(
    note: str,
    *,
    line: int | None = None,
    prior_commit: str | None = None,
) -> str:
    """Clean, length-cap, and format one reviewer focus sentence."""
    cleaned = clean_focus_note(note, max_len=MAX_FOCUS_NOTE_LEN)
    sanitized = _sanitize_finding_text(cleaned)
    body = clean_focus_note(sanitized or cleaned, max_len=MAX_FOCUS_NOTE_LEN)
    if not body:
        return ""
    prefix = (
        f"Line {line}: "
        if isinstance(line, int) and not isinstance(line, bool) and line > 0
        else ""
    )
    short_commit = str(prior_commit or "").strip()
    suffix = f" (written for {short_commit[:7]})" if short_commit else ""
    budget = MAX_FOCUS_REASON_TOTAL_LEN - len(prefix) - len(suffix)
    if budget > 0 and len(body) > budget:
        body = clean_focus_note(body, max_len=budget)
    return f"{prefix}{body}{suffix}"


def _extract_stored_focus_items(raw_focus: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_focus, list):
        return []
    items: list[dict[str, Any]] = []
    for raw in raw_focus:
        if len(items) >= MAX_FOCUS_ITEMS:
            break
        if not isinstance(raw, dict):
            continue
        path = normalize_focus_path(raw.get("path") or raw.get("file"))
        raw_line = raw.get("line")
        if not path or isinstance(raw_line, bool) or not isinstance(raw_line, int) or raw_line <= 0:
            continue
        note = clean_focus_note(raw.get("note") or raw.get("why") or raw.get("text"))
        if not note:
            continue
        items.append({"path": path, "line": raw_line, "note": note})
    return items


def _index_reviewer_focus(
    focus_items: Sequence[dict[str, Any]] | None,
    prior_commit: str | None = None,
) -> dict[str, tuple[int, list[str]]]:
    """Map normalized repo path -> (first_rank_idx, [formatted_focus_reasons])."""
    indexed: dict[str, tuple[int, list[str]]] = {}
    if not focus_items:
        return indexed
    rank_idx = 0
    for item in focus_items[:MAX_FOCUS_ITEMS]:
        if not isinstance(item, dict):
            continue
        path = normalize_focus_path(item.get("path") or item.get("file"))
        if not path:
            continue
        raw_line = item.get("line")
        line_val = (
            raw_line
            if isinstance(raw_line, int) and not isinstance(raw_line, bool) and raw_line > 0
            else None
        )
        reason = format_focus_reason(
            str(item.get("note") or item.get("why") or item.get("text") or ""),
            line=line_val,
            prior_commit=prior_commit,
        )
        if not reason:
            continue
        if path not in indexed:
            indexed[path] = (rank_idx, [reason])
            rank_idx += 1
        elif reason not in indexed[path][1]:
            indexed[path][1].append(reason)
    return indexed


def _select_transition_reviewer_focus(
    records: list[dict[str, Any]],
    *,
    git_dir: Path,
    merge_base: str,
    head_sha: str,
    commits: list[dict[str, Any]],
    all_tickets: set[int],
) -> tuple[list[dict[str, Any]], str | None]:
    """Select the newest head-commit adversarial review, or newest prior-commit review."""
    by_issue: dict[int, list[tuple[int, dict[str, Any]]]] = {}
    for idx, rec in enumerate(records):
        try:
            issue = int(rec.get("issue") or 0)
        except (TypeError, ValueError):
            continue
        if issue <= 0:
            continue
        event = str(rec.get("event") or "").strip().upper()
        if event == "REOPENED":
            by_issue[issue] = []
            continue
        if event in FOCUS_EVENTS:
            by_issue.setdefault(issue, []).append((idx, rec))

    active: list[tuple[int, int, dict[str, Any]]] = []
    for issue, rows in by_issue.items():
        for idx, rec in rows:
            active.append((idx, issue, rec))
    active.sort(key=lambda item: item[0])

    branch_shas = [str(c.get("sha") or "").lower() for c in commits if c.get("sha")]
    ancestor_cache: dict[str, bool] = {}

    def _is_merge_base_ancestor(sha: str) -> bool:
        key = sha.lower()
        if key not in ancestor_cache:
            code, _ = _git(git_dir, "merge-base", "--is-ancestor", key, merge_base)
            ancestor_cache[key] = code == 0
        return ancestor_cache[key]

    head_matches: list[tuple[int, dict[str, Any]]] = []
    prior_matches: list[tuple[int, dict[str, Any]]] = []
    for idx, issue, rec in active:
        rec_head = str(rec.get("head_oid") or "").strip().lower()
        if _same_commit_oid(rec_head, head_sha):
            head_matches.append((idx, rec))
            continue
        if rec_head and _is_merge_base_ancestor(rec_head):
            continue
        in_branch = bool(rec_head) and any(_same_commit_oid(rec_head, sha) for sha in branch_shas)
        if in_branch or issue in all_tickets:
            prior_matches.append((idx, rec))

    if head_matches:
        _idx, chosen = head_matches[-1]
        return _extract_stored_focus_items(chosen.get("focus")), None
    if prior_matches:
        _idx, chosen = prior_matches[-1]
        rec_head = str(chosen.get("head_oid") or "").strip()
        prior_label = rec_head[:7] if len(rec_head) >= 7 else "prior commit"
        return _extract_stored_focus_items(chosen.get("focus")), prior_label
    return [], None


def _is_floor_production_entry(entry: dict[str, Any], cfg: dict[str, Any]) -> bool:
    """True for changed plain production source files eligible for the 2-file floor."""
    path = entry["path"]
    if entry.get("binary") or int(entry.get("changed_lines") or 0) <= 0:
        return False
    if not _is_source(path):
        return False
    if _is_test_path(path, cfg) or _is_style_or_asset(path):
        return False
    raw_generated = cfg.get("generated_file_globs")
    generated = [str(x) for x in raw_generated] if isinstance(raw_generated, list) else []
    if generated and matches_any_pattern(path, generated):
        return False
    return True


def _apply_largest_change_floor(files: list[dict[str, Any]], cfg: dict[str, Any]) -> None:
    """Ensure at least 2 changed production source files are must_read when available."""
    prod_must_read = sum(
        1 for e in files if e["tier"] == "must_read" and _is_floor_production_entry(e, cfg)
    )
    if prod_must_read >= LARGEST_CHANGE_FLOOR:
        return
    needed = LARGEST_CHANGE_FLOOR - prod_must_read
    candidates = [
        e for e in files if e["tier"] != "must_read" and _is_floor_production_entry(e, cfg)
    ]
    candidates.sort(key=lambda e: (-e["changed_lines"], e["path"]))
    for cand in candidates[:needed]:
        cand["tier"] = "must_read"
        cand["risk_signals"] = [
            "largest_change",
            *[s for s in cand["risk_signals"] if s != "largest_change"],
        ]
        cand["risk_reasons"] = [LARGEST_CHANGE_REASON]
        cand["risk_score"] = (
            MUST_READ_WEIGHTS["largest_change"] + min(cand["changed_lines"], 500) // 10
        )
        cand["_floor_only"] = True


def _classify(
    entry: dict[str, Any],
    cfg: dict[str, Any],
    wiring: list[str],
    hotspot: bool,
    *,
    focus_reasons: list[str] | None = None,
) -> tuple[str, list[str], list[str], int]:
    """(tier, signals, reasons, risk score) for one changed file.

    Test files, test fixtures, and pure stylesheet/asset files stay Collapsed unless
    renamed from a production sensitive, wiring, contract, or concurrency file.
    """
    path = entry["path"]
    old = entry.get("old_path")
    raw_generated = cfg.get("generated_file_globs")
    generated = [str(x) for x in raw_generated] if isinstance(raw_generated, list) else []
    contracts = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    is_test = _is_test_path(path, cfg)
    is_style_asset = _is_style_or_asset(path)
    is_generated = bool(generated) and matches_any_pattern(path, generated)
    is_source = _is_source(path)
    plain = not is_test and not is_generated and not is_style_asset
    old_plain = (
        bool(old)
        and not _is_test_path(old, cfg)
        and not _is_style_or_asset(old)
        and not (bool(generated) and matches_any_pattern(old, generated))
    )
    changed = entry["added"] + entry["removed"]

    def hit(check: Any) -> bool:
        return (plain and bool(check(path))) or (old_plain and bool(check(old)))

    signals: list[str] = []
    reasons: list[str] = []
    if plain and focus_reasons:
        signals.append("reviewer_focus")
        reasons.extend(focus_reasons)
    if hotspot and plain and is_source:
        signals.append("hotspot")
        reasons.append("Had a verified code bug fix or wave fix comment.")
    if hit(lambda p: is_effective_sensitive_path(p, cfg)):
        signals.append("sensitive_path")
        reasons.append("Matches a sensitive path (auth, secrets, CI, schema or lockfile).")
    if hit(lambda p: _is_source(p) and bool(_tokens(p) & CONCURRENCY_TOKENS)):
        signals.append("concurrency_path")
        reasons.append("Path names locking, threads, queues, sockets or async code.")
    if hit(lambda p: _is_source(p) and bool(_tokens(p) & STATE_TRANSITION_TOKENS)):
        signals.append("state_transition")
        reasons.append("Path names state transition or state machine logic.")
    if contracts and hit(lambda p: matches_any_pattern(p, contracts)):
        signals.append("shared_contract")
        reasons.append("Matches shared_contract_patterns: other code depends on it.")
    if wiring and hit(lambda p: matches_any_pattern(p, wiring)):
        signals.append("protected_wiring")
        reasons.append("Listed in protected_wiring_files.")
    if plain and is_source and changed >= SOURCE_LINES_MEDIUM_MIN:
        signals.append("large_diff")
        reasons.append(f"{changed} changed lines (>= {SOURCE_LINES_MEDIUM_MIN}).")
    must = [s for s in signals if s in MUST_READ_WEIGHTS]
    if is_generated:
        signals.append("generated")
    if entry["binary"]:
        signals.append("binary")
    if entry["status"] == "R" and changed == 0:
        signals.append("pure_rename")
    if is_test:
        signals.append("test_file")
    if is_style_asset:
        signals.append("style_asset")
    if not is_source:
        signals.append("non_source")
    score = sum(MUST_READ_WEIGHTS[s] for s in must) + min(changed, 500) // 10
    if must:
        return "must_read", signals, reasons, score
    collapse = [s for s in signals if s in COLLAPSE_SIGNALS]
    if collapse:
        return "collapsed", signals, [f"Collapsed: {', '.join(collapse)}."], score
    return "skim", signals, ["Production code with no high-risk signal."], score


def _ac_tests(path: str, text: str | None) -> dict[int, list[dict[str, str]]]:
    found: dict[int, list[dict[str, str]]] = {}
    if not text:
        return found
    for match in _PY_AC_TEST_RE.finditer(text):
        for num in re.findall(r"ac(\d+)", match.group(2), re.I):
            found.setdefault(int(num), []).append({"file": path, "name": match.group(1)})
    for match in _JS_AC_TEST_RE.finditer(text):
        name = match.group(2)
        for num in sorted({int(n) for n in _AC_NUM_RE.findall(name)}):
            found.setdefault(num, []).append({"file": path, "name": name})
    return found


def _local_ticket_texts(repo_root: Path) -> dict[int, str]:
    folder = repo_root / DEFAULT_TICKETS_REL
    texts: dict[int, str] = {}
    if not folder.is_dir():
        return texts
    for md in sorted(folder.glob("*.md")):
        lead = re.match(r"(\d+)", md.name)
        if not lead:
            continue
        try:
            texts[int(lead.group(1))] = md.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
    return texts


def _text_from_test(mapped: list[tuple[str, str]]) -> str:
    """A readable AC description taken from the first mapped test's name."""
    if not mapped:
        return ""
    name = mapped[0][1]
    if re.match(r"test_ac\d+", name, re.I):
        return re.sub(r"(?i)^test_(?:ac\d+_)+", "", name).replace("_", " ").strip()
    return re.sub(r"(?i)^\s*(?:AC\d+[\s,/&+]*)+[:.)\-]?\s*", "", name).strip()


def _wave_receipt_summary(repo_root: Path, head_ref: str, head_sha: str) -> dict[str, Any] | None:
    path = repo_root / DEFAULT_RUNTIME_REL / WAVE_RECEIPTS_NAME
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    rows = []
    for line in lines:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    branch = head_ref[len("origin/") :] if head_ref.startswith("origin/") else head_ref
    pick = next((r for r in reversed(rows) if r.get("head_oid") == head_sha), None)
    stale = False
    if pick is None:
        pick = next((r for r in reversed(rows) if r.get("branch") == branch), None)
        stale = True
    if pick is None:
        return None
    return {
        "passed": pick.get("passed") is True,
        "head_oid": str(pick.get("head_oid") or ""),
        "branch": str(pick.get("branch") or ""),
        "ts": str(pick.get("ts") or ""),
        "exit_code": pick.get("exit_code"),
        "timed_out": pick.get("timed_out") is True,
        "duration_seconds": pick.get("duration_seconds"),
        "stale": stale,
    }


def _build_acceptance(
    repo_root: Path,
    files: list[dict[str, Any]],
    texts: dict[str, str],
    commits: list[dict[str, Any]],
    head_ref: str,
    head_sha: str,
) -> dict[str, Any]:
    receipt_map = cli_attr("_read_gate_receipt_map", _read_gate_receipt_map)(repo_root)
    gate = receipt_map.get(head_sha)
    gate_receipt = (
        {"passed": True, "head_oid": head_sha, "ts": gate.get("ts"), "issue": gate.get("issue")}
        if gate
        else None
    )
    wave = _wave_receipt_summary(repo_root, head_ref, head_sha)
    verified = gate_receipt is not None or bool(wave and wave["passed"] and not wave["stale"])
    tests: dict[int, dict[int, list[dict[str, str]]]] = {}
    for entry in files:
        if "test_file" not in entry["risk_signals"]:
            continue
        for num, found in _ac_tests(entry["path"], texts.get(entry["path"])).items():
            for ticket in entry["tickets"]:
                tests.setdefault(ticket, {}).setdefault(num, []).extend(found)
    notes: dict[int, dict[int, str]] = {}
    sources: list[tuple[list[int], str]] = [
        (c["tickets"], f"{c['subject']}\n{c['body']}") for c in commits
    ]
    tickets_in_diff = sorted({t for e in files for t in e["tickets"]})
    local = _local_ticket_texts(repo_root)
    sources += [([t], local[t]) for t in tickets_in_diff if t in local]
    for ticket_list, text in sources:
        for num, desc in _AC_LINE_RE.findall(text or ""):
            for ticket in ticket_list:
                notes.setdefault(ticket, {}).setdefault(int(num), desc.strip())
    by_ticket: dict[str, list[dict[str, Any]]] = {}
    for ticket in tickets_in_diff:
        nums = sorted(set(tests.get(ticket, {})) | set(notes.get(ticket, {})))
        rows = []
        for num in nums:
            mapped = sorted({(t["file"], t["name"]) for t in tests.get(ticket, {}).get(num, [])})
            status = "unmapped"
            if mapped:
                status = "verified" if verified else "mapped_unverified"
            rows.append(
                {
                    "id": f"AC{num}",
                    "text": notes.get(ticket, {}).get(num) or _text_from_test(mapped),
                    "tests": [{"file": f, "name": n} for f, n in mapped],
                    "status": status,
                }
            )
        if rows:
            by_ticket[str(ticket)] = rows
    return {"tickets": by_ticket, "verify_wave": wave, "gate_receipt": gate_receipt}


def _python_symbols(text: str) -> list[tuple[str, str, int, int]]:
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return []
    symbols = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            start = min([node.lineno, *(d.lineno for d in node.decorator_list)])
            kind = "class" if isinstance(node, ast.ClassDef) else "function"
            symbols.append((node.name, kind, start, node.end_lineno or node.lineno))
    return symbols


def _section_score(symbol: str, changed: int) -> int:
    bonus = 50 if _tokens(symbol) & (SENSITIVE_TOKENS | CONCURRENCY_TOKENS) else 0
    return changed + bonus


def _split_sections(entry: dict[str, Any], text: str | None) -> list[dict[str, Any]]:
    hunks = entry["hunks"]
    symbols = _python_symbols(text) if text and entry["path"].endswith(".py") else []
    groups: dict[str, dict[str, Any]] = {}

    def group(name: str, kind: str, start: int, end: int) -> dict[str, Any]:
        return groups.setdefault(
            name,
            {"symbol": name, "kind": kind, "start_line": start, "end_line": end,
             "changed_lines": 0, "hunks": set()},
        )  # fmt: skip

    for idx, hunk in enumerate(hunks):
        if symbols:

            def owner(line: int) -> tuple[str, str, int, int]:
                for sym in symbols:
                    if sym[2] <= line <= sym[3]:
                        return sym
                return ("<module>", "module", line, line)

            for line in hunk["added_lines"]:
                name, kind, start, end = owner(line)
                sec = group(name, kind, start, end)
                if name == "<module>":
                    sec["start_line"] = min(sec["start_line"], line)
                    sec["end_line"] = max(sec["end_line"], line)
                sec["changed_lines"] += 1
                sec["hunks"].add(idx)
            if hunk["removed"]:
                anchor = max(hunk["new_start"], 1)
                name, kind, start, end = owner(anchor)
                sec = group(name, kind, start, end)
                sec["changed_lines"] += hunk["removed"]
                sec["hunks"].add(idx)
        else:
            name = hunk["context"] or f"hunk@{hunk['new_start']}"
            end = hunk["new_start"] + max(hunk["new_count"], 1) - 1
            sec = group(name, "hunk", hunk["new_start"], end)
            sec["start_line"] = min(sec["start_line"], hunk["new_start"])
            sec["end_line"] = max(sec["end_line"], end)
            sec["changed_lines"] += len(hunk["added_lines"]) + hunk["removed"]
            sec["hunks"].add(idx)
    sections = []
    for sec in groups.values():
        sec["hunks"] = len(sec["hunks"])
        sec["risk_score"] = _section_score(sec["symbol"], sec["changed_lines"])
        sections.append(sec)
    sections.sort(key=lambda s: (-s["risk_score"], s["start_line"], s["symbol"]))
    return sections


def _unit_lines(entry: dict[str, Any]) -> list[str]:
    stats = f"[{entry['status']}] +{entry['added']}/-{entry['removed']}"
    head = f"=== AGENT_UNIT {entry['path']} {stats} ==="
    body: list[str] = []
    if entry["binary"]:
        body.append("(binary file)")
    elif not entry["hunks"]:
        body.append(
            f"(renamed from {entry['old_path']})" if entry["old_path"] else "(no text change)"
        )
    for hunk in entry["hunks"]:
        for line in hunk["lines"]:
            body.extend(line.splitlines() or [""])
    return [head, *body]


def _file_sort_key(entry: dict[str, Any], rank: dict[str, int]) -> tuple[Any, ...]:
    floor_only = bool(entry.get("_floor_only"))
    return (
        rank[entry["tier"]],
        int(entry.get("_focus_order", 999)),
        1 if floor_only else 0,
        -int(entry["changed_lines"]) if floor_only else 0,
        -int(entry["risk_score"]),
        entry["path"],
    )


def _virtual_files(
    files: list[dict[str, Any]], texts: dict[str, str], profile: str
) -> list[dict[str, Any]]:
    rank = {t: i for i, t in enumerate(TIER_ORDER)}
    if profile == "agent_optimized":
        dirs: dict[str, list[dict[str, Any]]] = {}
        for entry in files:
            parent = PurePosixPath(entry["path"]).parent.as_posix()
            dirs.setdefault(parent or ".", []).append(entry)
        sortable_out: list[tuple[tuple[Any, ...], dict[str, Any]]] = []
        for directory, units in dirs.items():
            units = sorted(
                units,
                key=lambda e: (
                    int(e.get("_focus_order", 999)),
                    1 if e.get("_floor_only") else 0,
                    e["path"],
                ),
            )
            content: list[str] = []
            bounds = []
            for unit in units:
                lines = _unit_lines(unit)
                start = len(content) + 1
                content.extend(lines)
                bounds.append(
                    {"path": unit["path"], "start_line": start, "end_line": len(content),
                     "agent_unit": unit["agent_unit"], "tier": unit["tier"],
                     "status": unit["status"], "changed_lines": unit["changed_lines"]}
                )  # fmt: skip
            best = min(units, key=lambda e: rank[e["tier"]])["tier"]
            min_focus = min(int(e.get("_focus_order", 999)) for e in units)
            min_floor = min(0 if not e.get("_floor_only") else 1 for e in units)
            sortable_out.append(
                (
                    (rank[best], min_focus, min_floor, directory),
                    {"id": f"vf:{directory}", "directory": directory, "tier": best,
                     "total_lines": len(content), "content": "\n".join(content) + "\n",
                     "boundaries": bounds},
                )
            )  # fmt: skip
        sortable_out.sort(key=lambda pair: pair[0])
        return [item for _, item in sortable_out]
    out = []
    for entry in sorted(files, key=lambda e: _file_sort_key(e, rank)):
        split = entry["changed_lines"] > SPLIT_MIN_CHANGED_LINES and bool(entry["hunks"])
        if split:
            sections = _split_sections(entry, texts.get(entry["path"]))
        else:
            starts = [h["new_start"] for h in entry["hunks"]] or [1]
            ends = [h["new_start"] + max(h["new_count"], 1) - 1 for h in entry["hunks"]] or [1]
            sections = [
                {"symbol": entry["path"], "kind": "file", "start_line": min(starts),
                 "end_line": max(ends), "changed_lines": entry["changed_lines"],
                 "hunks": len(entry["hunks"]), "risk_score": entry["risk_score"]}
            ]  # fmt: skip
        out.append(
            {"path": entry["path"], "tier": entry["tier"], "changed_lines": entry["changed_lines"],
             "split": split, "sections": sections}
        )  # fmt: skip
    return out


def _sanitize_finding_text(raw: str) -> str:
    text = str(raw or "")
    text = _BOILERPLATE_ROUND_RE.sub("", text)
    text = _BOILERPLATE_REREAD_RE.sub("", text)
    text = _RAW_ORIGIN_PREFIX_RE.sub("", text)
    text = _RAW_EVENT_TAG_RE.sub("", text)
    text = re.sub(r"\[\s*\]|\(\s*\)", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"^[\s:;,\-–—]+", "", text).strip()
    text = _RAW_ORIGIN_PREFIX_RE.sub("", text)
    return re.sub(r"^[\s:;,\-–—]+", "", text).strip()


def _finding_dedup_key(clean_text: str, origin: str) -> tuple[str, str]:
    norm = re.sub(r"[^a-z0-9]+", " ", clean_text.lower()).strip()
    return (norm, origin.strip().upper())


def _load_wave_brief(repo_root: Path, head_sha: str, wave: int | None) -> dict[str, Any] | None:
    path = repo_root / DEFAULT_RUNTIME_REL / WAVE_BRIEF_NAME
    try:
        text = path.read_text(encoding="utf-8")
        raw = json.loads(text)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    raw_sha = str(raw.get("head_sha") or raw.get("head_oid") or raw.get("head") or "").strip()
    if not raw_sha or raw_sha.lower() != head_sha.lower():
        return None
    raw_wave = raw.get("wave")
    brief_wave: int | None = None
    if raw_wave is not None and not isinstance(raw_wave, bool):
        try:
            brief_wave = int(raw_wave)
        except (TypeError, ValueError):
            return None
        if wave is not None and brief_wave != wave:
            return None

    def str_list(key: str) -> list[str]:
        val = raw.get(key)
        if not isinstance(val, list):
            return []
        return [item.strip() for item in val if isinstance(item, str) and item.strip()]

    file_summaries: dict[str, dict[str, str]] = {}
    raw_fs = raw.get("file_summaries")
    if isinstance(raw_fs, dict):
        for k, v in raw_fs.items():
            norm_path = normalize_rel_path(k)
            if not norm_path:
                continue
            if isinstance(v, dict):
                summary = str(v.get("summary") or "").strip()
                why = str(v.get("why_flagged") or "").strip()
            elif isinstance(v, str):
                summary, why = v.strip(), ""
            else:
                continue
            if summary or why:
                file_summaries[norm_path] = {"summary": summary, "why_flagged": why}

    return {
        "head_sha": head_sha,
        "wave": wave if wave is not None else brief_wave,
        "executive_summary": str(raw.get("executive_summary") or "").strip(),
        "human_judgment_callouts": str_list("human_judgment_callouts"),
        "preview_walkthrough": str_list("preview_walkthrough"),
        "file_summaries": file_summaries,
    }


def _context_card(
    scope_files: list[dict[str, Any]],
    scope_tickets: list[int],
    history: dict[int, dict[str, Any]],
    commits: list[dict[str, Any]],
    acceptance: dict[str, Any],
    head_sha: str,
) -> dict[str, Any]:
    what: list[str] = []
    if scope_files:
        added = sum(e["added"] for e in scope_files)
        removed = sum(e["removed"] for e in scope_files)
        dirs = sorted({PurePosixPath(e["path"]).parent.as_posix() for e in scope_files})
        shown = ", ".join(dirs[:5]) + (f" (+{len(dirs) - 5} more)" if len(dirs) > 5 else "")
        what.append(f"{len(scope_files)} file(s), +{added}/-{removed} lines in {shown}.")
        units = [e for e in scope_files if e["agent_unit"] and e["agent_unit"]["summary"]]
        what += [f"{e['path']}: {e['agent_unit']['summary']}" for e in units[:5]]
    bugs_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for ticket in scope_tickets:
        info = history.get(ticket)
        if not info:
            continue
        mine = [c for c in commits if ticket in c["tickets"] and not c["is_merge"]]
        for rec in info["findings"]:
            since = _epoch(rec.get("ts"))
            fixes = [c for c in mine if since is not None and c["ctime"] >= since]
            origin = str(rec.get("origin") or "").upper()
            clean = _sanitize_finding_text(str(rec.get("reason") or ""))
            if not clean:
                continue
            key = _finding_dedup_key(clean, origin)
            fix_entries = [{"sha": c["sha"], "subject": c["subject"]} for c in fixes]
            existing = bugs_by_key.get(key)
            if existing is None:
                bugs_by_key[key] = {
                    "ticket": ticket,
                    "tickets": [ticket],
                    "event": str(rec.get("event") or "").upper(),
                    "round": rec.get("round"),
                    "origin": origin,
                    "summary": clean,
                    "reason": clean,
                    "fix_commits": fix_entries,
                }
            else:
                if ticket not in existing["tickets"]:
                    existing["tickets"].append(ticket)
                    existing["tickets"].sort()
                    existing["ticket"] = existing["tickets"][0]
                seen_shas = {fc["sha"] for fc in existing["fix_commits"]}
                for fc in fix_entries:
                    if fc["sha"] not in seen_shas:
                        seen_shas.add(fc["sha"])
                        existing["fix_commits"].append(fc)
    bugs = list(bugs_by_key.values())
    prompts: list[str] = []
    for bug in bugs:
        if bug["origin"] != "CODE_BUG" and not bug["fix_commits"]:
            continue
        ticket_label = ", ".join(f"#{t}" for t in bug["tickets"])
        shas = sorted({c["sha"][:7] for c in bug["fix_commits"]})
        where = f" in {', '.join(shas)}" if shas else ""
        prompts.append(f"Verify {ticket_label} fix{where}: {bug['summary']}")
    for entry in scope_files:
        sig = entry["risk_signals"]
        path = entry["path"]
        if "reviewer_focus" in sig and entry.get("risk_reasons"):
            prompts.append(f"{path}: {entry['risk_reasons'][0]}")
        elif "sensitive_path" in sig:
            prompts.append(f"Confirm {path} does not widen access to secrets, auth or permissions.")
        elif "concurrency_path" in sig:
            prompts.append(f"Check lock ordering and shared state in {path}.")
        elif "state_transition" in sig:
            prompts.append(f"Verify state transitions and edge cases in {path}.")
        elif "shared_contract" in sig:
            prompts.append(f"Check that everything depending on {path} still matches it.")
        elif "protected_wiring" in sig:
            prompts.append(f"{path} is protected wiring; confirm the ticket needed this edit.")
        elif "large_diff" in sig:
            prompts.append(f"{path} changed {entry['changed_lines']} lines; read it by section.")
        elif "hotspot" in sig:
            prompts.append(f"Verify the fix in {path} handles edge cases cleanly.")
        elif "largest_change" in sig:
            prompts.append(f"Review {path}: {LARGEST_CHANGE_REASON}")
    for ticket in scope_tickets:
        for ac in acceptance["tickets"].get(str(ticket), []):
            if ac["status"] == "unmapped":
                prompts.append(f"{ac['id']} of #{ticket} has no mapped test; check it by hand.")
    wave = acceptance.get("verify_wave")
    if scope_files and not (wave and wave["passed"] and not wave["stale"]):
        prompts.append(f"No passing verify-wave receipt for head {head_sha[:7]}.")
    return {
        "what_changed": what,
        "bugs_already_caught_by_swarm": bugs,
        "human_check_prompts": list(dict.fromkeys(p for p in prompts if p))[:MAX_PROMPTS],
    }


def normalize_guided_review_url(raw: Any) -> str | None:
    """Validate and normalize optional guided_review_url (http/https, no creds, no trailing '/')."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or any(ch.isspace() or ord(ch) < 32 for ch in text):
        return None
    try:
        parsed = urlsplit(text)
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"}:
        return None
    if not parsed.netloc or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return None
    clean_path = parsed.path.rstrip("/")
    return f"{scheme}://{parsed.netloc}{clean_path}"


def _is_valid_repo_slug(slug: str) -> bool:
    if not _REPO_SLUG_RE.match(slug):
        return False
    owner, repo = slug.split("/", 1)
    for part in (owner, repo):
        if not part or part in {".", ".."} or ".." in part or not _REPO_SLUG_SEG_RE.match(part):
            return False
    return True


def build_guided_review_pr_url(
    guided_review_url: Any, repo_slug: str, pr_number: int
) -> str | None:
    """Build `<guided_review_url>/review/<owner>/<repo>/pull/<pr_number>` or None on bad input."""
    base = normalize_guided_review_url(guided_review_url)
    if not base:
        return None
    slug = str(repo_slug or "").strip()
    if not _is_valid_repo_slug(slug):
        return None
    owner, repo = slug.split("/", 1)
    if not isinstance(pr_number, int) or isinstance(pr_number, bool) or pr_number <= 0:
        return None
    return f"{base}/review/{quote(owner, safe='')}/{quote(repo, safe='')}/pull/{pr_number}"


def _safe_repo_rel_path(raw: Any) -> str:
    """Normalize a repo-relative POSIX path preserving leading dots; reject absolute/traversal."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip().replace("\\", "/")
    if not text or any(ord(ch) < 32 for ch in text):
        return ""
    if text.startswith("/") or re.match(r"^[A-Za-z]:", text):
        return ""
    while text.startswith("./"):
        text = text.removeprefix("./")
    if not text or text.startswith("/"):
        return ""
    parts = [seg for seg in text.split("/") if seg]
    if not parts or any(seg in {".", ".."} for seg in parts):
        return ""
    return "/".join(parts)


def _parse_agent_unit_parts(text: str | None) -> tuple[str, str]:
    """Extract (unit, role) from an AGENT_UNIT comment on line 1 (or line 2 after #!)."""
    if not text:
        return "", ""
    clean = text.removeprefix("\ufeff")
    lines = clean.splitlines()[:2]
    target = lines[0] if lines else ""
    if target.startswith("#!"):
        target = lines[1] if len(lines) > 1 else ""
    trimmed = target.strip()
    if not any(trimmed.startswith(prefix) for prefix in _UNIT_COMMENT_PREFIXES):
        return "", ""
    idx = trimmed.find(AGENT_UNIT_MARKER)
    if idx < 0:
        return "", ""
    body = trimmed[idx + len(AGENT_UNIT_MARKER) :].strip()
    for closer in _UNIT_COMMENT_CLOSERS:
        if body.endswith(closer):
            body = body[: -len(closer)].strip()
    if not body:
        return "", ""
    for sep in _UNIT_ROLE_SEPARATORS:
        if sep in body:
            left, right = body.split(sep, 1)
            left, right = left.strip(), right.strip()
            if left and right:
                return left, right
    return body, ""


def _assign_virtual_unit(rel_path: str, text: str | None) -> tuple[str, str]:
    """Return (virtual_unit, agent_role) matching guided-review's AssignVirtualUnit."""
    parent = PurePosixPath(rel_path).parent.as_posix() if rel_path else "."
    directory = parent or "."
    unit, role = _parse_agent_unit_parts(text)
    if unit and role:
        return unit, role
    if unit:
        return directory, unit
    return directory, ""


def _portable_status(raw: Any) -> str:
    text = str(raw or "").strip()
    if text in PORTABLE_STATUS_MAP:
        return PORTABLE_STATUS_MAP[text]
    lowered = text.lower()
    if lowered in PORTABLE_STATUS_MAP:
        return PORTABLE_STATUS_MAP[lowered]
    return PORTABLE_STATUS_MAP.get(text[:1].upper(), "modified")


def _is_portable_generated(path: str, cfg: dict[str, Any]) -> bool:
    parts = [seg.lower() for seg in PurePosixPath(path).parts]
    if not parts:
        return False
    name = parts[-1]
    if "generated" in parts[:-1]:
        return True
    if any(fnmatch.fnmatch(name, pat) for pat in PORTABLE_GENERATED_PATTERNS):
        return True
    raw_gen = cfg.get("generated_file_globs")
    if isinstance(raw_gen, list) and raw_gen:
        return matches_any_pattern(path, [str(x) for x in raw_gen])
    return False


def _is_portable_source(path: str) -> bool:
    return PurePosixPath(path).suffix.lower() in PORTABLE_SOURCE_SUFFIXES


def _portable_tier_and_reasons(
    path: str,
    *,
    additions: int,
    deletions: int,
    cfg: dict[str, Any],
    wiring: list[str],
    hotspot: bool,
    extra_reasons: list[str] | None = None,
    focus_reasons: list[str] | None = None,
) -> tuple[str, list[str]]:
    """Classify one file into must_read | skim | generated | tests | styles."""
    if _is_portable_generated(path, cfg):
        return "generated", []
    if _is_test_path(path, cfg):
        return "tests", []
    if _is_style_or_asset(path):
        return "styles", []

    contracts = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    reasons: list[str] = []
    if focus_reasons:
        reasons.extend(focus_reasons)
    if hotspot:
        reasons.append("Adversarial or review hotspot (verified code bug fix or wave fix comment).")
    if is_effective_sensitive_path(path, cfg):
        reasons.append("Touches security, auth, secrets, schema, or CI/infrastructure path.")
    if _is_portable_source(path) and bool(_tokens(path) & CONCURRENCY_TOKENS):
        reasons.append("Touches concurrency, locking, queue, or async coordination logic.")
    if _is_portable_source(path) and bool(_tokens(path) & STATE_TRANSITION_TOKENS):
        reasons.append("Modifies state transition or state machine logic.")
    if contracts and matches_any_pattern(path, contracts):
        reasons.append("Changes shared contract or dependency manifest used across modules.")
    if wiring and matches_any_pattern(path, wiring):
        reasons.append("Modifies protected central wiring file.")
    changed = max(0, additions) + max(0, deletions)
    if _is_portable_source(path) and changed >= SOURCE_LINES_MEDIUM_MIN:
        reasons.append(f"Large core logic diff ({changed} changed lines).")

    tier = "must_read" if reasons else "skim"
    for extra in extra_reasons or []:
        cleaned = str(extra or "").strip()
        if cleaned and cleaned not in reasons:
            reasons.append(cleaned)
    return tier, reasons


def compute_portable_line_breakdown(files: list[dict[str, Any]]) -> dict[str, int]:
    """Compute additions/deletions matching guided-review's model.LineBreakdown."""
    totals = {
        "prod_added": 0,
        "prod_deleted": 0,
        "test_added": 0,
        "test_deleted": 0,
        "style_added": 0,
        "style_deleted": 0,
        "other_added": 0,
        "other_deleted": 0,
    }
    for entry in files:
        add = max(0, int(entry.get("additions") or 0))
        rem = max(0, int(entry.get("deletions") or 0))
        tier = str(entry.get("tier") or "")
        path = str(entry.get("path") or "")
        if tier == "tests":
            totals["test_added"] += add
            totals["test_deleted"] += rem
        elif tier == "styles":
            totals["style_added"] += add
            totals["style_deleted"] += rem
        elif tier == "generated":
            totals["other_added"] += add
            totals["other_deleted"] += rem
        elif _is_portable_source(path):
            totals["prod_added"] += add
            totals["prod_deleted"] += rem
        else:
            totals["other_added"] += add
            totals["other_deleted"] += rem
    return totals


def _finding_severity(origin: str) -> str:
    upper = origin.upper()
    if upper == "CODE_BUG":
        return "high"
    if upper == "WEAK_TESTS":
        return "low"
    return "medium"


def _match_file_in_reason(reason: str, file_paths: list[str]) -> str:
    best = ""
    for rel in file_paths:
        if rel and len(rel) > len(best) and rel in reason:
            best = rel
    return best


def collect_portable_findings_and_hotspots(
    repo_root: Path,
    *,
    ticket_ids: set[int],
    file_paths: list[str],
    file_tickets: dict[str, list[int]],
    cfg: dict[str, Any],
    fix_files: set[str] | None = None,
) -> tuple[list[dict[str, Any]], set[str]]:
    """Collect deduplicated Gate 2/4 findings and CODE_BUG-only production hotspots."""
    records = _all_transition_records(repo_root)
    per_issue: dict[int, list[dict[str, Any]]] = {}
    issue_order: list[int] = []
    for rec in records:
        try:
            issue = int(rec.get("issue") or 0)
        except (TypeError, ValueError):
            continue
        if issue <= 0:
            continue
        event = str(rec.get("event") or "").strip().upper()
        origin = str(rec.get("origin") or "").strip().upper()
        reason = str(rec.get("reason") or "").strip()
        rec_file = _safe_repo_rel_path(str(rec.get("file") or ""))
        if event == "REOPENED":
            per_issue[issue] = []
            continue
        if event in {"ADV_CHANGES_NEEDED", "BOUNCE", "TESTS_CHANGES_NEEDED"}:
            if issue not in per_issue:
                issue_order.append(issue)
                per_issue[issue] = []
            per_issue[issue].append(
                {
                    "event": event,
                    "origin": origin,
                    "reason": reason,
                    "file": rec_file,
                    "resolved": False,
                }
            )
        elif event in {"ADV_REVIEW_CLEAN", "MERGED", "WAVE_MERGED"}:
            for item in per_issue.get(issue, ()):
                item["resolved"] = True
        elif event == "TESTS_APPROVED":
            for item in per_issue.get(issue, ()):
                if item["event"] == "TESTS_CHANGES_NEEDED":
                    item["resolved"] = True

    file_path_set = {p for p in file_paths if p}

    def _is_eligible_hotspot(rel: str) -> bool:
        return bool(
            rel
            and (not file_path_set or rel in file_path_set)
            and not _is_portable_generated(rel, cfg)
            and not _is_test_path(rel, cfg)
            and not _is_style_or_asset(rel)
        )

    hotspots: set[str] = {p for p in (fix_files or set()) if _is_eligible_hotspot(p)}
    findings: list[dict[str, Any]] = []
    if not ticket_ids:
        return findings, hotspots
    seen_idx: dict[tuple[str, str], int] = {}
    for issue in issue_order:
        if issue not in ticket_ids:
            continue
        ticket_label = f"#{issue}"
        for item in per_issue.get(issue, ()):
            raw_reason = item["reason"]
            detail = _sanitize_finding_text(raw_reason)
            if not detail:
                continue
            matched_file = item["file"] or _match_file_in_reason(raw_reason, file_paths)
            origin = item["origin"]
            if origin == "CODE_BUG":
                if matched_file and _is_eligible_hotspot(matched_file):
                    hotspots.add(matched_file)
                elif not matched_file:
                    for rel, tlist in file_tickets.items():
                        if issue in tlist and _is_eligible_hotspot(rel):
                            hotspots.add(rel)
            key = _finding_dedup_key(detail, origin)
            if key in seen_idx:
                idx = seen_idx[key]
                findings[idx]["resolved"] = bool(findings[idx]["resolved"] or item["resolved"])
                if not findings[idx].get("file") and matched_file:
                    findings[idx]["file"] = matched_file
                continue
            seen_idx[key] = len(findings)
            row: dict[str, Any] = {
                "severity": _finding_severity(origin),
                "title": origin or item["event"],
                "detail": detail,
                "ticket_id": ticket_label,
                "resolved": bool(item["resolved"]),
            }
            if matched_file:
                row["file"] = matched_file
            findings.append(row)
    return findings, hotspots


def _scrub_portable_text(
    text: str, *, repo_prefixes: list[str], home_prefixes: list[str], env_secrets: list[str]
) -> str:
    out = str(text or "")
    for secret in env_secrets:
        out = out.replace(secret, "[REDACTED]")
    for prefix in repo_prefixes:
        out = out.replace(f"file://{prefix}/", "")
        out = out.replace(f"file://{prefix}", "[local-path]")
        out = out.replace(f"{prefix}/", "")
        out = out.replace(prefix, "[local-path]")
    for home in home_prefixes:
        out = out.replace(f"file://{home}", "[local-path]")
        out = out.replace(home, "[local-path]")
    out = _PRIVATE_KEY_RE.sub("[REDACTED]", out)
    out = _URL_CREDS_RE.sub(r"\1[REDACTED]@", out)
    out = _BEARER_RE.sub(r"\1 [REDACTED]", out)
    out = _KNOWN_TOKEN_RE.sub("[REDACTED]", out)
    out = _KV_SECRET_RE.sub(r"\1\2[REDACTED]", out)
    out = _FILE_URI_RE.sub("[local-path]", out)
    out = _WIN_PATH_RE.sub("[local-path]", out)
    out = _ABS_POSIX_PATH_RE.sub("[local-path]", out)
    return out


def _expand_root_prefixes(roots: Sequence[Path | None]) -> list[str]:
    prefixes: list[str] = []

    def _add(raw: str) -> None:
        norm = raw.rstrip("/")
        if not norm:
            return
        if norm not in prefixes:
            prefixes.append(norm)
        # macOS symlinks /var -> /private/var, /tmp -> /private/tmp, /etc -> /private/etc.
        for priv_prefix in ("/private/var/", "/private/tmp/", "/private/etc/"):
            if norm.startswith(priv_prefix):
                alias = norm.removeprefix("/private")
                if alias and alias not in prefixes:
                    prefixes.append(alias)
        for short_prefix in ("/var/", "/tmp/", "/etc/"):
            if norm.startswith(short_prefix):
                priv_alias = f"/private{norm}"
                if priv_alias not in prefixes:
                    prefixes.append(priv_alias)

    for root in roots:
        if root is None:
            continue
        raw_str = str(root)
        _add(raw_str)
        try:
            _add(os.path.abspath(raw_str))
        except OSError:
            pass
        try:
            _add(str(root.resolve()))
        except OSError:
            pass
    prefixes.sort(key=len, reverse=True)
    return prefixes


def sanitize_portable_bundle(
    bundle: dict[str, Any],
    *,
    repo_root: Path | None = None,
    extra_roots: Sequence[Path] = (),
) -> dict[str, Any]:
    """Strip local filesystem paths, credentials, and runtime secrets from a review bundle."""
    repo_prefixes = _expand_root_prefixes([repo_root, *extra_roots])

    home_prefixes: list[str] = []
    try:
        home_str = str(Path.home()).rstrip("/")
        if home_str and home_str not in repo_prefixes:
            home_prefixes.append(home_str)
    except RuntimeError:
        pass

    env_secrets = sorted(
        {
            val.strip()
            for var in SENSITIVE_ENV_VARS
            if len((val := os.environ.get(var, "")).strip()) >= 6
        },
        key=len,
        reverse=True,
    )

    def scrub(val: Any) -> str:
        return _scrub_portable_text(
            str(val or ""),
            repo_prefixes=repo_prefixes,
            home_prefixes=home_prefixes,
            env_secrets=env_secrets,
        )

    clean_files: list[dict[str, Any]] = []
    for raw_f in bundle.get("files") or []:
        if not isinstance(raw_f, dict):
            continue
        rel = _safe_repo_rel_path(raw_f.get("path"))
        if not rel:
            continue
        raw_tier = str(raw_f.get("tier") or "").strip().lower()
        tier_val = raw_tier if raw_tier in PORTABLE_ALLOWED_TIERS else "skim"
        entry: dict[str, Any] = {
            "path": rel,
            "status": _portable_status(raw_f.get("status")),
            "additions": max(0, int(raw_f.get("additions") or 0)),
            "deletions": max(0, int(raw_f.get("deletions") or 0)),
            "tier": tier_val,
        }
        vunit = scrub(raw_f.get("virtual_unit") or "").strip()
        if vunit:
            entry["virtual_unit"] = vunit
        role = scrub(raw_f.get("agent_role") or "").strip()
        if role:
            entry["agent_role"] = role
        tid = scrub(raw_f.get("ticket_id") or "").strip()
        if tid:
            entry["ticket_id"] = tid
        reasons = [r for r in (scrub(x).strip() for x in (raw_f.get("reasons") or [])) if r]
        if reasons:
            entry["reasons"] = list(dict.fromkeys(reasons))
        clean_files.append(entry)

    clean_hotspots = sorted(
        {p for raw_h in (bundle.get("hotspots") or []) if (p := _safe_repo_rel_path(raw_h))}
    )
    clean_findings: list[dict[str, Any]] = []
    for raw_find in bundle.get("findings") or []:
        if not isinstance(raw_find, dict):
            continue
        detail = scrub(raw_find.get("detail") or "").strip()
        if not detail:
            continue
        raw_sev = str(raw_find.get("severity") or "").strip().lower()
        sev_val = raw_sev if raw_sev in PORTABLE_ALLOWED_SEVERITIES else "medium"
        item: dict[str, Any] = {
            "severity": sev_val,
            "title": scrub(raw_find.get("title") or "Finding").strip() or "Finding",
            "detail": detail,
            "resolved": bool(raw_find.get("resolved")),
        }
        f_rel = _safe_repo_rel_path(raw_find.get("file"))
        if f_rel:
            item["file"] = f_rel
        tid = scrub(raw_find.get("ticket_id") or "").strip()
        if tid:
            item["ticket_id"] = tid
        clean_findings.append(item)

    clean_guide = [g for g in (scrub(x).strip() for x in (bundle.get("focus_guide") or [])) if g]
    repo_val = scrub(bundle.get("repo") or "").strip()
    if not _is_valid_repo_slug(repo_val):
        repo_val = "local/repo"
    raw_source = str(bundle.get("source") or "").strip().lower()
    source_val = raw_source if raw_source in PORTABLE_ALLOWED_SOURCES else "wave_preview"

    out: dict[str, Any] = {
        "schema_version": REVIEW_BUNDLE_SCHEMA_VERSION,
        "source": source_val,
        "repo": repo_val,
        "base_ref": scrub(bundle.get("base_ref") or "main").strip() or "main",
        "head_ref": scrub(bundle.get("head_ref") or "HEAD").strip() or "HEAD",
        "title": scrub(bundle.get("title") or "").strip(),
        "summary": scrub(bundle.get("summary") or "").strip(),
        "focus_guide": clean_guide,
        "line_breakdown": compute_portable_line_breakdown(clean_files)
        if clean_files
        else {
            "prod_added": 0,
            "prod_deleted": 0,
            "test_added": 0,
            "test_deleted": 0,
            "style_added": 0,
            "style_deleted": 0,
            "other_added": 0,
            "other_deleted": 0,
        },
        "files": clean_files,
        "hotspots": clean_hotspots,
        "findings": clean_findings,
    }
    pr_num = bundle.get("pr_number")
    if isinstance(pr_num, int) and not isinstance(pr_num, bool) and pr_num > 0:
        out["pr_number"] = pr_num
    return out


def _local_repo_slug(git_dir: Path) -> str:
    code, out = _git(git_dir, "remote", "get-url", "origin")
    if code == 0:
        raw = out.decode("utf-8", errors="replace").strip()
        if raw:
            try:
                return parse_git_remote_url(raw).repo_slug
            except ValueError:
                pass
    return "local/repo"


def _build_fallback_focus_guide(
    head_ref: str,
    files: list[dict[str, Any]],
    breakdown: dict[str, int],
    finding_count: int,
) -> list[str]:
    must_read = [f["path"] for f in files if f.get("tier") == "must_read"]
    skim_files = [f for f in files if f.get("tier") == "skim"]
    if must_read:
        s1 = (
            f"Step 1 (Must-Read): Inspect {len(must_read)} high-risk file(s) first: "
            f"{', '.join(must_read[:3])}."
        )
    else:
        s1 = "Step 1 (Must-Read): No high-risk must-read files flagged; confirm overall scope."
    units = sorted({str(f.get("virtual_unit") or "") for f in skim_files if f.get("virtual_unit")})
    where = ", ".join(units[:3]) if units else "changed packages"
    s2 = f"Step 2 (Core Logic): Skim {len(skim_files)} production file(s) across {where}."
    s3 = (
        f"Step 3 (Tests & Findings): Check test changes "
        f"(+{breakdown['test_added']}/-{breakdown['test_deleted']} lines) and "
        f"{finding_count} automated finding(s)."
    )
    s4 = f"Step 4 (Sign-Off): Record approve, request_changes, or comment for {head_ref}."
    return [s1, s2, s3, s4]


def build_portable_review_bundle(
    repo_root: Path,
    cfg: dict[str, Any],
    *,
    source: str,
    repo_slug: str,
    base_ref: str,
    head_ref: str,
    head_sha: str,
    title: str,
    raw_files: list[dict[str, Any]],
    file_texts: dict[str, str],
    file_tickets: dict[str, list[int]],
    ticket_ids: set[int],
    pr_number: int | None = None,
    wave: int | None = None,
    fallback_summary: str = "",
    fix_files: set[str] | None = None,
    extra_roots: Sequence[Path] = (),
    reviewer_focus: tuple[Sequence[dict[str, Any]], str | None] | None = None,
) -> dict[str, Any]:
    """Build a sanitized portable review-bundle.json dict matching guided-review's schema."""
    values, errors = resolve_workflow_settings(cfg)
    wiring = [] if "protected_wiring_files" in errors else list(values["protected_wiring_files"])
    wave_brief = _load_wave_brief(repo_root, head_sha, wave) if head_sha else None
    file_summaries = (wave_brief or {}).get("file_summaries") or {}
    focus_map = (
        _index_reviewer_focus(reviewer_focus[0], reviewer_focus[1]) if reviewer_focus else {}
    )

    norm_paths = [p for raw in raw_files if (p := _safe_repo_rel_path(raw.get("path")))]
    findings, hotspots = collect_portable_findings_and_hotspots(
        repo_root,
        ticket_ids=ticket_ids,
        file_paths=norm_paths,
        file_tickets=file_tickets,
        cfg=cfg,
        fix_files=fix_files,
    )

    entries: list[dict[str, Any]] = []
    active_focus_rank: dict[str, int] = {}
    for raw in sorted(raw_files, key=lambda item: str(item.get("path") or "")):
        rel = _safe_repo_rel_path(raw.get("path"))
        if not rel:
            continue
        add = max(0, int(raw.get("additions") or 0))
        rem = max(0, int(raw.get("deletions") or 0))
        fs = file_summaries.get(rel) or {}
        extra_reasons = [str(fs.get("why_flagged") or ""), str(fs.get("summary") or "")]
        focus_hit = focus_map.get(rel)
        tier, reasons = _portable_tier_and_reasons(
            rel,
            additions=add,
            deletions=rem,
            cfg=cfg,
            wiring=wiring,
            hotspot=rel in hotspots,
            extra_reasons=[r for r in extra_reasons if r],
            focus_reasons=focus_hit[1] if focus_hit else None,
        )
        if focus_hit and tier == "must_read":
            active_focus_rank[rel] = focus_hit[0]
        vunit, role = _assign_virtual_unit(rel, file_texts.get(rel))
        tickets_for_file = sorted(set(file_tickets.get(rel) or []))
        entry: dict[str, Any] = {
            "path": rel,
            "status": _portable_status(raw.get("status")),
            "additions": add,
            "deletions": rem,
            "tier": tier,
            "virtual_unit": vunit,
        }
        if role:
            entry["agent_role"] = role
        if tickets_for_file:
            entry["ticket_id"] = f"#{tickets_for_file[0]}"
        if reasons:
            entry["reasons"] = reasons
        entries.append(entry)

    def _is_floor_portable(item: dict[str, Any]) -> bool:
        return (
            item["tier"] not in {"tests", "styles", "generated"}
            and (item["additions"] + item["deletions"]) > 0
            and _is_portable_source(item["path"])
        )

    prod_must_read = sum(
        1 for item in entries if item["tier"] == "must_read" and _is_floor_portable(item)
    )
    floor_promoted: set[str] = set()
    if prod_must_read < LARGEST_CHANGE_FLOOR:
        needed = LARGEST_CHANGE_FLOOR - prod_must_read
        candidates = [
            item for item in entries if item["tier"] != "must_read" and _is_floor_portable(item)
        ]
        candidates.sort(key=lambda item: (-(item["additions"] + item["deletions"]), item["path"]))
        for cand in candidates[:needed]:
            cand["tier"] = "must_read"
            existing_reasons = [
                r for r in (cand.get("reasons") or []) if r != LARGEST_CHANGE_REASON
            ]
            cand["reasons"] = [LARGEST_CHANGE_REASON, *existing_reasons]
            floor_promoted.add(cand["path"])

    if active_focus_rank or floor_promoted:

        def _portable_order_key(item: dict[str, Any]) -> tuple[int, int, str]:
            path = item["path"]
            if path in active_focus_rank:
                return (0, active_focus_rank[path], path)
            if item["tier"] == "must_read" and path not in floor_promoted:
                return (1, 0, path)
            if path in floor_promoted:
                return (2, -(item["additions"] + item["deletions"]), path)
            return (3, 0, path)

        entries.sort(key=_portable_order_key)

    breakdown = compute_portable_line_breakdown(entries)
    must_count = sum(1 for f in entries if f["tier"] == "must_read")
    skim_count = sum(1 for f in entries if f["tier"] == "skim")
    other_count = len(entries) - must_count - skim_count
    total_add = sum(f["additions"] for f in entries)
    total_del = sum(f["deletions"] for f in entries)
    default_summary = (
        fallback_summary.strip()
        or f"{len(entries)} file(s) changed (+{total_add}/-{total_del} lines) from "
        f"{base_ref} to {head_ref}: {must_count} must-read, {skim_count} skim, "
        f"{other_count} tests/styles/generated."
    )
    summary = (wave_brief or {}).get("executive_summary") or default_summary
    raw_guide: list[str] = []
    if wave_brief:
        raw_guide = [
            *wave_brief.get("human_judgment_callouts", []),
            *wave_brief.get("preview_walkthrough", []),
        ]
    focus_guide = [s for s in raw_guide if s] or _build_fallback_focus_guide(
        head_ref, entries, breakdown, len(findings)
    )
    bundle_title = title.strip() or (
        f"Wave {wave} Review ({head_ref})"
        if wave is not None
        else f"Review: {head_ref} ({base_ref}..{head_ref})"
    )
    raw_bundle: dict[str, Any] = {
        "schema_version": REVIEW_BUNDLE_SCHEMA_VERSION,
        "source": source,
        "repo": repo_slug,
        "base_ref": base_ref,
        "head_ref": head_ref,
        "title": bundle_title,
        "summary": summary,
        "focus_guide": focus_guide,
        "line_breakdown": breakdown,
        "files": entries,
        "hotspots": sorted(hotspots),
        "findings": findings,
    }
    if pr_number is not None and pr_number > 0:
        raw_bundle["pr_number"] = pr_number
    return sanitize_portable_bundle(raw_bundle, repo_root=repo_root, extra_roots=extra_roots)


def build_wave_review_payload(
    repo_root: Path,
    git_dir: Path,
    cfg: dict[str, Any],
    *,
    base: str | None,
    head: str | None,
    wave: int | None,
    profile_override: str | None = None,
    extra_roots: Sequence[Path] = (),
) -> dict[str, Any]:
    """The full `wave-review --json` payload. Raises ReviewError on bad refs."""
    base_ref, base_sha = _resolve_base(git_dir, cfg, base)
    head_name = head or (f"preview/wave-{wave}" if wave else "HEAD")
    found = _resolve_ref(git_dir, head_name)
    if not found:
        raise ReviewError(f"Cannot resolve head {head_name!r} to a commit.")
    head_ref, head_sha = found
    if wave is None:
        wave = wave_from_ref(head_ref) or (
            wave_from_ref(_current_branch(git_dir)) if head_ref == "HEAD" else None
        )
    code, mb_out = _git(git_dir, "merge-base", base_sha, head_sha)
    merge_base = mb_out.decode().strip()
    if code != 0 or not merge_base:
        raise ReviewError(f"{base_ref} and {head_ref} share no history.")
    values, errors = resolve_workflow_settings(cfg)
    profile = profile_override or (
        "traditional" if "workflow_profile" in errors else values["workflow_profile"]
    )
    wiring = [] if "protected_wiring_files" in errors else list(values["protected_wiring_files"])

    diff_args = ("--no-color", "--no-ext-diff", "-M", merge_base, head_sha, "--")
    numstat = _parse_numstat(_git(git_dir, "diff", "--numstat", "-z", *diff_args)[1])
    statuses = _parse_name_status(_git(git_dir, "diff", "--name-status", "-z", *diff_args)[1])
    patches = _parse_patch(
        _git(git_dir, "diff", "-U0", "--src-prefix=a/", "--dst-prefix=b/", *diff_args)[1]
    )
    entries = []
    for stat in numstat:
        if is_ignored_coord_diff_path(stat["path"]):
            continue
        status = statuses.get(stat["path"], "M")
        old_path = stat["old_path"] if status in {"R", "C"} else None
        hunks = patches.get(stat["path"], [])
        entries.append({**stat, "status": status, "hunks": hunks, "old_path": old_path})
    readable = [e["path"] for e in entries if e["status"] != "D" and not e["binary"]]
    texts = _read_blobs(git_dir, head_sha, readable)

    commits = _collect_lineage(git_dir, merge_base, head_sha) if entries else []
    transition_records = _all_transition_records(repo_root)
    history = _ticket_history(transition_records)
    ledger_rows = read_wave_review_rows(repo_root)
    fix_files = {
        normalize_rel_path(r.get("file"))
        for r in ledger_rows
        if wave is not None and _row_wave(r) == wave and r.get("action") == "comment"
        and r.get("comment_kind") == "fix" and r.get("file")
    }  # fmt: skip

    prelim_tickets: set[int] = set()
    for entry in entries:
        names = {entry["path"], entry["old_path"]} - {None}
        for c in commits:
            if names & set(c["files"]):
                prelim_tickets.update(c["tickets"])

    selected_focus, focus_prior_commit = _select_transition_reviewer_focus(
        transition_records,
        git_dir=git_dir,
        merge_base=merge_base,
        head_sha=head_sha,
        commits=commits,
        all_tickets=prelim_tickets,
    )
    focus_map = _index_reviewer_focus(selected_focus, focus_prior_commit)

    wave_brief = _load_wave_brief(repo_root, head_sha, wave)
    file_summaries = (wave_brief or {}).get("file_summaries") or {}
    files: list[dict[str, Any]] = []
    for entry in sorted(entries, key=lambda e: e["path"]):
        names = {entry["path"], entry["old_path"]} - {None}
        touching = [c for c in commits if names & set(c["files"])]
        tickets = sorted({t for c in touching for t in c["tickets"]})
        raw_hotspot = bool(names & fix_files) or any(
            history.get(t, {}).get("hotspot") for t in tickets
        )
        entry["changed_lines"] = entry["added"] + entry["removed"]
        focus_hit = focus_map.get(entry["path"])
        tier, signals, reasons, score = _classify(
            entry,
            cfg,
            wiring,
            raw_hotspot,
            focus_reasons=focus_hit[1] if focus_hit else None,
        )
        fs = file_summaries.get(entry["path"])
        entry.update(
            {
                "tier": tier,
                "risk_score": score,
                "risk_signals": signals,
                "risk_reasons": reasons,
                "category": _categorize_file(entry, cfg),
                "agent_unit": _parse_agent_unit(texts.get(entry["path"])),
                "tickets": tickets,
                "commits": [c["sha"] for c in touching],
                "hotspot": "hotspot" in signals,
                "summary": fs["summary"] if fs and fs.get("summary") else None,
                "why_flagged": fs["why_flagged"] if fs and fs.get("why_flagged") else None,
                "_focus_order": focus_hit[0]
                if (focus_hit and "reviewer_focus" in signals)
                else 999,
                "_floor_only": False,
            }
        )
        files.append(entry)

    _apply_largest_change_floor(files, cfg)

    acceptance = _build_acceptance(
        repo_root,
        files,
        texts,
        commits,
        _current_branch(git_dir) if head_ref == "HEAD" else head_ref,
        head_sha,
    )
    rank = {t: i for i, t in enumerate(TIER_ORDER)}

    def ordered(subset: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return sorted(subset, key=lambda e: _file_sort_key(e, rank))

    def card(subset: list[dict[str, Any]], tickets: list[int]) -> dict[str, Any]:
        return _context_card(subset, tickets, history, commits, acceptance, head_sha)

    by_risk = []
    for tier in TIER_ORDER:
        subset = ordered([e for e in files if e["tier"] == tier])
        tickets = sorted({t for e in subset for t in e["tickets"]})
        by_risk.append(
            {"tier": tier, "title": TIER_TITLES[tier], "files": [e["path"] for e in subset],
             "context_card": card(subset, tickets)}
        )  # fmt: skip
    all_tickets = sorted({t for e in files for t in e["tickets"]})
    by_ticket = []
    for ticket in all_tickets:
        subset = ordered([e for e in files if ticket in e["tickets"]])
        by_ticket.append(
            {"ticket": ticket, "key": f"#{ticket}", "files": [e["path"] for e in subset],
             "commits": [c["sha"] for c in commits if ticket in c["tickets"]],
             "acceptance_checklist": acceptance["tickets"].get(str(ticket), []),
             "context_card": card(subset, [ticket])}
        )  # fmt: skip
    unlinked = ordered([e for e in files if not e["tickets"]])
    if unlinked:
        by_ticket.append(
            {"ticket": None, "key": "unlinked", "files": [e["path"] for e in unlinked],
             "commits": [c["sha"] for c in commits if not c["tickets"]],
             "acceptance_checklist": [], "context_card": card(unlinked, [])}
        )  # fmt: skip
    virtual = _virtual_files(files, texts, profile)
    review_status = (
        compute_wave_review_status(ledger_rows, wave, head_ref=head_ref, current_head_sha=head_sha)
        if wave is not None
        else None
    )
    line_breakdown = _build_line_breakdown(files)
    public_keys = (
        "path",
        "old_path",
        "status",
        "added",
        "removed",
        "changed_lines",
        "binary",
        "tier",
        "category",
        "risk_score",
        "risk_signals",
        "risk_reasons",
        "agent_unit",
        "tickets",
        "commits",
        "hotspot",
        "summary",
        "why_flagged",
    )
    review_bundle = build_portable_review_bundle(
        repo_root,
        cfg,
        source="wave_preview"
        if (wave is not None or str(cfg.get("delivery_mode") or "") == "wave_preview")
        else "local",
        repo_slug=_local_repo_slug(git_dir),
        base_ref=base_ref,
        head_ref=head_ref,
        head_sha=head_sha,
        title=f"Wave {wave} Review ({head_ref})"
        if wave is not None
        else f"Review: {head_ref} ({base_ref}..{head_ref})",
        raw_files=[
            {
                "path": e["path"],
                "status": e["status"],
                "additions": e["added"],
                "deletions": e["removed"],
            }
            for e in files
        ],
        file_texts=texts,
        file_tickets={e["path"]: list(e["tickets"]) for e in files},
        ticket_ids=set(all_tickets),
        wave=wave,
        fix_files=fix_files,
        extra_roots=(
            *extra_roots,
            *([git_dir] if git_dir and git_dir != repo_root else []),
        ),
        reviewer_focus=(selected_focus, focus_prior_commit),
    )
    return {
        "ok": True,
        "schema_version": SCHEMA_VERSION,
        "base": {"ref": base_ref, "sha": base_sha},
        "head": {"ref": head_ref, "sha": head_sha},
        "merge_base": merge_base,
        "wave": wave,
        "workflow_profile": profile,
        "guided_review_url": normalize_guided_review_url(cfg.get("guided_review_url")),
        "summary": {
            "files": len(files),
            "added": sum(e["added"] for e in files),
            "removed": sum(e["removed"] for e in files),
            **{tier: sum(1 for e in files if e["tier"] == tier) for tier in TIER_ORDER},
            "tickets": all_tickets,
        },
        "line_breakdown": line_breakdown,
        "wave_brief": wave_brief,
        "review_bundle": review_bundle,
        "files": [{k: e[k] for k in public_keys} for e in files],
        "lineage": [
            {
                "sha": c["sha"],
                "parents": c["parents"],
                "subject": c["subject"],
                "tickets": c["tickets"],
                "is_merge": c["is_merge"],
                "files": c["files"],
            }
            for c in commits
        ],  # fmt: skip
        "acceptance": acceptance,
        "by_risk": by_risk,
        "by_ticket": by_ticket,
        "virtual_files": virtual,
        "review_status": review_status,
    }


def _print_text(payload: dict[str, Any]) -> None:
    if "record" in payload:
        rec = payload["record"]
        print(f"[wave-review] recorded {rec['action']} #{rec['seq']} on wave {rec['wave']} "
              f"@ {str(rec['head_sha'])[:12]}; state {payload['status']['state']}")  # fmt: skip
        return
    if "state" in payload:
        print(f"[wave-review] wave {payload['wave']}: {payload['state']} "
              f"(head {str(payload['current_head_sha'] or '')[:12]})")  # fmt: skip
        return
    summary = payload["summary"]
    print(f"[wave-review] {payload['base']['ref']}..{payload['head']['ref']}: "
          f"{summary['files']} file(s), +{summary['added']}/-{summary['removed']}")  # fmt: skip
    for chapter in payload["by_risk"]:
        print(f"{chapter['title']} ({len(chapter['files'])})")
        for path in chapter["files"]:
            print(f"  {path}")


def cmd_wave_review(args: argparse.Namespace) -> int:
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    raw_roots: tuple[Path, ...] = (Path(os.path.abspath(str(raw_dir))),) if raw_dir else ()
    start = Path(raw_dir).resolve() if raw_dir else None
    repo_root = discover_repo_root(start)
    git_dir = discover_worktree_root(start)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    as_json = bool(getattr(args, "json", False))
    try:
        cfg = load_coordinator_config(repo_root, explicit_cfg)
        if any(getattr(args, flag, False) for flag in ("comment", "approve", "request_fixes",
                                                       "status")):  # fmt: skip
            payload = run_ledger_action(args, repo_root, git_dir)
        else:
            if getattr(args, "defer_nit", False):
                raise ReviewError("--defer-nit is only used with --comment --kind nit.")
            wave = getattr(args, "wave", None)
            if wave is not None and wave < 1:
                raise ReviewError("--wave must be a positive wave number.")
            payload = build_wave_review_payload(
                repo_root,
                git_dir,
                cfg,
                base=getattr(args, "base", None),
                head=getattr(args, "head", None),
                wave=wave,
                profile_override=getattr(args, "workflow_profile", None),
                extra_roots=raw_roots,
            )
    except (ReviewError, LedgerError, ValueError) as exc:
        error = {"ok": False, "error": str(exc)}
        if as_json:
            print(json.dumps(error, indent=2))
        else:
            print(f"[wave-review] REFUSED: {exc}", file=sys.stderr)
        return 2
    if as_json:
        print(json.dumps(payload, indent=2))
    else:
        _print_text(payload)
    return 0
