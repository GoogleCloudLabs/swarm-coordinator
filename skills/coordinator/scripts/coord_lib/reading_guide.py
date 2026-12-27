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

"""Deterministic reviewer reading guide builder, Markdown renderer, and GitHub commenter."""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import shlex
import subprocess
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Any

from coord_lib import cli_attr
from coord_lib.backlog import (
    is_pure_main_merge_since_adv_lgtm,
    load_command_tickets,
    load_local_markdown_tickets,
)
from coord_lib.config import (
    DEFAULT_CONFIG,
    DEFAULT_RUNTIME_REL,
    UTC,
    RemoteRepoInfo,
    _configured_base_branch,
    _runtime_context,
    _strip_dot_slash,
    extract_pr_issue_refs,
    gh_rest_json,
    matches_any_pattern,
    parse_iso_timestamp,
    resolve_backlog_source,
    run_gh_cli,
)
from coord_lib.escapes import classify_stored_escape
from coord_lib.guided_review_bundle import (
    build_guided_review_pr_url,
    build_pr_review_bundle,
    find_existing_guided_review_comment_id,
    guided_review_enabled,
    publish_guided_review_handoff,
)
from coord_lib.pr_enrichment import _resolve_repo_dir
from coord_lib.risk_band import (
    _all_transition_records,
    escape_markdown_text,
    evaluate_risk_band,
    format_risk_band_banner,
    record_risk_band,
)
from coord_lib.transitions import (
    FOCUS_EVENTS,
    MAX_FOCUS_ITEMS,
    MAX_FOCUS_NOTE_LEN,
    _transitions_file_path,
    clean_focus_note,
    normalize_focus_path,
)
from coord_lib.verdicts import (
    VERDICT_CHANGES_NEEDED,
    VERDICT_LGTM,
    _verdict_comments_in_order,
    _verdict_commit_for_head,
    configured_trusted_logins,
    resolve_viewer_login,
    summarize_adversarial_reviews,
)
from coord_lib.wave_review import (
    _extract_stored_focus_items,
    _index_reviewer_focus,
    _is_style_or_asset,
    _same_commit_oid,
)

READING_GUIDE_MARKER = "<!-- swarm-coordinator:reading-guide -->"
MAX_PAST_ESCAPES_SHOWN = 5

DEFAULT_LOCKFILE_GLOBS: tuple[str, ...] = (
    "**/uv.lock",
    "**/poetry.lock",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/Cargo.lock",
    "**/go.sum",
    "**/Gemfile.lock",
    "**/composer.lock",
)

DEFAULT_GENERATED_FILE_GLOBS: tuple[str, ...] = (
    "**/*.min.js",
    "**/*.min.css",
    "**/generated/**",
    "**/*_pb2.py",
    "**/*.pb.go",
    "**/*.snap",
    "**/*.golden",
)

DEFAULT_SENSITIVE_PATHS: tuple[str, ...] = (
    # Sign-in and permissions
    "**/auth/**",
    "**/rbac/**",
    "**/permissions/**",
    "**/*auth*",
    "**/*acl*",
    # Secrets and credentials
    "**/secrets/**",
    "**/*secret*",
    "**/*credential*",
    "**/*token*",
    "**/*.pem",
    "**/*.key",
    # Database schema and migrations
    "**/migrations/**",
    "**/schema/**",
    "**/*.sql",
    "**/ddl/**",
    # CI and workflow files
    ".github/workflows/**",
    ".gitlab-ci.yml",
    "Jenkinsfile",
    ".circleci/**",
    # Dependency lock files
    *DEFAULT_LOCKFILE_GLOBS,
    # Infrastructure config
    "**/terraform/**",
    "**/*.tf",
    "**/*.tfvars",
    "**/k8s/**",
    "**/helm/**",
    "Dockerfile*",
    "docker-compose*.yml",
    # Coordinator settings, Git hooks, and check scripts
    ".agents/coordinator/**",
    ".githooks/**",
    "scripts/check.sh",
)

DEFAULT_UI_FILE_GLOBS: tuple[str, ...] = (
    "**/ui/**",
    "*.css",
    "**/*.css",
    "*.scss",
    "**/*.scss",
    "*.less",
    "**/*.less",
    "*.html",
    "**/*.html",
    "*.jsx",
    "**/*.jsx",
    "*.tsx",
    "**/*.tsx",
    "*.vue",
    "**/*.vue",
    "*.svelte",
    "**/*.svelte",
)

DEFAULT_BOILERPLATE_GLOBS: tuple[str, ...] = (
    "*.rst",
    "**/*.rst",
    "CHANGELOG*",
    "**/CHANGELOG*",
    "README*",
    "**/README*",
    "**/*fixture*",
    "**/fixtures/**",
    "**/demo_*",
    "**/*_demo.*",
    "**/examples/**",
    "**/*.example",
    "**/*.example.*",
    "**/.env.example",
    "**/templates/**",
    "**/*.tmpl",
    "**/*.template",
)

_EXECUTABLE_CODE_EXTS = frozenset(
    {
        ".py",
        ".js",
        ".mjs",
        ".cjs",
        ".jsx",
        ".ts",
        ".tsx",
        ".vue",
        ".svelte",
        ".go",
        ".rs",
        ".rb",
        ".java",
        ".kt",
        ".sh",
        ".bash",
    }
)
_LANG_GROUP_BY_EXT: dict[str, str] = {
    ".py": "python",
    ".js": "web_js",
    ".mjs": "web_js",
    ".cjs": "web_js",
    ".jsx": "web_js",
    ".ts": "web_js",
    ".tsx": "web_js",
    ".vue": "web_js",
    ".svelte": "web_js",
    ".css": "web_js",
    ".scss": "web_js",
    ".less": "web_js",
    ".html": "web_js",
    ".go": "go",
    ".rs": "rust",
    ".rb": "ruby",
    ".java": "jvm",
    ".kt": "jvm",
    ".sh": "shell",
    ".bash": "shell",
}
_PYTHON_AST_EXTS = frozenset({".py", ".pyi", ".pyw"})
HUMAN_GROUP_ORDER: tuple[str, ...] = (
    "sensitive",
    "core_logic",
    "ui",
    "boilerplate_docs",
    "tests",
    "lockfiles_generated",
)

_CHECK_HEADING_RE = re.compile(r"^(#{2,3})\s+Acceptance\s+checks\b", re.IGNORECASE)
_REVIEW_NOTES_HEADING_RE = re.compile(r"^(#{1,6})\s+Review\s+notes\b", re.IGNORECASE)
_ANY_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
_DETAILS_OPEN_RE = re.compile(r"<details\b[^>]*>", re.IGNORECASE)
_DETAILS_CLOSE_RE = re.compile(r"</details\s*>", re.IGNORECASE)
_SUMMARY_LINE_RE = re.compile(r"<summary\b[^>]*>.*?</summary\s*>", re.IGNORECASE)
_DETAILS_SUMMARY_TAG_RE = re.compile(r"</?(?:details|summary)\b[^>]*>", re.IGNORECASE)
_INLINE_CODE_SPAN_RE = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)")
_MAPPING_LINE_RE = re.compile(r"^\s*(?:[-+*]|\d+[.)])\s+([^:\n]+?)\s*:\s*(.+?)\s*$")
_TICKET_CHECK_HEADING_RE = re.compile(
    r"^(#{1,6})\s+Acceptance\s+(?:checks|criteria)\b", re.IGNORECASE
)
_NUMBERED_ITEM_RE = re.compile(r"^\s*\d+[.)]\s+(.+?)\s*$")
_PATH_TOKEN_RE = re.compile(r"[A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+")
_ROUND_NUM_RE = re.compile(r"\bround\s*#?(\d+)\b|\br(\d+)\b", re.IGNORECASE)
_BLOCKING_LABEL_RE = re.compile(
    r"^(?:#{1,6}\s+[*_`]*|(?:[-+*]\s+)?(?:\*\*|__)?)"
    r"(?:Blocking|Blockers?)(?:\s+(?:issues|findings|items))?\b",
    re.IGNORECASE,
)
_B_PREFIX_RE = re.compile(
    r"^(?:\*\*|__)?B\d+\b(?:\s*\([^)]*\))?(?:\s*\[ORIGIN\s*:[^\]]+\])?\s*:?(?:\*\*|__)?\s*:?\s*",
    re.IGNORECASE,
)
_ORIGIN_INLINE_RE = re.compile(r"\s*\[ORIGIN\s*:\s*[A-Za-z_]+\]\s*", re.IGNORECASE)
_WIRING_START_RE = re.compile(
    r"^(?:import\s+(?:\*|\{|['\"]|[A-Za-z_$])|"
    r"from\s+[A-Za-z0-9_.']+\s+import\b|"
    r"export\s*(?:\*|\{)|"
    r"export\s+default\s+[A-Za-z_$][A-Za-z0-9_$]*\s*;?$|"
    r"module\.exports\s*=\s*(?:\{|(?=[A-Za-z_$][A-Za-z0-9_$]*\s*;?$)[A-Za-z_$][A-Za-z0-9_$]*\s*;?$)|"
    r"__all__\s*=\s*[\[(])"
)
_CODE_CONTROL_RE = re.compile(
    r"(?:^|[=:\s,(])(?:def|async\s+def|class|function|async\s+function|if|elif|else|for|while|return|raise|throw|try|switch)\b|=>"
)


_UNSAFE_GATE_CHARS_RE = re.compile(r"[\\:*?\[\];&|$`<>]")


def _extract_gate_command_script_path(gate_command: Any) -> str | None:
    """Return a repo-relative script path from `gate_command`, or None when not applicable."""
    if not isinstance(gate_command, str) or not gate_command.strip():
        return None
    try:
        tokens = shlex.split(gate_command)
    except ValueError:
        return None
    if not tokens:
        return None
    raw_tok = tokens[0].strip()
    if (
        not raw_tok
        or raw_tok.startswith(("/", "~"))
        or "/" not in raw_tok
        or _UNSAFE_GATE_CHARS_RE.search(raw_tok)
    ):
        return None
    cleaned = _strip_dot_slash(raw_tok)
    if (
        not cleaned
        or cleaned.startswith("/")
        or cleaned.endswith("/")
        or cleaned in {".", ".."}
        or ".." in PurePosixPath(cleaned).parts
    ):
        return None
    return cleaned


def resolve_sensitive_paths_config(cfg: dict[str, Any]) -> tuple[list[str], bool, bool]:
    """Resolve `sensitive_paths` into (globs, enabled, is_custom_override)."""
    raw = cfg.get("sensitive_paths")
    if isinstance(raw, (list, tuple)):
        if len(raw) == 0:
            return [], False, True
        cleaned = [str(p).strip() for p in raw if isinstance(p, str) and str(p).strip()]
        if cleaned:
            return cleaned, True, True

    defaults = list(DEFAULT_SENSITIVE_PATHS)
    gate_script = _extract_gate_command_script_path(cfg.get("gate_command"))
    if gate_script and gate_script not in defaults:
        defaults.append(gate_script)
    return defaults, True, False


def resolve_generated_file_globs(cfg: dict[str, Any]) -> list[str]:
    """Resolve `generated_file_globs` (null/omitted -> defaults, list -> override)."""
    raw = cfg.get("generated_file_globs")
    if raw is None:
        return list(DEFAULT_GENERATED_FILE_GLOBS)
    if isinstance(raw, (list, tuple)):
        if len(raw) == 0:
            return []
        cleaned = [str(p).strip() for p in raw if isinstance(p, str) and str(p).strip()]
        if not cleaned:
            return list(DEFAULT_GENERATED_FILE_GLOBS)
        return cleaned
    return list(DEFAULT_GENERATED_FILE_GLOBS)


def format_markdown_code_span(text: str, *, max_len: int = 240) -> str:
    """Wrap untrusted text as a valid CommonMark inline code span without escaping inside it."""
    cleaned = re.sub(r"[\r\n\t]+", " ", str(text or ""))
    if max_len > 0 and len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    max_run = max((len(m.group(0)) for m in re.finditer(r"`+", cleaned)), default=0)
    fence = "`" * (max_run + 1)
    needs_pad = cleaned.startswith(("`", " ")) or cleaned.endswith(("`", " "))
    inner = f" {cleaned} " if needs_pad else cleaned
    return f"{fence}{inner}{fence}"


def _source_stem(path: str) -> str:
    name = Path(path).name.lower()
    return Path(name).stem


def _test_stem(path: str) -> str:
    stem = Path(path).stem.lower()
    for suffix in (".test", ".spec"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]
    if stem.startswith("test_") and len(stem) > 5:
        stem = stem[5:]
    if stem.endswith("_test") and len(stem) > 5:
        stem = stem[:-5]
    return stem


def _classify_file_bucket(
    path: str,
    *,
    test_globs: list[str],
    generated_globs: list[str],
) -> str:
    if matches_any_pattern(path, DEFAULT_LOCKFILE_GLOBS):
        return "lockfiles"
    if matches_any_pattern(path, generated_globs):
        return "generated"
    if matches_any_pattern(path, test_globs):
        return "tests"
    return "source"


def _fetch_pr_metadata(
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
) -> dict[str, Any]:
    data = cli_attr("gh_rest_json", gh_rest_json)(
        gh_cli,
        f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}",
        host=remote.host,
    )
    if not isinstance(data, dict) or not data.get("number"):
        raise RuntimeError(f"Pull request #{pr_num} could not be read.")
    return data


def _fetch_paginated_rest_list_checked(
    remote: RemoteRepoInfo,
    gh_cli: str,
    endpoint_base: str,
    *,
    max_pages: int = 10,
) -> tuple[list[dict[str, Any]], bool]:
    items: list[dict[str, Any]] = []
    sep = "&" if "?" in endpoint_base else "?"
    for page in range(1, max_pages + 1):
        try:
            chunk = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"{endpoint_base}{sep}per_page=100&page={page}",
                host=remote.host,
            )
        except Exception:
            return [], False
        if not isinstance(chunk, list):
            return items, page > 1
        if not chunk:
            break
        items.extend(row for row in chunk if isinstance(row, dict))
        if len(chunk) < 100:
            break
    return items, True


def _fetch_paginated_rest_list(
    remote: RemoteRepoInfo,
    gh_cli: str,
    endpoint_base: str,
    *,
    max_pages: int = 10,
) -> list[dict[str, Any]]:
    items, _ok = _fetch_paginated_rest_list_checked(
        remote, gh_cli, endpoint_base, max_pages=max_pages
    )
    return items


def _normalize_pr_files(raw_files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_path: dict[str, dict[str, Any]] = {}
    for row in raw_files:
        path = str(row.get("filename") or row.get("path") or "").strip()
        if not path:
            continue
        adds = int(row.get("additions") or 0)
        dels = int(row.get("deletions") or 0)
        lines = adds + dels
        if lines == 0 and row.get("changes"):
            lines = int(row.get("changes") or 0)
        by_path[path] = {
            "path": path,
            "additions": adds,
            "deletions": dels,
            "lines": lines,
            "status": str(row.get("status") or "modified"),
            "patch": str(row.get("patch") or ""),
        }
    return [by_path[p] for p in sorted(by_path)]


def _normalize_rest_comments(raw_comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in raw_comments:
        user = row.get("user") or {}
        assoc = (
            str(row.get("author_association") or row.get("authorAssociation") or "").strip().upper()
        )
        out.append(
            {
                "id": row.get("id"),
                "authorAssociation": assoc,
                "author": {
                    "__typename": str(user.get("type") or "") if isinstance(user, dict) else "",
                    "login": str(user.get("login") or "") if isinstance(user, dict) else "",
                },
                "createdAt": row.get("created_at") or row.get("createdAt"),
                "created_at": row.get("created_at") or row.get("createdAt"),
                "body": str(row.get("body") or ""),
            }
        )
    return out


def _latest_adv_approval_oid(
    repo_root: Path,
    pr_num: int,
    issue_num: int | None,
    comments: list[dict[str, Any]],
    head_oid: str,
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> tuple[str | None, bool]:
    """Return (7-char approved_oid or None, has_any_adv_approval)."""
    adv = summarize_adversarial_reviews(
        comments,
        head_oid,
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    )
    comment_oid: str | None = adv.get("carry_over_oid")
    comment_dt: datetime | None = None
    last_reject_dt: datetime | None = None

    for _cm, parsed, when in _verdict_comments_in_order(
        comments,
        "adversarial",
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    ):
        verdict = parsed.get("verdict")
        if verdict == VERDICT_LGTM and parsed.get("shas"):
            c_sha = _verdict_commit_for_head(parsed["shas"], head_oid)
            if c_sha:
                comment_oid = c_sha[:7].lower()
                comment_dt = when
        elif verdict == VERDICT_CHANGES_NEEDED:
            comment_oid = None
            comment_dt = None
            if when is not None and (last_reject_dt is None or when > last_reject_dt):
                last_reject_dt = when

    tx_oid: str | None = None
    tx_dt: datetime | None = None
    tx_path = _transitions_file_path(repo_root, None)
    if tx_path.is_file():
        try:
            for ln in tx_path.read_text(encoding="utf-8", errors="replace").splitlines():
                if not ln.strip():
                    continue
                try:
                    rec = json.loads(ln)
                except json.JSONDecodeError:
                    continue
                if not isinstance(rec, dict):
                    continue
                ev = str(rec.get("event") or "").upper()
                rec_pr = rec.get("pr")
                rec_issue = rec.get("issue")
                matches_target = (rec_pr == pr_num) or (
                    rec_pr is None and issue_num is not None and rec_issue == issue_num
                )
                if not matches_target:
                    continue
                when = parse_iso_timestamp(rec.get("ts"))
                if ev == "ADV_REVIEW_CLEAN":
                    h = str(rec.get("head_oid") or "").strip().lower()
                    if len(h) >= 7:
                        tx_oid = h[:7]
                        tx_dt = when
                elif ev == "ADV_CHANGES_NEEDED":
                    tx_oid = None
                    tx_dt = None
                    if when is not None and (last_reject_dt is None or when > last_reject_dt):
                        last_reject_dt = when
        except OSError:
            pass

    if tx_oid and last_reject_dt is not None and tx_dt is not None and tx_dt < last_reject_dt:
        tx_oid = None

    if comment_oid and tx_oid:
        if tx_dt is not None and (comment_dt is None or tx_dt > comment_dt):
            return tx_oid, True
        return comment_oid, True
    if comment_oid:
        return comment_oid, True
    if tx_oid:
        return tx_oid, True
    return None, bool(adv.get("had_prior_adv_lgtm"))


def _git_numstat_for_range(
    repo_dir: Path,
    rev_range: str,
    paths: list[str] | None = None,
) -> list[dict[str, Any]] | None:
    cmd = ["git", "-C", str(repo_dir), "diff", "--numstat", "--no-renames", rev_range]
    if paths:
        cmd.extend(["--", *paths])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return None
    out: list[dict[str, Any]] = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t", 2)
        if len(parts) != 3:
            continue
        adds_s, dels_s, path = parts
        adds = int(adds_s) if adds_s.isdigit() else 0
        dels = int(dels_s) if dels_s.isdigit() else 0
        out.append(
            {
                "path": path,
                "additions": adds,
                "deletions": dels,
                "lines": adds + dels,
            }
        )
    out.sort(key=lambda r: (-r["lines"], r["path"]))
    return out


def _compute_changes_after_approval(
    *,
    repo_root: Path,
    repo_dir: Path,
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    issue_num: int | None,
    head_oid: str,
    base_branch: str,
    changed_files: list[str],
    comments: list[dict[str, Any]],
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> dict[str, Any]:
    approved_oid, _ = _latest_adv_approval_oid(
        repo_root,
        pr_num,
        issue_num,
        comments,
        head_oid,
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    )
    if not approved_oid:
        return {"status": "no_approval", "approved_oid": None, "files": []}
    if head_oid and head_oid.lower().startswith(approved_oid.lower()):
        return {"status": "unchanged", "approved_oid": approved_oid, "files": []}

    if is_pure_main_merge_since_adv_lgtm(
        repo_dir,
        approved_oid,
        head_oid,
        changed_files,
        base_branch=base_branch,
    ):
        return {"status": "pure_main_merge", "approved_oid": approved_oid, "files": []}

    changed_set = set(changed_files)
    diff_files: list[dict[str, Any]] | None = None
    if repo_dir.exists() and head_oid:
        has_commits = subprocess.run(
            ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{approved_oid}^{{commit}}"],
            capture_output=True,
            check=False,
        )
        if has_commits.returncode == 0:
            base_ref = f"origin/{base_branch}"
            has_base = subprocess.run(
                ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{base_ref}^{{commit}}"],
                capture_output=True,
                check=False,
            )
            log_args = [
                "git",
                "-C",
                str(repo_dir),
                "log",
                "--no-merges",
                "--name-only",
                "--format=",
                f"{approved_oid}..{head_oid}",
            ]
            if has_base.returncode == 0:
                log_args.append(f"^{base_ref}")
            log_proc = subprocess.run(log_args, capture_output=True, text=True, check=False)
            touched_paths = (
                sorted({ln.strip() for ln in log_proc.stdout.splitlines() if ln.strip()})
                if log_proc.returncode == 0
                else []
            )
            if changed_set:
                touched_paths = [p for p in touched_paths if p in changed_set]
            if touched_paths:
                diff_files = _git_numstat_for_range(
                    repo_dir, f"{approved_oid}..{head_oid}", touched_paths
                )
            else:
                raw_diff = _git_numstat_for_range(repo_dir, f"{approved_oid}..{head_oid}")
                if raw_diff is not None:
                    diff_files = (
                        [f for f in raw_diff if f["path"] in changed_set]
                        if changed_set
                        else raw_diff
                    )

    diff_unavailable = False
    if diff_files is None and head_oid:
        try:
            cmp_data = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/compare/{approved_oid}...{head_oid}",
                host=remote.host,
            )
            if isinstance(cmp_data, dict) and isinstance(cmp_data.get("files"), list):
                normalized = _normalize_pr_files(cmp_data["files"])
                diff_files = [
                    {
                        "path": f["path"],
                        "additions": f["additions"],
                        "deletions": f["deletions"],
                        "lines": f["lines"],
                    }
                    for f in normalized
                    if not changed_set or f["path"] in changed_set
                ]
                diff_files.sort(key=lambda r: (-r["lines"], r["path"]))
            else:
                diff_unavailable = True
                diff_files = []
        except Exception:
            diff_unavailable = True
            diff_files = []
    elif diff_files is None:
        diff_unavailable = True

    return {
        "status": "changed",
        "approved_oid": approved_oid,
        "files": diff_files or [],
        "diff_unavailable": diff_unavailable,
    }


def _update_fence(fence: str | None, line: str) -> tuple[str | None, bool]:
    """Track Markdown code fences so `#` comments inside code blocks never count as headings."""
    match = _FENCE_RE.match(line)
    if fence is not None:
        if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= len(fence):
            return None, True
        return fence, True
    if match:
        return match.group(1), True
    return None, False


def _mask_inline_code_spans(line: str) -> tuple[str, str, list[str]]:
    """Mask CommonMark inline code spans so tags inside backticks stay untouched."""
    spans: list[str] = []
    marker = "\x00CODESPAN"
    while marker in line:
        marker += "_"

    def _repl(match: re.Match[str]) -> str:
        idx = len(spans)
        spans.append(match.group(0))
        return f"{marker}{idx}\x00"

    return _INLINE_CODE_SPAN_RE.sub(_repl, line), marker, spans


def _unmask_inline_code_spans(line: str, marker: str, spans: list[str]) -> str:
    for idx, raw in enumerate(spans):
        line = line.replace(f"{marker}{idx}\x00", raw)
    return line


def _strip_details_wrapper_tags(line: str) -> str:
    """Remove `<details>` and `<summary>` wrapper markup while preserving inline code spans."""
    masked, marker, spans = _mask_inline_code_spans(line)
    cleaned = _SUMMARY_LINE_RE.sub("", masked)
    cleaned = _DETAILS_SUMMARY_TAG_RE.sub("", cleaned)
    return _unmask_inline_code_spans(cleaned, marker, spans)


def _extract_markdown_section_lines(markdown_text: str, heading_re: re.Pattern[str]) -> list[str]:
    """Extract lines under a Markdown heading at top level or inside `<details>` blocks."""
    lines = (markdown_text or "").replace("\r\n", "\n").splitlines()
    in_section = False
    section_level = 0
    section_details_depth = 0
    details_depth = 0
    collected: list[str] = []
    fence: str | None = None
    for line in lines:
        fence, fenced = _update_fence(fence, line)
        if fenced:
            continue
        masked, marker, spans = _mask_inline_code_spans(line)
        opens = len(_DETAILS_OPEN_RE.findall(masked))
        closes = len(_DETAILS_CLOSE_RE.findall(masked))
        next_depth = max(0, details_depth + opens - closes)
        stripped_line = line.strip()
        heading = _ANY_HEADING_RE.match(stripped_line)
        if heading:
            level = len(heading.group(1))
            if heading_re.match(stripped_line):
                in_section = True
                section_level = level
                section_details_depth = details_depth + opens
                details_depth = next_depth
                if details_depth < section_details_depth:
                    break
                continue
            if in_section and level <= section_level:
                break
        if in_section:
            cleaned = _SUMMARY_LINE_RE.sub("", masked)
            cleaned = _DETAILS_SUMMARY_TAG_RE.sub("", cleaned)
            cleaned = _unmask_inline_code_spans(cleaned, marker, spans)
            if cleaned.strip():
                collected.append(cleaned)
            elif not stripped_line:
                collected.append("")
            if next_depth < section_details_depth:
                break
        details_depth = next_depth
    return collected


def _parse_pr_acceptance_mapping(pr_body: str) -> list[dict[str, Any]]:
    collected = _extract_markdown_section_lines(pr_body, _CHECK_HEADING_RE)

    items: list[dict[str, Any]] = []
    for line in collected:
        match = _MAPPING_LINE_RE.match(line)
        if not match:
            continue
        label = match.group(1).strip()
        rhs = match.group(2).strip()
        raw_parts = [p.strip().strip("`") for p in re.split(r"[,;]", rhs)]
        files = [p for p in raw_parts if p]
        if files:
            items.append({"check": label, "files": files})
    return items


def _fetch_ticket_details(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    issue_num: int | None,
) -> tuple[str, list[str]]:
    if issue_num is None or issue_num <= 0:
        return "", []
    source = resolve_backlog_source(repo_root, cfg)
    if source == "local":
        for rec in load_local_markdown_tickets(repo_root, cfg):
            if rec.get("number") == issue_num:
                labels = [str(x).strip() for x in (rec.get("labels") or []) if str(x).strip()]
                return str(rec.get("body") or ""), labels
        return "", []
    if source == "command":
        for rec in load_command_tickets(repo_root, cfg):
            if rec.get("number") == issue_num:
                labels = [str(x).strip() for x in (rec.get("labels") or []) if str(x).strip()]
                return str(rec.get("body") or ""), labels
        return "", []
    try:
        iss = cli_attr("gh_rest_json", gh_rest_json)(
            gh_cli,
            f"repos/{remote.owner}/{remote.name}/issues/{issue_num}",
            host=remote.host,
        )
        if isinstance(iss, dict) and "pull_request" not in iss:
            labels = [
                str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                for lbl in (iss.get("labels") or [])
                if lbl
            ]
            return str(iss.get("body") or ""), [x for x in labels if x]
    except Exception:
        return "", []
    return "", []


def _fetch_ticket_body(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    issue_num: int | None,
) -> str:
    body, _labels = _fetch_ticket_details(repo_root, cfg, remote, gh_cli, issue_num)
    return body


def _extract_ticket_numbered_checks(ticket_body: str) -> list[str]:
    scoped = _extract_markdown_section_lines(ticket_body, _TICKET_CHECK_HEADING_RE)
    if not scoped:
        return []
    checks: list[str] = []
    for line in scoped:
        m = _NUMBERED_ITEM_RE.match(line)
        if m:
            checks.append(m.group(1).strip())
    return checks


def _clean_blocking_issue_text(raw: str) -> str:
    """Strip agent blocker markup such as `**B1 (...):**` and `[ORIGIN: ...]` tags."""
    cleaned = str(raw or "").strip()
    cleaned = _B_PREFIX_RE.sub("", cleaned)
    cleaned = _ORIGIN_INLINE_RE.sub(" ", cleaned)
    cleaned = " ".join(cleaned.split())
    return cleaned.lstrip(":").strip()


def _extract_prior_blocking_issues(
    comments: list[dict[str, Any]],
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for cm, parsed, _when in _verdict_comments_in_order(
        comments,
        "adversarial",
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    ):
        if parsed.get("verdict") != VERDICT_CHANGES_NEEDED:
            continue
        body = str(cm.get("body") or "")
        lines = body.replace("\r\n", "\n").splitlines()
        round_num: int | None = None
        for ln in lines[:4]:
            rm = _ROUND_NUM_RE.search(ln)
            if rm:
                round_num = int(rm.group(1) or rm.group(2))
                break
        commit = parsed["shas"][0] if parsed.get("shas") else None

        in_blocking = False
        blocking_lines: list[str] = []
        for raw_ln in lines:
            stripped = raw_ln.strip()
            if _BLOCKING_LABEL_RE.match(stripped):
                in_blocking = True
                continue
            if in_blocking:
                if not stripped:
                    if blocking_lines:
                        break
                    continue
                if _ANY_HEADING_RE.match(stripped):
                    break
                if stripped.startswith(("-", "*", "+")) or re.match(r"^\d+[.)]\s", stripped):
                    blocking_lines.append(re.sub(r"^(?:[-+*]|\d+[.)])\s+", "", stripped))
                elif blocking_lines:
                    blocking_lines[-1] = f"{blocking_lines[-1]} {stripped}"

        if not blocking_lines:
            fallback = str(parsed.get("line") or "").strip()
            if fallback:
                blocking_lines = [fallback]

        for item_txt in blocking_lines:
            files: list[str] = []
            for tok in _PATH_TOKEN_RE.findall(item_txt):
                cleaned = tok.strip("`.,:;()[]")
                if "/" in cleaned or cleaned.endswith((".py", ".js", ".mjs", ".ts", ".md", ".sql")):
                    if cleaned not in files:
                        files.append(cleaned)
            summary_txt = _clean_blocking_issue_text(item_txt) or item_txt
            findings.append(
                {
                    "round": round_num,
                    "commit": commit,
                    "files": files,
                    "summary": summary_txt,
                }
            )
    return findings


def _load_matching_past_escapes(
    repo_root: Path,
    remote: RemoteRepoInfo,
    pr_num: int,
    changed_files: list[str],
) -> tuple[dict[str, Any], list[str]]:
    warnings: list[str] = []
    escapes_path = (repo_root / DEFAULT_RUNTIME_REL / "human_escapes.jsonl").resolve()
    if not escapes_path.exists():
        return {"total_matches": 0, "shown": [], "overflow_count": 0}, warnings
    if not escapes_path.is_file():
        warnings.append("Past human-review records path exists but is not a regular file.")
        return {"total_matches": 0, "shown": [], "overflow_count": 0}, warnings
    try:
        raw_text = escapes_path.read_text(encoding="utf-8")
    except OSError as exc:
        warnings.append(f"Past human-review records could not be read: {exc}")
        return {"total_matches": 0, "shown": [], "overflow_count": 0}, warnings

    changed_set = set(changed_files)
    malformed = 0
    matches: list[tuple[float, int, dict[str, Any]]] = []
    for raw_ln in raw_text.splitlines():
        if not raw_ln.strip():
            continue
        try:
            obj = json.loads(raw_ln)
        except json.JSONDecodeError:
            malformed += 1
            continue
        if not isinstance(obj, dict):
            malformed += 1
            continue
        if (
            remote.repo_slug
            and obj.get("repo_slug")
            and str(obj.get("repo_slug")) != remote.repo_slug
        ):
            continue
        raw_pr = obj.get("pr")
        if raw_pr is None:
            rec_pr = 0
        elif isinstance(raw_pr, int) and not isinstance(raw_pr, bool):
            rec_pr = raw_pr
        elif isinstance(raw_pr, str) and raw_pr.strip().isdigit():
            rec_pr = int(raw_pr.strip())
        else:
            malformed += 1
            continue
        raw_fix_files = obj.get("fix_files")
        raw_pr_files = obj.get("pr_changed_files")
        if (raw_fix_files is not None and not isinstance(raw_fix_files, list)) or (
            raw_pr_files is not None and not isinstance(raw_pr_files, list)
        ):
            malformed += 1
            continue
        if rec_pr == pr_num:
            continue
        explicit_class = str(obj.get("classification") or "").lower()
        if explicit_class != "escape" and classify_stored_escape(obj)[0] != "escape":
            continue
        rec_files = {
            str(p).strip()
            for p in [*(raw_fix_files or []), *(raw_pr_files or [])]
            if str(p).strip()
        }
        intersect = sorted(rec_files & changed_set)
        if not intersect:
            continue

        finding = str(obj.get("finding") or "").strip()
        if not finding and isinstance(obj.get("findings"), list):
            for item in obj["findings"]:
                if isinstance(item, dict) and str(item.get("summary") or item.get("body") or ""):
                    finding = str(item.get("summary") or item.get("body") or "").strip()
                    break
        if not finding and isinstance(obj.get("reviewer_comments"), list):
            for cm in obj["reviewer_comments"]:
                if isinstance(cm, dict) and str(cm.get("body") or "").strip():
                    finding = str(cm.get("body") or "").strip()
                    break
        if not finding:
            finding = str(obj.get("reason") or obj.get("title") or "(no finding recorded)").strip()

        cause = str(obj.get("cause") or obj.get("rule") or "unspecified").strip()
        ts_dt = parse_iso_timestamp(obj.get("updated_at") or obj.get("ts"))
        ts_epoch = ts_dt.timestamp() if ts_dt is not None else 0.0
        matches.append(
            (
                ts_epoch,
                rec_pr,
                {
                    "pr": rec_pr,
                    "cause": cause,
                    "finding": finding,
                    "matched_files": intersect,
                },
            )
        )

    if malformed:
        warnings.append(
            f"Past human-review log contains {malformed} malformed line(s) that were skipped."
        )
    matches.sort(key=lambda item: (item[0], item[1]), reverse=True)
    total = len(matches)
    shown = [item[2] for item in matches[:MAX_PAST_ESCAPES_SHOWN]]
    return {
        "total_matches": total,
        "shown": shown,
        "overflow_count": max(0, total - MAX_PAST_ESCAPES_SHOWN),
    }, warnings


def _current_gh_login(gh_cli: str, host: str) -> str | None:
    try:
        user = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, "user", host=host)
        if isinstance(user, dict) and isinstance(user.get("login"), str):
            login = user["login"].strip()
            return login or None
    except Exception:
        return None
    return None


def _find_existing_reading_guide_comment_id(
    comments: list[dict[str, Any]],
    remote: RemoteRepoInfo,
    gh_cli: str,
) -> int | None:
    anchored = [
        cm
        for cm in comments
        if isinstance(cm.get("id"), int)
        and str(cm.get("body") or "").lstrip().startswith(READING_GUIDE_MARKER)
    ]
    if not anchored:
        return None
    login = _current_gh_login(gh_cli, remote.host)
    if login:
        login_lower = login.lower()
        anchored = [
            cm
            for cm in anchored
            if str((cm.get("author") or {}).get("login") or "").strip().lower() == login_lower
        ]
        if not anchored:
            return None
    anchored.sort(
        key=lambda cm: (
            parse_iso_timestamp(cm.get("created_at") or cm.get("createdAt"))
            or datetime.max.replace(tzinfo=UTC),
            int(cm["id"]),
        )
    )
    return int(anchored[0]["id"])


def _resolve_local_diff_base(repo_dir: Path, base_branch: str, head_oid: str) -> str | None:
    """Return a verified local base ref when both base and head commits exist on disk."""
    if not repo_dir.exists() or not head_oid:
        return None
    head_ok = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{head_oid}^{{commit}}"],
        capture_output=True,
        check=False,
    )
    if head_ok.returncode != 0:
        return None
    for ref in (f"origin/{base_branch}", base_branch):
        if not ref:
            continue
        base_ok = subprocess.run(
            ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{ref}^{{commit}}"],
            capture_output=True,
            check=False,
        )
        if base_ok.returncode == 0:
            return ref
    return None


def _change_block_is_whitespace_only(
    removed: list[str], added: list[str], *, allow_leading_indent: bool = False
) -> bool:
    """Return True iff non-blank lines pair 1:1 with only outer/trailing whitespace diffs."""
    rem_nonblank = [s for s in removed if s.strip()]
    add_nonblank = [s for s in added if s.strip()]
    if not rem_nonblank and not add_nonblank:
        return True
    if len(rem_nonblank) != len(add_nonblank):
        return False
    for old_ln, new_ln in zip(rem_nonblank, add_nonblank, strict=True):
        if allow_leading_indent:
            if old_ln.strip() != new_ln.strip():
                return False
        elif old_ln.rstrip() != new_ln.rstrip():
            return False
    return True


def _patch_is_whitespace_only(patch: str, *, allow_leading_indent: bool = False) -> bool:
    """Return True when every diff hunk changes only blank lines or outer whitespace."""
    if not patch:
        return False
    removed: list[str] = []
    added: list[str] = []
    saw_change = False

    def _flush() -> bool:
        nonlocal removed, added
        if not removed and not added:
            return True
        ok = _change_block_is_whitespace_only(
            removed, added, allow_leading_indent=allow_leading_indent
        )
        removed = []
        added = []
        return ok

    for ln in patch.splitlines():
        if ln.startswith(("+++", "---", "@@", "diff --git", "index ", " ")):
            if not _flush():
                return False
            continue
        if ln.startswith("\\"):
            continue
        if ln.startswith("-"):
            saw_change = True
            removed.append(ln[1:])
        elif ln.startswith("+"):
            saw_change = True
            added.append(ln[1:])
        elif ln:
            return False
    if not _flush():
        return False
    return saw_change


def _is_python_ast_equivalent(
    repo_dir: Path, base_ref: str, head_oid: str, path: str
) -> bool | None:
    """Compare Python ASTs across merge-base and head; None if absent, False on error/mismatch."""
    try:
        mb_proc = subprocess.run(
            ["git", "-C", str(repo_dir), "merge-base", base_ref, head_oid],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        mb_oid = mb_proc.stdout.strip()
        if mb_proc.returncode != 0 or not mb_oid:
            return None
        old_proc = subprocess.run(
            ["git", "-C", str(repo_dir), "show", f"{mb_oid}:{path}"],
            capture_output=True,
            timeout=15,
            check=False,
        )
        new_proc = subprocess.run(
            ["git", "-C", str(repo_dir), "show", f"{head_oid}:{path}"],
            capture_output=True,
            timeout=15,
            check=False,
        )
    except (subprocess.TimeoutExpired, OSError):
        return False
    old_ok = old_proc.returncode == 0
    new_ok = new_proc.returncode == 0
    if not old_ok and not new_ok:
        return None
    if not old_ok or not new_ok:
        return False
    try:
        old_src = old_proc.stdout.decode("utf-8")
        new_src = new_proc.stdout.decode("utf-8")
        old_tree = ast.parse(old_src)
        new_tree = ast.parse(new_src)
        return ast.dump(old_tree, include_attributes=False) == ast.dump(
            new_tree, include_attributes=False
        )
    except (UnicodeDecodeError, SyntaxError, ValueError, RecursionError):
        return False


def _is_whitespace_only_diff(
    path: str,
    status: str,
    *,
    patch: str,
    repo_dir: Path,
    base_ref: str | None,
    head_oid: str,
) -> bool:
    """Detect formatting-only modified files conservatively (AST for Python, strict else)."""
    if status.lower() in {"added", "deleted", "removed", "renamed", "copied"}:
        return False
    ext = Path(path).suffix.lower()
    is_python_ast = ext in _PYTHON_AST_EXTS
    # Leading indentation can change string values inside multiline templates, heredocs,
    # YAML blocks, and raw strings, so non-Python files only skip trailing/blank-line diffs.
    if base_ref and head_oid:
        if is_python_ast:
            ast_eq = _is_python_ast_equivalent(repo_dir, base_ref, head_oid, path)
            if ast_eq is not None:
                return ast_eq
        else:
            try:
                proc = subprocess.run(
                    [
                        "git",
                        "-C",
                        str(repo_dir),
                        "diff",
                        "--unified=0",
                        "--no-color",
                        f"{base_ref}...{head_oid}",
                        "--",
                        path,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )
            except (subprocess.TimeoutExpired, OSError):
                return False
            if proc.returncode == 0 and proc.stdout.strip():
                return _patch_is_whitespace_only(proc.stdout, allow_leading_indent=False)
    return _patch_is_whitespace_only(patch, allow_leading_indent=False)


def _diff_lines_are_pure_wiring(diff_text: str) -> bool:
    """Return True when non-blank/non-comment changed lines are strictly import/export wiring."""
    changed: list[str] = []
    for ln in diff_text.splitlines():
        if ln.startswith(("+++", "---", "@@", "diff --git", "index ")):
            continue
        if ln.startswith(("+", "-")):
            changed.append(ln[1:])

    cleaned_lines: list[str] = []
    for raw in changed:
        stripped = raw.strip()
        if not stripped or stripped.startswith(("#", "//", "/*", "*")):
            continue
        cleaned_lines.append(stripped)
    if not cleaned_lines:
        return False

    bracket_depth = 0
    in_wiring_block = False
    for line in cleaned_lines:
        if _CODE_CONTROL_RE.search(line):
            return False
        opens = line.count("(") + line.count("{") + line.count("[")
        closes = line.count(")") + line.count("}") + line.count("]")
        if _WIRING_START_RE.match(line):
            bracket_depth = max(0, opens - closes)
            in_wiring_block = bracket_depth > 0
            continue
        if in_wiring_block:
            bracket_depth = max(0, bracket_depth + opens - closes)
            if bracket_depth == 0:
                in_wiring_block = False
            continue
        if re.match(r"^[A-Za-z0-9_.*,\s{}()\[\]\"':;]+$", line) and (
            line.endswith(",") or line.startswith(("from ", "} from "))
        ):
            continue
        return False
    return True


def _is_thin_wiring_edit(
    path: str,
    status: str,
    lines: int,
    *,
    patch: str,
    repo_dir: Path,
    base_ref: str | None,
    head_oid: str,
) -> bool:
    """Return True for pure import/re-export wiring edits (<= 30 lines)."""
    if lines > 30:
        return False
    if status.lower() in {"deleted", "removed"} or lines <= 0:
        return False

    diff_text = ""
    if base_ref and head_oid:
        proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_dir),
                "diff",
                "--unified=0",
                f"{base_ref}...{head_oid}",
                "--",
                path,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            diff_text = proc.stdout
    if not diff_text:
        diff_text = patch
    return bool(diff_text) and _diff_lines_are_pure_wiring(diff_text)


def _language_group(path: str) -> str:
    return _LANG_GROUP_BY_EXT.get(Path(path).suffix.lower(), "other")


def _subsystem_prefix(path: str) -> str:
    parts = Path(_strip_dot_slash(path)).parts
    if len(parts) >= 3:
        return "/".join(parts[:2])
    return ""


def _is_missing_test_candidate(path: str, group: str, bucket: str) -> bool:
    if bucket != "source":
        return False
    if group in {"core_logic", "ui"}:
        return True
    if group == "sensitive":
        return Path(path).suffix.lower() in _EXECUTABLE_CODE_EXTS
    return False


def _find_unmatched_candidates(
    *,
    candidates: list[str],
    test_paths: list[str],
    pr_files_by_path: dict[str, dict[str, Any]],
    mapped_checks: list[dict[str, Any]],
    repo_dir: Path,
) -> list[str]:
    """Compute clearly uncovered substantive code files using Decision A rules."""
    if not candidates:
        return []
    if not test_paths:
        return sorted(candidates)

    test_set = set(test_paths)
    test_stems = {_test_stem(p) for p in test_paths}
    candidate_stems = {_source_stem(c) for c in candidates}

    acceptance_paired: set[str] = set()
    for item in mapped_checks:
        item_files = {_strip_dot_slash(str(p)) for p in (item.get("files") or [])}
        if item_files & test_set:
            acceptance_paired.update(item_files)

    test_contents: list[str] = []
    test_langs: set[str] = set()
    behavioral_langs: set[str] = set()
    for tp in test_paths:
        lang = _language_group(tp)
        test_langs.add(lang)
        if _test_stem(tp) not in candidate_stems:
            behavioral_langs.add(lang)
        chunks: list[str] = []
        disk_path = repo_dir / tp
        if disk_path.is_file():
            try:
                chunks.append(disk_path.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                pass
        patch = str((pr_files_by_path.get(tp) or {}).get("patch") or "")
        if patch:
            chunks.append(patch)
        if chunks:
            test_contents.append("\n".join(chunks))

    combined_test_text = "\n".join(test_contents)
    covered: set[str] = set()
    covered_subsystems_by_lang: dict[str, set[str]] = {}

    for cand in candidates:
        stem = _source_stem(cand)
        is_cov = False
        if stem in test_stems or cand in acceptance_paired:
            is_cov = True
        elif combined_test_text:
            if cand in combined_test_text or (
                len(stem) >= 3
                and re.search(
                    rf"(?<![A-Za-z0-9_]){re.escape(stem)}(?![A-Za-z0-9_])",
                    combined_test_text,
                )
            ):
                is_cov = True
        if is_cov:
            covered.add(cand)
            sub = _subsystem_prefix(cand)
            if sub:
                covered_subsystems_by_lang.setdefault(_language_group(cand), set()).add(sub)

    for cand in candidates:
        if cand in covered:
            continue
        lang = _language_group(cand)
        if lang not in test_langs:
            continue
        sub = _subsystem_prefix(cand)
        if lang in behavioral_langs or (sub and sub in covered_subsystems_by_lang.get(lang, set())):
            covered.add(cand)

    return sorted(c for c in candidates if c not in covered)


def _parse_review_notes_section(markdown_text: str) -> dict[str, Any]:
    """Parse optional fence-aware `### Review notes` block from PR body or review comment."""
    collected = _extract_markdown_section_lines(markdown_text, _REVIEW_NOTES_HEADING_RE)

    explicit_summary = ""
    prose_lines: list[str] = []
    file_notes: dict[str, str] = {}
    focus_places: list[dict[str, Any]] = []
    round1_fix_notes: list[str] = []

    for raw in collected:
        stripped = raw.strip()
        if not stripped:
            continue
        fix_match = re.match(
            r"^(?:[-+*]\s+)?(?:\*\*)?(?:Round\s*1\s*fix(?:es)?|Fixes?)(?:\*\*)?\s*[:—–-]\s*(.+)$",
            stripped,
            re.IGNORECASE,
        )
        if fix_match:
            val = fix_match.group(1).strip()
            if val:
                round1_fix_notes.append(val)
            continue

        sum_match = re.match(
            r"^(?:[-+*]\s+)?(?:\*\*)?(?:Summary|Bottom\s+line)(?:\*\*)?\s*[:—–-]\s*(.+)$",
            stripped,
            re.IGNORECASE,
        )
        if sum_match:
            explicit_summary = sum_match.group(1).strip()
            continue

        focus_match = re.match(
            r"^(?:[-+*]|\d+[.)])\s+`?([^`:\s]+):L?(\d+)`?\s*[:—–-]\s*(.+)$",
            stripped,
        )
        if focus_match:
            fpath = normalize_focus_path(focus_match.group(1))
            line_num = int(focus_match.group(2))
            raw_note = focus_match.group(3)
            note = clean_focus_note(raw_note, max_len=MAX_FOCUS_NOTE_LEN)
            if fpath and line_num > 0 and note:
                file_notes.setdefault(fpath, note)
                if len(focus_places) < MAX_FOCUS_ITEMS:
                    focus_places.append({"path": fpath, "line": line_num, "note": note})
            continue

        file_match = re.match(
            r"^(?:[-+*]\s+)?`?([A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+)`?\s*[:—–-]\s*(.+)$",
            stripped,
        )
        if file_match:
            fpath = _strip_dot_slash(file_match.group(1))
            note = file_match.group(2).strip()
            if fpath and note:
                file_notes[fpath] = note
            continue

        if not stripped.startswith(("-", "*", "+")):
            prose_lines.append(stripped)

    summary = explicit_summary or " ".join(prose_lines).strip()
    return {
        "summary": summary,
        "file_notes": file_notes,
        "focus_places": focus_places,
        "round1_fix_notes": round1_fix_notes,
    }


def _select_pr_reviewer_focus(
    repo_root: Path,
    *,
    pr_num: int,
    issue_num: int | None,
    comments: list[dict[str, Any]],
    head_oid: str,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Select reviewer focus items from trusted PR comments and local transitions.

    Newest adversarial review for the current head commit wins (never falling back past a
    newer head review with zero focus items). If none exists for the current head commit,
    falls back to the newest adversarial review for a prior commit of the same change.
    """
    comment_head: list[tuple[int, datetime | None, list[dict[str, Any]]]] = []
    comment_prior: list[tuple[int, datetime | None, str, list[dict[str, Any]]]] = []
    for idx, (cm, parsed, when) in enumerate(
        _verdict_comments_in_order(
            comments,
            "adversarial",
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        )
    ):
        if parsed.get("verdict") not in {VERDICT_LGTM, VERDICT_CHANGES_NEEDED}:
            continue
        focus = _parse_review_notes_section(str(cm.get("body") or ""))["focus_places"]
        shas = [str(s).strip() for s in (parsed.get("shas") or []) if str(s).strip()]
        if head_oid and any(_same_commit_oid(s, head_oid) for s in shas):
            comment_head.append((idx, when, focus))
        else:
            commit_ref = _verdict_commit_for_head(shas, head_oid) or (shas[-1] if shas else "")
            comment_prior.append(
                (idx, when, commit_ref[:7] if commit_ref else "prior commit", focus)
            )

    tx_head: list[tuple[int, datetime | None, list[dict[str, Any]]]] = []
    tx_prior: list[tuple[int, datetime | None, str, list[dict[str, Any]]]] = []
    active_tx: list[tuple[int, dict[str, Any]]] = []
    for idx, rec in enumerate(_all_transition_records(repo_root)):
        rec_pr = rec.get("pr")
        rec_issue = rec.get("issue")
        matches_target = (rec_pr == pr_num) or (
            rec_pr is None and issue_num is not None and rec_issue == issue_num
        )
        if not matches_target:
            continue
        ev = str(rec.get("event") or "").strip().upper()
        if ev == "REOPENED":
            active_tx = []
            continue
        if ev in FOCUS_EVENTS:
            active_tx.append((idx, rec))
    for idx, rec in active_tx:
        rec_head = str(rec.get("head_oid") or "").strip()
        when = parse_iso_timestamp(rec.get("ts"))
        focus = _extract_stored_focus_items(rec.get("focus"))
        if head_oid and _same_commit_oid(rec_head, head_oid):
            tx_head.append((idx, when, focus))
        else:
            tx_prior.append(
                (idx, when, rec_head[:7] if len(rec_head) >= 7 else "prior commit", focus)
            )

    if comment_head:
        return comment_head[-1][2], None
    if tx_head:
        return tx_head[-1][2], None
    if comment_prior and tx_prior:
        c_when = comment_prior[-1][1]
        t_when = tx_prior[-1][1]
        if t_when is not None and (c_when is None or t_when > c_when):
            return tx_prior[-1][3], tx_prior[-1][2]
        return comment_prior[-1][3], comment_prior[-1][2]
    if comment_prior:
        return comment_prior[-1][3], comment_prior[-1][2]
    if tx_prior:
        return tx_prior[-1][3], tx_prior[-1][2]
    return [], None


def _collect_review_notes(
    pr_body: str,
    comments: list[dict[str, Any]],
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> dict[str, Any]:
    """Combine PR body and latest approving adversarial review `### Review notes` (review wins)."""
    pr_notes = _parse_review_notes_section(pr_body)
    adv_comments = [
        cm
        for cm, parsed, _when in _verdict_comments_in_order(
            comments,
            "adversarial",
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        )
        if parsed.get("verdict") == VERDICT_LGTM
    ]
    adv_notes = (
        _parse_review_notes_section(str(adv_comments[-1].get("body") or ""))
        if adv_comments
        else {"summary": "", "file_notes": {}, "round1_fix_notes": []}
    )
    summary = adv_notes["summary"] or pr_notes["summary"]
    file_notes = {**pr_notes["file_notes"], **adv_notes["file_notes"]}
    round1_fix_notes = adv_notes["round1_fix_notes"] or pr_notes["round1_fix_notes"]
    sources: list[str] = []
    if pr_notes["summary"] or pr_notes["file_notes"] or pr_notes["round1_fix_notes"]:
        sources.append("pr_body")
    if adv_notes["summary"] or adv_notes["file_notes"] or adv_notes["round1_fix_notes"]:
        sources.append("approving_review")
    return {
        "summary": summary,
        "file_notes": file_notes,
        "round1_fix_notes": round1_fix_notes,
        "sources": sources,
    }


def _default_what_changed_sentence(pr_title: str, group_stats: dict[str, dict[str, int]]) -> str:
    """Build a short deterministic plain-English summary when `### Review notes` is absent."""
    clean_title = re.sub(r"\s*\(#\d+\)\s*$", "", str(pr_title or "").strip())
    clean_title = re.sub(r"^[a-z]+(?:\([^)]+\))?:\s*", "", clean_title, flags=re.IGNORECASE)
    parts: list[str] = []
    if group_stats["sensitive"]["files"]:
        parts.append("sensitive paths")
    if group_stats["core_logic"]["files"]:
        parts.append("core logic")
    if group_stats["ui"]["files"]:
        parts.append("UI files")
    if group_stats["boilerplate_docs"]["files"]:
        parts.append("docs/boilerplate")
    if group_stats["tests"]["files"]:
        parts.append("tests")
    scope = ", ".join(parts) if parts else "the repository"
    if clean_title:
        lead = clean_title[0].upper() + clean_title[1:]
        if not lead.endswith("."):
            lead += "."
        return f"Changes {scope}: {lead}"
    return f"Updates {scope}."


def _format_bottom_line(
    *,
    size_breakdown: dict[str, Any],
    pr_title: str,
    review_notes: dict[str, Any],
) -> str:
    """Format the opening plain-English bottom line separating product code from tests/docs."""
    total_lines = int(size_breakdown["total_lines"])
    prod = size_breakdown["product_code"]
    tst = size_breakdown["tests"]
    bp = size_breakdown["boilerplate_docs"]
    lck = size_breakdown["lockfiles"]
    gen = size_breakdown["generated"]
    test_pct = int(size_breakdown["test_pct"])

    if total_lines == 0:
        headline = "**Bottom line:** No changed lines reported."
    else:
        clauses: list[str] = []
        if prod["files"] > 0:
            clauses.append(
                f"{prod['lines']:,} product-code lines across {_format_file_unit(prod['files'])}"
            )
        if tst["files"] > 0:
            clauses.append(
                f"{tst['lines']:,} test lines in {_format_file_unit(tst['files'])} "
                f"({test_pct}% of the diff)"
            )
        if bp["files"] > 0:
            clauses.append(
                f"{bp['lines']:,} docs/boilerplate lines in {_format_file_unit(bp['files'])}"
            )
        if lck["files"] > 0:
            clauses.append(f"{lck['lines']:,} lockfile lines in {_format_file_unit(lck['files'])}")
        if gen["files"] > 0:
            clauses.append(f"{gen['lines']:,} generated lines in {_format_file_unit(gen['files'])}")
        headline = f"**Bottom line:** {', '.join(clauses)} ({total_lines:,} total lines)."

    what_changed = review_notes.get("summary") or _default_what_changed_sentence(
        pr_title, size_breakdown["groups"]
    )
    safe_summary = escape_markdown_text(what_changed, max_len=320)
    return f"{headline} {safe_summary}".strip()


def build_reading_guide_data(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    pr_num: int,
    *,
    issue_override: int | None = None,
    extra_roots: Sequence[Path] = (),
) -> dict[str, Any]:
    """Collect structured reading-guide sections for one pull request."""
    pr_meta = _fetch_pr_metadata(remote, gh_cli, pr_num)
    head_obj = pr_meta.get("head") or {}
    base_obj = pr_meta.get("base") or {}
    head_oid = str(head_obj.get("sha") or "")
    head_branch = str(head_obj.get("ref") or "")
    base_branch = str(base_obj.get("ref") or "") or _configured_base_branch(cfg)
    pr_title = str(pr_meta.get("title") or "")
    pr_body = str(pr_meta.get("body") or "")

    nit_nums = {
        int(v)
        for v in (cfg.get("nit_collector_issues") or {}).values()
        if isinstance(v, int) or (isinstance(v, str) and v.isdigit())
    }
    closing_issues, related_issues = extract_pr_issue_refs(pr_title, pr_body, head_branch, nit_nums)
    backlog_source = resolve_backlog_source(repo_root, cfg)
    if backlog_source == "github":
        closing_issues.discard(pr_num)
        related_issues.discard(pr_num)
    issue_num: int | None = issue_override if issue_override and issue_override > 0 else None
    if backlog_source == "github" and issue_num == pr_num:
        issue_num = None
    if issue_num is None:
        if closing_issues:
            issue_num = sorted(closing_issues)[0]
        elif related_issues:
            issue_num = sorted(related_issues)[0]

    raw_files, diff_readable = _fetch_paginated_rest_list_checked(
        remote, gh_cli, f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}/files"
    )
    files = _normalize_pr_files(raw_files)
    raw_comments, approval_readable = _fetch_paginated_rest_list_checked(
        remote, gh_cli, f"repos/{remote.owner}/{remote.name}/issues/{pr_num}/comments"
    )
    comments = _normalize_rest_comments(raw_comments)

    test_globs = [str(g) for g in (cfg.get("test_file_globs") or DEFAULT_CONFIG["test_file_globs"])]
    fast_track_globs = [
        str(g) for g in (cfg.get("fast_track_globs") or DEFAULT_CONFIG["fast_track_globs"])
    ]
    boilerplate_globs = [*fast_track_globs, *DEFAULT_BOILERPLATE_GLOBS]
    generated_globs = resolve_generated_file_globs(cfg)
    sensitive_globs, sensitive_enabled, is_custom_sensitive = resolve_sensitive_paths_config(cfg)
    local_base_ref = _resolve_local_diff_base(repo_dir, base_branch, head_oid)

    buckets: dict[str, dict[str, int]] = {
        "source": {"lines": 0, "files": 0},
        "tests": {"lines": 0, "files": 0},
        "lockfiles": {"lines": 0, "files": 0},
        "generated": {"lines": 0, "files": 0},
    }
    group_stats: dict[str, dict[str, int]] = {
        grp: {"lines": 0, "files": 0} for grp in HUMAN_GROUP_ORDER
    }
    group_rank = {grp: idx for idx, grp in enumerate(HUMAN_GROUP_ORDER)}

    sensitive_matched: list[str] = []
    reading_order: list[dict[str, Any]] = []
    test_paths: list[str] = []
    candidate_paths: list[str] = []
    product_code_lines = 0
    product_code_files = 0
    pr_files_by_path = {f["path"]: f for f in files}

    for f in files:
        path = f["path"]
        lines = int(f["lines"])
        status = str(f.get("status") or "modified")
        patch = str(f.get("patch") or "")
        bucket = _classify_file_bucket(path, test_globs=test_globs, generated_globs=generated_globs)
        buckets[bucket]["lines"] += lines
        buckets[bucket]["files"] += 1
        if bucket == "tests":
            test_paths.append(path)

        is_sensitive = bool(sensitive_enabled and matches_any_pattern(path, sensitive_globs))
        if is_sensitive:
            sensitive_matched.append(path)

        if bucket in {"lockfiles", "generated"} and not (is_custom_sensitive and is_sensitive):
            group = "lockfiles_generated"
        elif is_sensitive:
            group = "sensitive"
        elif bucket == "tests":
            group = "tests"
        elif (
            matches_any_pattern(path, boilerplate_globs)
            or _is_whitespace_only_diff(
                path,
                status,
                patch=patch,
                repo_dir=repo_dir,
                base_ref=local_base_ref,
                head_oid=head_oid,
            )
            or _is_thin_wiring_edit(
                path,
                status,
                lines,
                patch=patch,
                repo_dir=repo_dir,
                base_ref=local_base_ref,
                head_oid=head_oid,
            )
        ):
            group = "boilerplate_docs"
        elif matches_any_pattern(path, DEFAULT_UI_FILE_GLOBS):
            group = "ui"
        else:
            group = "core_logic"

        group_stats[group]["lines"] += lines
        group_stats[group]["files"] += 1
        if bucket == "source" and group in {"sensitive", "core_logic", "ui"}:
            product_code_lines += lines
            product_code_files += 1
        if _is_missing_test_candidate(path, group, bucket):
            candidate_paths.append(path)

        reading_order.append(
            {
                "path": path,
                "bucket": bucket,
                "group": group,
                "sensitive": is_sensitive,
                "additions": f["additions"],
                "deletions": f["deletions"],
                "lines": lines,
            }
        )

    reading_order.sort(key=lambda item: (group_rank[item["group"]], -item["lines"], item["path"]))
    total_lines = sum(b["lines"] for b in buckets.values())
    changed_file_paths = [f["path"] for f in files]

    test_pct = round(100 * buckets["tests"]["lines"] / total_lines) if total_lines > 0 else 0
    size_breakdown: dict[str, Any] = {
        "total_lines": total_lines,
        "total_files": len(files),
        **buckets,
        "product_code": {"lines": product_code_lines, "files": product_code_files},
        "ui": dict(group_stats["ui"]),
        "boilerplate_docs": dict(group_stats["boilerplate_docs"]),
        "test_pct": test_pct,
        "groups": group_stats,
    }

    trusted_logins = cli_attr("configured_trusted_logins", configured_trusted_logins)(cfg)
    viewer_cache: dict[tuple[str, str], str] = {}
    viewer_fn = cli_attr("resolve_viewer_login", resolve_viewer_login)

    def _viewer_login() -> str:
        return viewer_fn(remote, gh_cli, cache=viewer_cache)

    selected_focus, focus_prior_commit = _select_pr_reviewer_focus(
        repo_root,
        pr_num=pr_num,
        issue_num=issue_num,
        comments=comments,
        head_oid=head_oid,
        trusted_logins=trusted_logins,
        viewer_resolver=_viewer_login,
    )
    focus_map = _index_reviewer_focus(selected_focus, focus_prior_commit)

    for item in reading_order:
        path = item["path"]
        focus_hit = focus_map.get(path)
        plain_focusable = item["bucket"] not in {
            "tests",
            "lockfiles",
            "generated",
        } and not _is_style_or_asset(path)
        if focus_hit and plain_focusable:
            item["reviewer_focus"] = True
            item["focus_reason"] = focus_hit[1][0]
            item["_focus_order"] = focus_hit[0]

    reading_order.sort(
        key=lambda item: (
            int(item.get("_focus_order", 999)),
            group_rank[item["group"]],
            -item["lines"],
            item["path"],
        )
    )
    for item in reading_order:
        item.pop("_focus_order", None)

    changes_after = _compute_changes_after_approval(
        repo_root=repo_root,
        repo_dir=repo_dir,
        remote=remote,
        gh_cli=gh_cli,
        pr_num=pr_num,
        issue_num=issue_num,
        head_oid=head_oid,
        base_branch=base_branch,
        changed_files=changed_file_paths,
        comments=comments,
        trusted_logins=trusted_logins,
        viewer_resolver=_viewer_login,
    )

    ticket_body, ticket_labels = _fetch_ticket_details(repo_root, cfg, remote, gh_cli, issue_num)
    ticket_checks = _extract_ticket_numbered_checks(ticket_body)
    mapped_checks = _parse_pr_acceptance_mapping(pr_body)
    if mapped_checks:
        enriched_items: list[dict[str, Any]] = []
        for item in mapped_checks:
            chk_label = str(item["check"])
            desc = ""
            m_num = re.match(r"^Check\s+(\d+)$", chk_label.strip(), re.IGNORECASE)
            if m_num:
                idx = int(m_num.group(1)) - 1
                if 0 <= idx < len(ticket_checks):
                    desc = ticket_checks[idx]
            enriched_items.append(
                {
                    "check": chk_label,
                    "files": item["files"],
                    **({"description": desc} if desc else {}),
                }
            )
        acceptance_checks: dict[str, Any] = {
            "source": "pr_mapping",
            "items": enriched_items,
            "changed_test_files": sorted(test_paths),
        }
    else:
        acceptance_checks = {
            "source": "ticket_fallback" if (ticket_checks or test_paths) else "none",
            "items": [{"check": c, "files": []} for c in ticket_checks],
            "changed_test_files": sorted(test_paths),
        }

    zero_tests = len(test_paths) == 0
    unmatched_sources = _find_unmatched_candidates(
        candidates=candidate_paths,
        test_paths=test_paths,
        pr_files_by_path=pr_files_by_path,
        mapped_checks=mapped_checks,
        repo_dir=repo_dir,
    )

    prior_blocking = _extract_prior_blocking_issues(
        comments,
        trusted_logins=trusted_logins,
        viewer_resolver=_viewer_login,
    )
    past_escapes, escape_warnings = _load_matching_past_escapes(
        repo_root, remote, pr_num, changed_file_paths
    )
    review_notes = _collect_review_notes(
        pr_body,
        comments,
        trusted_logins=trusted_logins,
        viewer_resolver=_viewer_login,
    )
    existing_guide_comment_id = _find_existing_reading_guide_comment_id(comments, remote, gh_cli)
    guided_on = guided_review_enabled(cfg)
    existing_guided_comment_id = (
        find_existing_guided_review_comment_id(
            comments, remote, gh_cli, trusted_logins=trusted_logins
        )
        if guided_on
        else None
    )
    risk_band = cli_attr("evaluate_risk_band", evaluate_risk_band)(
        repo_root,
        repo_slug=remote.repo_slug,
        pr_num=pr_num,
        issue_num=issue_num,
        head_oid=head_oid,
        source_lines=buckets["source"]["lines"] if diff_readable else None,
        sensitive_paths_matched=sorted(sensitive_matched),
        changed_files=changed_file_paths,
        changes_after_approval=changes_after,
        comments=comments,
        diff_readable=diff_readable,
        approval_readable=approval_readable,
        pr_area_labels=ticket_labels,
        pr_title=pr_title,
        cfg=cfg,
        trusted_logins=trusted_logins,
        viewer_resolver=_viewer_login,
    )

    changes_clean = changes_after["status"] in {
        "unchanged",
        "pure_main_merge",
    } and not changes_after.get("diff_unavailable")
    past_escapes_clean = (past_escapes["total_matches"] == 0) and (len(escape_warnings) == 0)
    acceptance_checks_clean = not (
        acceptance_checks["source"] == "ticket_fallback"
        and bool(acceptance_checks["items"])
        and zero_tests
        and bool(candidate_paths)
    )
    missing_tests_warning = len(unmatched_sources) > 0
    checks_status = {
        "all_clear": (
            changes_clean
            and past_escapes_clean
            and acceptance_checks_clean
            and not missing_tests_warning
        ),
        "changes_after_approval_clean": changes_clean,
        "past_escapes_clean": past_escapes_clean,
        "acceptance_checks_clean": acceptance_checks_clean,
        "missing_tests_warning": missing_tests_warning,
    }

    file_groups: dict[str, list[dict[str, Any]]] = {}
    for grp in HUMAN_GROUP_ORDER:
        items = [r for r in reading_order if r["group"] == grp]
        if items:
            file_groups[grp] = items

    bottom_line = _format_bottom_line(
        size_breakdown=size_breakdown,
        pr_title=pr_title,
        review_notes=review_notes,
    )
    linked_tickets: set[int] = set(closing_issues) | set(related_issues)
    if issue_num is not None and issue_num > 0:
        linked_tickets.add(issue_num)
    guided_review_pr_url = (
        build_guided_review_pr_url(cfg.get("guided_review_url"), remote.repo_slug, pr_num)
        if guided_on
        else None
    )
    review_bundle = build_pr_review_bundle(
        repo_root,
        repo_dir,
        cfg,
        repo_slug=remote.repo_slug,
        pr_num=pr_num,
        base_branch=base_branch,
        head_branch=head_branch,
        head_oid=head_oid,
        local_base_ref=local_base_ref,
        pr_title=pr_title,
        pr_files=files,
        linked_tickets=linked_tickets,
        fallback_summary=review_notes.get("summary") or pr_title,
        extra_roots=extra_roots,
        reviewer_focus=(selected_focus, focus_prior_commit),
    )

    data: dict[str, Any] = {
        "pr": pr_num,
        "issue": issue_num,
        "title": pr_title,
        "head_oid": head_oid,
        "is_draft": bool(pr_meta.get("draft")),
        "marker": READING_GUIDE_MARKER,
        "existing_comment_id": existing_guide_comment_id,
        "existing_guided_review_comment_id": existing_guided_comment_id,
        "guided_review_url": guided_review_pr_url,
        "review_bundle": review_bundle,
        "bottom_line": bottom_line,
        "risk_band": risk_band,
        "diff_readable": diff_readable,
        "size_breakdown": size_breakdown,
        "sensitive_paths_enabled": sensitive_enabled,
        "sensitive_paths_matched": sorted(sensitive_matched),
        "reading_order": reading_order,
        "file_groups": file_groups,
        "changes_after_approval": changes_after,
        "unmatched_source_files": {
            "zero_test_files_changed": zero_tests,
            "files": unmatched_sources,
        },
        "acceptance_checks": acceptance_checks,
        "prior_blocking_issues": prior_blocking,
        "past_escapes": past_escapes,
        "checks_status": checks_status,
        "review_notes": review_notes,
        "warnings": escape_warnings,
    }
    data["markdown"] = render_reading_guide_markdown(data)
    return data


def _format_count_unit(count: int, singular: str, plural: str | None = None) -> str:
    word = singular if count == 1 else (plural or f"{singular}s")
    return f"{count:,} {word}"


def _format_file_unit(count: int) -> str:
    return _format_count_unit(count, "file")


def render_reading_guide_markdown(data: dict[str, Any], *, header_banner: str = "") -> str:
    """Render deterministic human-friendly Markdown reading guide from structured data."""
    lines: list[str] = [READING_GUIDE_MARKER]
    short_head = str(data.get("head_oid") or "")[:7]
    head_suffix = f" (`{short_head}`)" if short_head else ""
    lines.append(f"## Reviewer Reading Guide{head_suffix}")

    bottom_line = str(data.get("bottom_line") or "").strip()
    if bottom_line:
        lines.extend(["", bottom_line])

    effective_banner = header_banner.strip()
    if not effective_banner and isinstance(data.get("risk_band"), dict):
        effective_banner = format_risk_band_banner(data["risk_band"]).strip()
    if effective_banner:
        lines.extend(["", effective_banner])

    ro = data["reading_order"]
    file_notes = (data.get("review_notes") or {}).get("file_notes") or {}
    sb = data["size_breakdown"]
    test_pct = int(sb.get("test_pct") or 0)

    def _format_group_file_lines(
        group_items: list[dict[str, Any]], *, show_notes: bool = False
    ) -> list[str]:
        out: list[str] = []
        for item in group_items:
            code_path = format_markdown_code_span(item["path"], max_len=240)
            if item.get("reviewer_focus") and item.get("focus_reason"):
                note_txt = str(item["focus_reason"]).strip()
                note_suffix = (
                    f" — {escape_markdown_text(note_txt, max_len=240)}" if note_txt else ""
                )
            else:
                note_txt = str(file_notes.get(item["path"]) or "").strip() if show_notes else ""
                note_suffix = (
                    f" — {escape_markdown_text(note_txt, max_len=200)}" if note_txt else ""
                )
            out.append(f"- {code_path} (+{item['additions']}/-{item['deletions']}){note_suffix}")
        return out

    def _append_group_section(
        heading: str, group_items: list[dict[str, Any]], *, show_notes: bool = False
    ) -> None:
        if not group_items:
            return
        lines.extend(["", f"### {heading}"])
        lines.extend(_format_group_file_lines(group_items, show_notes=show_notes))

    def _append_details_section(summary: str, body_lines: list[str]) -> None:
        if not body_lines:
            return
        lines.extend(
            [
                "",
                "<details>",
                f"<summary>{summary}</summary>",
                "",
                *body_lines,
                "",
                "</details>",
            ]
        )

    focus_items = [r for r in ro if r.get("reviewer_focus")]
    remaining = [r for r in ro if not r.get("reviewer_focus")]
    sensitive_items = [r for r in remaining if r["group"] == "sensitive"]
    core_items = [r for r in remaining if r["group"] == "core_logic"]
    ui_items = [r for r in remaining if r["group"] == "ui"]
    boilerplate_items = [r for r in remaining if r["group"] == "boilerplate_docs"]
    test_items = [r for r in remaining if r["group"] == "tests"]
    skip_items = [r for r in remaining if r["group"] == "lockfiles_generated"]

    if focus_items:
        _append_group_section("Reviewer focus (read first)", focus_items, show_notes=True)
    if data.get("sensitive_paths_enabled", True) and sensitive_items:
        _append_group_section("Sensitive files (read first)", sensitive_items, show_notes=True)
    _append_group_section("Start here (core logic)", core_items, show_notes=True)
    _append_group_section("UI changes", ui_items, show_notes=True)
    _append_details_section(
        "Boilerplate, wiring, formatting and docs "
        f"({_format_file_unit(len(boilerplate_items))}, safe to skim)",
        _format_group_file_lines(boilerplate_items),
    )
    if test_items:
        _append_details_section(
            f"Tests ({_format_file_unit(len(test_items))}, {test_pct}% of diff, "
            "safe to skip unless checking coverage)",
            _format_group_file_lines(test_items),
        )
    _append_details_section(
        f"Lockfiles and generated files ({_format_file_unit(len(skip_items))}, safe to skip)",
        _format_group_file_lines(skip_items),
    )
    if not ro:
        lines.extend(["", "### Where to look"])
        if data.get("diff_readable", True):
            lines.append("- No changed files reported.")
        else:
            lines.append("- Diff files could not be read.")

    um = data["unmatched_source_files"]
    if um["files"]:
        lines.extend(["", "### Missing tests"])
        if um["zero_test_files_changed"]:
            lines.append("- Zero test files changed alongside these code files:")
        else:
            lines.append("- Changed code files with no matching test coverage found:")
        for p in um["files"]:
            lines.append(f"- {format_markdown_code_span(p, max_len=240)}")

    ac = data["acceptance_checks"]
    if ac["items"] or (ac["source"] == "ticket_fallback" and ac["changed_test_files"]):
        check_lines: list[str] = []
        if ac["source"] == "pr_mapping":
            for item in ac["items"]:
                desc = str(item.get("description") or "").strip()
                chk = escape_markdown_text(item["check"], max_len=120)
                label = f"{chk} ({escape_markdown_text(desc, max_len=220)})" if desc else chk
                mapped = ", ".join(format_markdown_code_span(p, max_len=160) for p in item["files"])
                check_lines.append(f"- **{label}:** {mapped}")
        elif ac["source"] == "ticket_fallback":
            for idx, item in enumerate(ac["items"], 1):
                chk = escape_markdown_text(item["check"], max_len=240)
                check_lines.append(f"- Check {idx}: {chk}")
            if ac["changed_test_files"]:
                test_list = ", ".join(
                    format_markdown_code_span(p, max_len=160) for p in ac["changed_test_files"]
                )
                check_lines.append(f"- Changed test files: {test_list}")
        _append_details_section(
            f"What the agents checked ({_format_count_unit(len(ac['items']), 'check')})",
            check_lines,
        )

    prior = data["prior_blocking_issues"]
    round1_fix_notes = (data.get("review_notes") or {}).get("round1_fix_notes") or []
    if prior or round1_fix_notes:
        caught_lines: list[str] = []
        for finding in prior:
            r_tag = f"Round {finding['round']}" if finding.get("round") else "Prior round"
            files_part = (
                " ("
                + ", ".join(format_markdown_code_span(p, max_len=160) for p in finding["files"])
                + ")"
                if finding.get("files")
                else ""
            )
            summary = escape_markdown_text(finding["summary"], max_len=240)
            caught_lines.append(f"- {r_tag}{files_part}: {summary}")
        for note in round1_fix_notes:
            caught_lines.append(f"- Round 1 fix: {escape_markdown_text(note, max_len=240)}")
        _append_details_section(
            "What the agent review caught and fixed "
            f"({_format_count_unit(len(caught_lines), 'item')})",
            caught_lines,
        )

    checks_status = data.get("checks_status") or {}
    caa = data["changes_after_approval"]
    pe = data["past_escapes"]
    warnings = data.get("warnings") or []

    if checks_status.get("all_clear"):
        lines.extend(
            [
                "",
                (
                    "**All clear:** No commits after adversarial approval, no past "
                    "human-review misses on these files, and ticket checks are accounted for."
                ),
            ]
        )
    else:
        if not checks_status.get("changes_after_approval_clean", False):
            lines.extend(["", "### Changes after last adversarial approval"])
            c_status = caa["status"]
            app_oid = caa.get("approved_oid")
            app_span = format_markdown_code_span(str(app_oid), max_len=40) if app_oid else ""
            if c_status == "no_approval":
                lines.append(
                    "- No adversarial approval is on record: "
                    "**all changed files are unreviewed by an agent**."
                )
            elif caa.get("diff_unavailable"):
                lines.append(f"- Could not compute diff since adversarial approval ({app_span}).")
            else:
                lines.append(f"- Changes since adversarial approval ({app_span}):")
                for f in caa.get("files") or []:
                    code_path = format_markdown_code_span(f["path"], max_len=240)
                    lines.append(f"  - {code_path} (+{f['additions']}/-{f['deletions']})")

        if not checks_status.get("past_escapes_clean", True):
            lines.extend(["", "### Past human-review misses on these files"])
            for esc in pe["shown"]:
                cause = format_markdown_code_span(esc["cause"], max_len=60)
                finding = escape_markdown_text(esc["finding"], max_len=220)
                lines.append(f'- PR #{esc["pr"]} ({cause}): "{finding}"')
            if pe["overflow_count"] > 0:
                lines.append(f"- ...and {pe['overflow_count']} more older miss(es) on these files.")
            for warn in warnings:
                safe_warn = str(warn).replace("human_escapes.jsonl", "past human-review records")
                lines.append(f"- Warning: {escape_markdown_text(safe_warn, max_len=220)}")

    lines.extend(
        [
            "",
            "---",
            (
                "Please leave findings as inline comments where you can. "
                "This is a request only — findings written in the review body count the same."
            ),
        ]
    )
    return "\n".join(lines) + "\n"


def upsert_reading_guide_comment(
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    markdown: str,
    existing_comment_id: int | None,
) -> tuple[str, int | None]:
    """Create or update the single reading-guide comment on GitHub."""
    run_gh = cli_attr("run_gh_cli", run_gh_cli)
    if existing_comment_id is not None:
        endpoint = f"repos/{remote.owner}/{remote.name}/issues/comments/{existing_comment_id}"
        method = "PATCH"
        action = "updated"
    else:
        endpoint = f"repos/{remote.owner}/{remote.name}/issues/{pr_num}/comments"
        method = "POST"
        action = "created"
    api_args = ["api"]
    if remote.host and remote.host.lower() != "github.com":
        api_args += ["--hostname", remote.host]
    api_args += ["-X", method, endpoint, "-f", f"body={markdown}"]
    raw = run_gh(gh_cli, api_args)
    comment_id = existing_comment_id
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict) and isinstance(parsed.get("id"), int):
            comment_id = parsed["id"]
    except (ValueError, TypeError):
        pass
    return action, comment_id


def publish_reading_guide(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    pr_num: int,
    *,
    post: bool = False,
    issue_override: int | None = None,
    record_risk: bool = False,
    dry_run: bool = False,
    post_non_fatal: bool = False,
    extra_roots: Sequence[Path] = (),
) -> dict[str, Any]:
    """Build the reading guide and optionally persist the risk band and upsert on GitHub."""
    data = build_reading_guide_data(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        pr_num,
        issue_override=issue_override,
        extra_roots=extra_roots,
    )
    should_record = bool(record_risk) or (bool(post) and not bool(data.get("is_draft", True)))
    if should_record and not dry_run and isinstance(data.get("risk_band"), dict):
        data["risk_band_record"] = cli_attr("record_risk_band", record_risk_band)(
            repo_root,
            pr_num=pr_num,
            issue_num=data.get("issue"),
            repo_slug=remote.repo_slug,
            head_oid=str(data.get("head_oid") or ""),
            evaluation=data["risk_band"],
            dry_run=dry_run,
        )
    posted = False
    action = "none"
    comment_id = data.get("existing_comment_id")
    if post and not dry_run:
        try:
            action, comment_id = upsert_reading_guide_comment(
                remote,
                gh_cli,
                pr_num,
                data["markdown"],
                comment_id,
            )
            posted = True
        except Exception as exc:  # noqa: BLE001
            if not post_non_fatal:
                raise
            data["comment_error"] = str(exc)
    data["posted"] = posted
    data["comment_action"] = action
    data["comment_id"] = comment_id
    if post and guided_review_enabled(cfg):
        data["guided_review"] = publish_guided_review_handoff(
            repo_root,
            cfg,
            remote,
            gh_cli,
            pr_num,
            data["review_bundle"],
            data.get("existing_guided_review_comment_id"),
            repo_dir=repo_dir,
            extra_roots=extra_roots,
            dry_run=dry_run,
            post_non_fatal=post_non_fatal,
        )
    else:
        data["guided_review"] = {
            "posted": False,
            "comment_action": "skipped" if post else "none",
            "comment_id": data.get("existing_guided_review_comment_id"),
            "url": data.get("guided_review_url"),
            "bundle_written": False,
        }
    return data


def cmd_reading_guide(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    raw_roots: tuple[Path, ...] = (Path(os.path.abspath(str(raw_dir))),) if raw_dir else ()
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("reading-guide requires --pr > 0")
    issue_override = int(args.issue) if getattr(args, "issue", None) is not None else None
    payload = publish_reading_guide(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        pr_num,
        post=bool(getattr(args, "post", False)),
        issue_override=issue_override,
        record_risk=bool(getattr(args, "record", False)),
        dry_run=bool(cfg.get("dry_run", False)),
        extra_roots=raw_roots,
    )
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
    else:
        print(payload["markdown"], end="")
    return 0
