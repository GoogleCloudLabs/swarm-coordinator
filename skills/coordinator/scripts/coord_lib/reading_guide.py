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
import json
import re
import subprocess
from datetime import datetime
from pathlib import Path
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
    extract_pr_issue_refs,
    gh_rest_json,
    matches_any_pattern,
    parse_iso_timestamp,
    resolve_backlog_source,
    run_gh_cli,
)
from coord_lib.escapes import classify_stored_escape
from coord_lib.pr_enrichment import _resolve_repo_dir
from coord_lib.risk_band import (
    escape_markdown_text,
    evaluate_risk_band,
    format_risk_band_banner,
    record_risk_band,
)
from coord_lib.transitions import _transitions_file_path
from coord_lib.verdicts import (
    VERDICT_CHANGES_NEEDED,
    VERDICT_LGTM,
    _verdict_comments_in_order,
    _verdict_commit_for_head,
    summarize_adversarial_reviews,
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
)

_CHECK_HEADING_RE = re.compile(r"^(#{2,3})\s+Acceptance\s+checks\b", re.IGNORECASE)
_ANY_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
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


def resolve_sensitive_paths_config(cfg: dict[str, Any]) -> tuple[list[str], bool, bool]:
    """Resolve `sensitive_paths` into (globs, enabled, is_custom_override)."""
    raw = cfg.get("sensitive_paths")
    if raw is None:
        return list(DEFAULT_SENSITIVE_PATHS), True, False
    if isinstance(raw, (list, tuple)):
        if len(raw) == 0:
            return [], False, True
        cleaned = [str(p).strip() for p in raw if isinstance(p, str) and str(p).strip()]
        if not cleaned:
            return list(DEFAULT_SENSITIVE_PATHS), True, False
        return cleaned, True, True
    return list(DEFAULT_SENSITIVE_PATHS), True, False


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
        }
    return [by_path[p] for p in sorted(by_path)]


def _normalize_rest_comments(raw_comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in raw_comments:
        user = row.get("user") or {}
        out.append(
            {
                "id": row.get("id"),
                "author": {"login": str(user.get("login") or "")},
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
) -> tuple[str | None, bool]:
    """Return (7-char approved_oid or None, has_any_adv_approval)."""
    adv = summarize_adversarial_reviews(comments, head_oid)
    comment_oid: str | None = adv.get("carry_over_oid")
    comment_dt: datetime | None = None
    last_reject_dt: datetime | None = None

    for _cm, parsed, when in _verdict_comments_in_order(comments, "adversarial"):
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
) -> dict[str, Any]:
    approved_oid, _ = _latest_adv_approval_oid(repo_root, pr_num, issue_num, comments, head_oid)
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


def _parse_pr_acceptance_mapping(pr_body: str) -> list[dict[str, Any]]:
    lines = (pr_body or "").replace("\r\n", "\n").splitlines()
    in_section = False
    section_level = 0
    collected: list[str] = []
    fence: str | None = None
    for line in lines:
        fence, fenced = _update_fence(fence, line)
        if fenced:
            continue
        heading = _ANY_HEADING_RE.match(line.strip())
        if heading:
            level = len(heading.group(1))
            if _CHECK_HEADING_RE.match(line.strip()):
                in_section = True
                section_level = level
                continue
            if in_section and level <= section_level:
                break
        if in_section:
            collected.append(line)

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
    lines = (ticket_body or "").replace("\r\n", "\n").splitlines()
    in_section = False
    section_level = 0
    scoped: list[str] = []
    fence: str | None = None
    for line in lines:
        fence, fenced = _update_fence(fence, line)
        if fenced:
            continue
        heading = _ANY_HEADING_RE.match(line.strip())
        if heading:
            level = len(heading.group(1))
            if _TICKET_CHECK_HEADING_RE.match(line.strip()):
                in_section = True
                section_level = level
                continue
            if in_section and level <= section_level:
                break
        if in_section:
            scoped.append(line)

    if not scoped:
        return []
    checks: list[str] = []
    for line in scoped:
        m = _NUMBERED_ITEM_RE.match(line)
        if m:
            checks.append(m.group(1).strip())
    return checks


def _extract_prior_blocking_issues(comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for cm, parsed, _when in _verdict_comments_in_order(comments, "adversarial"):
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
            findings.append(
                {
                    "round": round_num,
                    "commit": commit,
                    "files": files,
                    "summary": item_txt,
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
        warnings.append(f"{escapes_path.name} exists but is not a regular file.")
        return {"total_matches": 0, "shown": [], "overflow_count": 0}, warnings
    try:
        raw_text = escapes_path.read_text(encoding="utf-8")
    except OSError as exc:
        warnings.append(f"{escapes_path.name} could not be read: {exc}")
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
            f"human_escapes.jsonl contains {malformed} malformed line(s) that were skipped."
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


def build_reading_guide_data(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    pr_num: int,
    *,
    issue_override: int | None = None,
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
    generated_globs = resolve_generated_file_globs(cfg)
    sensitive_globs, sensitive_enabled, is_custom_sensitive = resolve_sensitive_paths_config(cfg)

    buckets: dict[str, dict[str, int]] = {
        "source": {"lines": 0, "files": 0},
        "tests": {"lines": 0, "files": 0},
        "lockfiles": {"lines": 0, "files": 0},
        "generated": {"lines": 0, "files": 0},
    }
    sensitive_matched: list[str] = []
    reading_order: list[dict[str, Any]] = []
    source_paths: list[str] = []
    test_paths: list[str] = []
    group_rank = {"sensitive": 0, "source": 1, "tests": 2, "safe_to_skip": 3}

    for f in files:
        path = f["path"]
        lines = int(f["lines"])
        bucket = _classify_file_bucket(path, test_globs=test_globs, generated_globs=generated_globs)
        buckets[bucket]["lines"] += lines
        buckets[bucket]["files"] += 1
        if bucket == "source":
            source_paths.append(path)
        elif bucket == "tests":
            test_paths.append(path)

        is_sensitive = bool(sensitive_enabled and matches_any_pattern(path, sensitive_globs))
        if is_sensitive:
            sensitive_matched.append(path)

        if bucket in {"lockfiles", "generated"} and not (is_custom_sensitive and is_sensitive):
            group = "safe_to_skip"
        elif is_sensitive:
            group = "sensitive"
        elif bucket == "source":
            group = "source"
        else:
            group = "tests"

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
    )

    zero_tests = len(test_paths) == 0
    if zero_tests:
        unmatched_sources = sorted(source_paths)
    else:
        test_stems = {_test_stem(p) for p in test_paths}
        unmatched_sources = sorted(p for p in source_paths if _source_stem(p) not in test_stems)

    ticket_body, ticket_labels = _fetch_ticket_details(repo_root, cfg, remote, gh_cli, issue_num)
    mapped_checks = _parse_pr_acceptance_mapping(pr_body)
    if mapped_checks:
        acceptance_checks: dict[str, Any] = {
            "source": "pr_mapping",
            "items": mapped_checks,
            "changed_test_files": sorted(test_paths),
        }
    else:
        ticket_checks = _extract_ticket_numbered_checks(ticket_body)
        acceptance_checks = {
            "source": "ticket_fallback" if (ticket_checks or test_paths) else "none",
            "items": [{"check": c, "files": []} for c in ticket_checks],
            "changed_test_files": sorted(test_paths),
        }

    prior_blocking = _extract_prior_blocking_issues(comments)
    past_escapes, escape_warnings = _load_matching_past_escapes(
        repo_root, remote, pr_num, changed_file_paths
    )
    existing_guide_comment_id = _find_existing_reading_guide_comment_id(comments, remote, gh_cli)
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
    )

    data: dict[str, Any] = {
        "pr": pr_num,
        "issue": issue_num,
        "title": pr_title,
        "head_oid": head_oid,
        "is_draft": bool(pr_meta.get("draft")),
        "marker": READING_GUIDE_MARKER,
        "existing_comment_id": existing_guide_comment_id,
        "risk_band": risk_band,
        "size_breakdown": {
            "total_lines": total_lines,
            "total_files": len(files),
            **buckets,
        },
        "sensitive_paths_enabled": sensitive_enabled,
        "sensitive_paths_matched": sorted(sensitive_matched),
        "reading_order": reading_order,
        "changes_after_approval": changes_after,
        "unmatched_source_files": {
            "zero_test_files_changed": zero_tests,
            "files": unmatched_sources,
        },
        "acceptance_checks": acceptance_checks,
        "prior_blocking_issues": prior_blocking,
        "past_escapes": past_escapes,
        "warnings": escape_warnings,
    }
    data["markdown"] = render_reading_guide_markdown(data)
    return data


def _format_file_unit(count: int) -> str:
    return "1 file" if count == 1 else f"{count:,} files"


def render_reading_guide_markdown(data: dict[str, Any], *, header_banner: str = "") -> str:
    """Render deterministic Markdown reading guide from structured section data."""
    lines: list[str] = [READING_GUIDE_MARKER]
    short_head = str(data.get("head_oid") or "")[:7]
    head_suffix = f" (`{short_head}`)" if short_head else ""
    lines.append(f"## Reviewer Reading Guide{head_suffix}")
    effective_banner = header_banner.strip()
    if not effective_banner and isinstance(data.get("risk_band"), dict):
        effective_banner = format_risk_band_banner(data["risk_band"]).strip()
    if effective_banner:
        lines.append("")
        lines.append(effective_banner)

    sb = data["size_breakdown"]
    src, tst, lck, gen = sb["source"], sb["tests"], sb["lockfiles"], sb["generated"]
    lines.extend(
        [
            "",
            (
                f"**Size breakdown:** {sb['total_lines']:,} lines "
                f"({src['lines']:,} source in {_format_file_unit(src['files'])}, "
                f"{tst['lines']:,} tests in {_format_file_unit(tst['files'])}, "
                f"{lck['lines']:,} lockfile in {_format_file_unit(lck['files'])}, "
                f"{gen['lines']:,} generated in {_format_file_unit(gen['files'])})"
            ),
        ]
    )

    lines.extend(["", "### Reading order"])
    ro = data["reading_order"]
    sensitive_items = [r for r in ro if r["group"] == "sensitive"]
    source_items = [r for r in ro if r["group"] == "source"]
    test_items = [r for r in ro if r["group"] == "tests"]
    skip_items = [r for r in ro if r["group"] == "safe_to_skip"]

    def _append_group(heading: str, group_items: list[dict[str, Any]]) -> None:
        if not group_items:
            return
        lines.append(f"**{heading}**")
        for item in group_items:
            code_path = format_markdown_code_span(item["path"], max_len=240)
            lines.append(f"- {code_path} (+{item['additions']}/-{item['deletions']})")

    if data.get("sensitive_paths_enabled", True) and sensitive_items:
        _append_group("Sensitive paths (read first)", sensitive_items)
    _append_group("Source files", source_items)
    _append_group("Test files", test_items)
    _append_group("Lockfiles and generated files (safe to skip unless needed)", skip_items)
    if not ro:
        lines.append("- No changed files reported.")

    caa = data["changes_after_approval"]
    lines.extend(["", "### Changes after last adversarial approval"])
    c_status = caa["status"]
    app_oid = caa.get("approved_oid")
    app_span = format_markdown_code_span(str(app_oid), max_len=40) if app_oid else ""
    if c_status == "no_approval":
        lines.append(
            "- No adversarial approval is on record: "
            "**all changed files are unreviewed by an agent**."
        )
    elif c_status == "unchanged":
        lines.append(f"- Nothing changed after adversarial approval ({app_span}).")
    elif c_status == "pure_main_merge":
        lines.append(
            f"- Only a pure main-branch merge landed after adversarial approval ({app_span})."
        )
    elif caa.get("diff_unavailable"):
        lines.append(f"- Could not compute diff since adversarial approval ({app_span}).")
    else:
        lines.append(f"- Changes since adversarial approval ({app_span}):")
        for f in caa.get("files") or []:
            code_path = format_markdown_code_span(f["path"], max_len=240)
            lines.append(f"  - {code_path} (+{f['additions']}/-{f['deletions']})")

    um = data["unmatched_source_files"]
    lines.extend(["", "### Source files without a matching test change (filename hint)"])
    lines.append("*Note: this is a filename-based hint only, not a measure of test coverage.*")
    if not um["files"]:
        lines.append("- Every changed source file has a stem-matching changed test file.")
    else:
        if um["zero_test_files_changed"]:
            lines.append("- Zero test files changed in this PR; all changed source files:")
        for p in um["files"]:
            lines.append(f"- {format_markdown_code_span(p, max_len=240)}")

    ac = data["acceptance_checks"]
    prior = data["prior_blocking_issues"]
    lines.extend(["", "### What the agents checked"])
    if ac["source"] == "pr_mapping":
        for item in ac["items"]:
            chk = escape_markdown_text(item["check"], max_len=200)
            mapped = ", ".join(format_markdown_code_span(p, max_len=160) for p in item["files"])
            lines.append(f"- **{chk}:** {mapped}")
    elif ac["source"] == "ticket_fallback":
        for idx, item in enumerate(ac["items"], 1):
            chk = escape_markdown_text(item["check"], max_len=240)
            lines.append(f"- Check {idx}: {chk}")
        if ac["changed_test_files"]:
            test_list = ", ".join(
                format_markdown_code_span(p, max_len=160) for p in ac["changed_test_files"]
            )
            lines.append(f"- Changed test files: {test_list}")
    else:
        lines.append("- No acceptance-check mapping or linked ticket checks were found.")

    if prior:
        lines.append("**Prior adversarial review blocking issues**")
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
            lines.append(f"- {r_tag}{files_part}: {summary}")

    pe = data["past_escapes"]
    lines.extend(["", "### Past escapes on the same files"])
    if pe["shown"]:
        for esc in pe["shown"]:
            cause = format_markdown_code_span(esc["cause"], max_len=60)
            finding = escape_markdown_text(esc["finding"], max_len=220)
            lines.append(f'- PR #{esc["pr"]} ({cause}): "{finding}"')
        if pe["overflow_count"] > 0:
            lines.append(f"- ...and {pe['overflow_count']} more older escape(s) on these files.")
    else:
        lines.append("- None recorded in `human_escapes.jsonl` for these files.")
    for warn in data.get("warnings") or []:
        lines.append(f"- Warning: {escape_markdown_text(warn, max_len=220)}")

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
    return data


def cmd_reading_guide(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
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
    )
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
    else:
        print(payload["markdown"], end="")
    return 0
