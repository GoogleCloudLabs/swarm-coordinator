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

"""Portable review-bundle.json emission and idempotent Guided PR Review PR comment publishing."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import tempfile
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    UTC,
    RemoteRepoInfo,
    gh_rest_json,
    parse_iso_timestamp,
    run_gh_cli,
)
from coord_lib.risk_band import _all_transition_records
from coord_lib.transitions import (
    FOCUS_EVENTS,
    _same_commit_oid,
    extract_stored_focus_items,
)
from coord_lib.verdicts import (
    VERDICT_CHANGES_NEEDED,
    VERDICT_LGTM,
    _verdict_comments_in_order,
    _verdict_commit_for_head,
)
from coord_lib.wave_review import (
    REVIEW_BUNDLE_SCHEMA_VERSION,
    _collect_lineage,
    _git,
    _read_blobs,
    _safe_repo_rel_path,
    build_guided_review_pr_url,
    build_portable_review_bundle,
    compute_portable_line_breakdown,
    normalize_guided_review_url,
    sanitize_portable_bundle,
)
from coord_lib.wave_review_ledger import (
    _row_wave,
    normalize_rel_path,
    read_wave_review_rows,
    wave_from_ref,
)

GUIDED_REVIEW_LINK_MARKER = "<!-- guided-pr-review-link -->"
GUIDED_REVIEW_BUNDLE_PREFIX = "<!-- guided-review-bundle: "
GUIDED_REVIEW_BUNDLE_SUFFIX = " -->"
REVIEW_BUNDLE_NAME = "review-bundle.json"
MAX_PR_COMMENT_CHARS = 58_000
TRUSTED_COMMENT_ASSOCIATIONS: frozenset[str] = frozenset({"OWNER", "MEMBER", "COLLABORATOR"})
GUIDED_ACTION_BOT_LOGINS: frozenset[str] = frozenset({"github-actions[bot]", "github-actions"})

__all__ = [
    "GUIDED_REVIEW_BUNDLE_PREFIX",
    "GUIDED_REVIEW_BUNDLE_SUFFIX",
    "GUIDED_REVIEW_LINK_MARKER",
    "MAX_PR_COMMENT_CHARS",
    "REVIEW_BUNDLE_NAME",
    "REVIEW_BUNDLE_SCHEMA_VERSION",
    "build_guided_review_pr_url",
    "build_portable_review_bundle",
    "build_pr_review_bundle",
    "find_existing_guided_review_comment_id",
    "format_guided_review_comment",
    "guided_review_enabled",
    "normalize_guided_review_url",
    "publish_guided_review_handoff",
    "sanitize_portable_bundle",
    "select_pr_reviewer_focus",
    "upsert_guided_review_comment",
    "write_review_bundle_file",
]


def select_pr_reviewer_focus(
    repo_root: Path,
    *,
    pr_num: int,
    issue_num: int | None,
    comments: list[dict[str, Any]],
    head_oid: str,
    parse_notes_fn: Any,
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
        verdict = parsed.get("verdict")
        if parsed.get("loose") or verdict not in {VERDICT_LGTM, VERDICT_CHANGES_NEEDED}:
            continue
        shas = [str(s).strip() for s in (parsed.get("shas") or []) if str(s).strip()]
        if verdict == VERDICT_LGTM and not shas:
            continue
        focus = parse_notes_fn(str(cm.get("body") or ""))["focus_places"]
        if head_oid and any(_same_commit_oid(s, head_oid) for s in shas):
            comment_head.append((idx, when, focus))
        else:
            commit_ref = _verdict_commit_for_head(shas, head_oid) or (shas[-1] if shas else "")
            prior_ref = commit_ref[:7] if commit_ref else "prior commit"
            comment_prior.append((idx, when, prior_ref, focus))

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
        focus = extract_stored_focus_items(rec.get("focus"))
        if head_oid and _same_commit_oid(rec_head, head_oid):
            tx_head.append((idx, when, focus))
        else:
            prior_ref = rec_head[:7] if len(rec_head) >= 7 else "prior commit"
            tx_prior.append((idx, when, prior_ref, focus))

    if comment_head and tx_head:
        c_when, c_focus = comment_head[-1][1], comment_head[-1][2]
        t_when, t_focus = tx_head[-1][1], tx_head[-1][2]
        if t_focus and t_when is not None and (c_when is None or t_when > c_when):
            return t_focus, None
        if c_focus:
            return c_focus, None
        return t_focus, None
    if comment_head:
        return comment_head[-1][2], None
    if tx_head:
        return tx_head[-1][2], None
    if comment_prior and tx_prior:
        c_when, c_ref, c_focus = comment_prior[-1][1], comment_prior[-1][2], comment_prior[-1][3]
        t_when, t_ref, t_focus = tx_prior[-1][1], tx_prior[-1][2], tx_prior[-1][3]
        if _same_commit_oid(c_ref, t_ref):
            if t_focus and t_when is not None and (c_when is None or t_when > c_when):
                return t_focus, t_ref
            if c_focus:
                return c_focus, c_ref
            return t_focus, t_ref
        if t_when is not None and (c_when is None or t_when > c_when):
            return t_focus, t_ref
        return c_focus, c_ref
    if comment_prior:
        return comment_prior[-1][3], comment_prior[-1][2]
    if tx_prior:
        return tx_prior[-1][3], tx_prior[-1][2]
    return [], None


def _extract_top_lines_from_patch(patch: str) -> str:
    """Extract first 2 added/context lines from a patch hunk starting at line +1."""
    if not patch or "@@" not in patch:
        return ""
    _, rest = patch.split("@@", 1)
    if "@@" not in rest:
        return ""
    hunk_range, after_range = rest.split("@@", 1)
    if "+1," not in hunk_range and "+1 " not in hunk_range:
        return ""
    if "\n" not in after_range:
        return ""
    body = after_range.split("\n", 1)[1]
    top: list[str] = []
    for line in body.splitlines():
        if line.startswith("@@") or len(top) == 2:
            break
        if line.startswith(("+", " ")):
            top.append(line[1:])
    return "\n".join(top)


def _local_lineage_tickets(
    repo_dir: Path, base_ref: str | None, head_oid: str
) -> dict[str, list[int]]:
    if not base_ref or not head_oid or not repo_dir.exists():
        return {}
    code, mb_out = _git(repo_dir, "merge-base", base_ref, head_oid)
    merge_base = mb_out.decode("utf-8", errors="replace").strip()
    if code != 0 or not merge_base:
        return {}
    try:
        commits = _collect_lineage(repo_dir, merge_base, head_oid)
    except Exception:  # noqa: BLE001
        return {}
    by_path: dict[str, set[int]] = {}
    for commit in commits:
        tickets = commit.get("tickets") or []
        if not tickets:
            continue
        for rel in commit.get("files") or []:
            norm = _safe_repo_rel_path(rel)
            if norm:
                by_path.setdefault(norm, set()).update(int(t) for t in tickets if int(t) > 0)
    return {path: sorted(tset) for path, tset in by_path.items()}


def build_pr_review_bundle(
    repo_root: Path,
    repo_dir: Path,
    cfg: dict[str, Any],
    *,
    repo_slug: str,
    pr_num: int,
    base_branch: str,
    head_branch: str,
    head_oid: str,
    local_base_ref: str | None,
    pr_title: str,
    pr_files: list[dict[str, Any]],
    linked_tickets: set[int],
    fallback_summary: str = "",
    extra_roots: Sequence[Path] = (),
    reviewer_focus: tuple[Sequence[dict[str, Any]], str | None] | None = None,
) -> dict[str, Any]:
    """Build a portable review-bundle.json dict for a Wave PR or traditional PR."""
    wave = wave_from_ref(head_branch)
    delivery = str(cfg.get("delivery_mode") or "").strip().lower()
    source = "wave_preview" if (wave is not None or delivery == "wave_preview") else "github"

    readable_paths = [
        p
        for item in pr_files
        if str(item.get("status") or "").lower() not in {"removed", "deleted"}
        and (p := _safe_repo_rel_path(item.get("path")))
    ]
    file_texts: dict[str, str] = {}
    if head_oid and repo_dir.exists() and readable_paths:
        file_texts = _read_blobs(repo_dir, head_oid, readable_paths)
    for item in pr_files:
        rel = _safe_repo_rel_path(item.get("path"))
        if rel and rel not in file_texts:
            patch_top = _extract_top_lines_from_patch(str(item.get("patch") or ""))
            if patch_top:
                file_texts[rel] = patch_top

    file_tickets = _local_lineage_tickets(repo_dir, local_base_ref, head_oid)
    all_tickets: set[int] = set(linked_tickets)
    for tlist in file_tickets.values():
        all_tickets.update(tlist)
    if len(linked_tickets) == 1:
        sole_ticket = next(iter(linked_tickets))
        for item in pr_files:
            rel = _safe_repo_rel_path(item.get("path"))
            if rel and not file_tickets.get(rel):
                file_tickets[rel] = [sole_ticket]

    fix_files: set[str] = set()
    if wave is not None:
        for row in read_wave_review_rows(repo_root):
            if (
                _row_wave(row) == wave
                and row.get("action") == "comment"
                and row.get("comment_kind") == "fix"
                and row.get("file")
            ):
                norm = normalize_rel_path(row.get("file"))
                if norm:
                    fix_files.add(norm)

    return build_portable_review_bundle(
        repo_root,
        cfg,
        source=source,
        repo_slug=repo_slug,
        base_ref=base_branch,
        head_ref=head_branch,
        head_sha=head_oid,
        title=pr_title,
        raw_files=pr_files,
        file_texts=file_texts,
        file_tickets=file_tickets,
        ticket_ids=all_tickets,
        pr_number=pr_num,
        wave=wave,
        fallback_summary=fallback_summary,
        fix_files=fix_files,
        extra_roots=(
            *extra_roots,
            *([repo_dir] if repo_dir and repo_dir != repo_root else []),
        ),
        reviewer_focus=reviewer_focus,
    )


def _encode_embedded_bundle(bundle: dict[str, Any]) -> str:
    encoded = json.dumps(bundle, separators=(",", ":"), ensure_ascii=False)
    return encoded.replace("-->", "--\\u003e")


def _shrink_list_to_fit(
    shrunk: dict[str, Any], key: str, items: list[Any], budget: int
) -> str | None:
    """Binary-search longest prefix of items fitting within budget; return JSON if fits."""
    empty_encoded = _encode_embedded_bundle({**shrunk, key: []})
    if len(empty_encoded) > budget:
        shrunk[key] = []
        return None
    lo, hi = 0, len(items)
    best = empty_encoded
    while lo < hi:
        mid = (lo + hi + 1) // 2
        candidate = _encode_embedded_bundle({**shrunk, key: items[:mid]})
        if len(candidate) <= budget:
            lo = mid
            best = candidate
        else:
            hi = mid - 1
    shrunk[key] = items[:lo]
    return best


def _shrink_str_to_fit(shrunk: dict[str, Any], key: str, budget: int) -> str | None:
    """Binary-search longest prefix of a string field fitting within budget."""
    text = str(shrunk.get(key) or "")
    empty_encoded = _encode_embedded_bundle({**shrunk, key: ""})
    if len(empty_encoded) > budget:
        shrunk[key] = ""
        return None
    lo, hi = 0, len(text)
    best = empty_encoded
    while lo < hi:
        mid = (lo + hi + 1) // 2
        candidate = _encode_embedded_bundle({**shrunk, key: text[:mid]})
        if len(candidate) <= budget:
            lo = mid
            best = candidate
        else:
            hi = mid - 1
    shrunk[key] = text[:lo]
    return best


def _compact_bundle_for_comment(bundle: dict[str, Any], budget: int) -> str:
    raw = _encode_embedded_bundle(bundle)
    if len(raw) <= budget:
        return raw

    shrunk = copy.deepcopy(bundle)
    # 1. Trim per-file reasons to concise summaries.
    for entry in shrunk.get("files") or []:
        if isinstance(entry.get("reasons"), list):
            entry["reasons"] = [str(r)[:160] for r in entry["reasons"][:3]]
    raw = _encode_embedded_bundle(shrunk)
    if len(raw) <= budget:
        return raw

    # 2. Trim verbose narrative fields and non-must_read reasons before dropping files.
    for entry in shrunk.get("files") or []:
        if entry.get("tier") != "must_read":
            entry.pop("reasons", None)
    for finding in shrunk.get("findings") or []:
        if isinstance(finding.get("title"), str):
            finding["title"] = finding["title"][:120]
        if isinstance(finding.get("detail"), str):
            finding["detail"] = finding["detail"][:240]
    if isinstance(shrunk.get("focus_guide"), list):
        shrunk["focus_guide"] = [str(g)[:240] for g in shrunk["focus_guide"][:12]]
    if isinstance(shrunk.get("summary"), str) and len(shrunk["summary"]) > 2000:
        shrunk["summary"] = shrunk["summary"][:2000]
    if isinstance(shrunk.get("title"), str) and len(shrunk["title"]) > 256:
        shrunk["title"] = shrunk["title"][:256]
    raw = _encode_embedded_bundle(shrunk)
    if len(raw) <= budget:
        return raw

    # 3. Drop remaining file reasons, cap hotspots to 50, and cap findings to highest-severity 25.
    for entry in shrunk.get("files") or []:
        entry.pop("reasons", None)
    hotspots = shrunk.get("hotspots") or []
    if len(hotspots) > 50:
        must_paths = {
            f.get("path") for f in (shrunk.get("files") or []) if f.get("tier") == "must_read"
        }
        priority = [h for h in hotspots if h in must_paths]
        others = [h for h in hotspots if h not in must_paths]
        shrunk["hotspots"] = (priority + others)[:50]
    findings = shrunk.get("findings") or []
    if len(findings) > 25:
        high = [f for f in findings if f.get("severity") == "high"]
        other = [f for f in findings if f.get("severity") != "high"]
        shrunk["findings"] = (high + other)[:25]
    raw = _encode_embedded_bundle(shrunk)
    if len(raw) <= budget:
        return raw

    # 4. Binary-search files (must_read first), then hotspots, findings, and focus_guide.
    files = shrunk.get("files") or []
    ordered_files = [f for f in files if f.get("tier") == "must_read"] + [
        f for f in files if f.get("tier") != "must_read"
    ]
    fitted = _shrink_list_to_fit(shrunk, "files", ordered_files, budget)
    if fitted is not None:
        return fitted

    for list_key in ("hotspots", "findings", "focus_guide"):
        fitted = _shrink_list_to_fit(shrunk, list_key, list(shrunk.get(list_key) or []), budget)
        if fitted is not None:
            return fitted

    # 5. Final cap on narrative string fields so total comment never exceeds GitHub limits.
    for str_key in ("summary", "title", "head_ref", "base_ref"):
        fitted = _shrink_str_to_fit(shrunk, str_key, budget)
        if fitted is not None:
            return fitted

    return _encode_embedded_bundle(shrunk)


def format_guided_review_comment(
    guided_review_url: str,
    repo_slug: str,
    pr_number: int,
    bundle: dict[str, Any],
    *,
    repo_root: Path | None = None,
    extra_roots: Sequence[Path] = (),
) -> str:
    """Format the idempotent Guided PR Review comment matching sidecars/guided-review."""
    review_url = build_guided_review_pr_url(guided_review_url, repo_slug, pr_number)
    if not review_url:
        raise ValueError("Valid guided_review_url, repo_slug, and positive pr_number are required.")
    clean = sanitize_portable_bundle(bundle, repo_root=repo_root, extra_roots=extra_roots)
    bd = clean.get("line_breakdown") or compute_portable_line_breakdown(clean.get("files") or [])
    row_specs = (
        ("Production", "prod_added", "prod_deleted"),
        ("Tests", "test_added", "test_deleted"),
        ("Styles", "style_added", "style_deleted"),
        ("Other", "other_added", "other_deleted"),
    )
    rows = "\n".join(
        f"| {label} | +{int(bd.get(add_k) or 0)} | -{int(bd.get(del_k) or 0)} |"
        for label, add_k, del_k in row_specs
    )
    inner_header = (
        "## Guided PR Review\n\n"
        f"**[Open Guided Review]({review_url})**\n\n"
        "| Category | Additions | Deletions |\n"
        "| --- | ---: | ---: |\n"
        f"{rows}\n"
    )
    closing_marker_len = len("<!-- /guided-pr-review-link sha256:0000000000000000 -->\n")
    overhead = (
        len(GUIDED_REVIEW_LINK_MARKER)
        + 1
        + len(inner_header)
        + len(GUIDED_REVIEW_BUNDLE_PREFIX)
        + len(GUIDED_REVIEW_BUNDLE_SUFFIX)
        + 1
        + closing_marker_len
    )
    budget = max(512, MAX_PR_COMMENT_CHARS - overhead)
    compact_json = _compact_bundle_for_comment(clean, budget)
    inner_body = (
        f"{inner_header}{GUIDED_REVIEW_BUNDLE_PREFIX}{compact_json}{GUIDED_REVIEW_BUNDLE_SUFFIX}"
    ).replace("\r\n", "\n")
    digest = hashlib.sha256(inner_body.encode("utf-8")).hexdigest()[:16]
    closing_marker = f"<!-- /guided-pr-review-link sha256:{digest} -->"
    return f"{GUIDED_REVIEW_LINK_MARKER}\n{inner_body}\n{closing_marker}\n"


def guided_review_enabled(cfg: dict[str, Any]) -> bool:
    """True when `guided_review_enabled` is on (the default) and `guided_review_url` is valid."""
    flag = cfg.get("guided_review_enabled", True)
    if flag is False or str(flag).strip().lower() in {"false", "0", "no", "off"}:
        return False
    return normalize_guided_review_url(cfg.get("guided_review_url")) is not None


def _current_gh_login(gh_cli: str, host: str) -> str | None:
    try:
        user = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, "user", host=host)
        if isinstance(user, dict) and isinstance(user.get("login"), str):
            login = user["login"].strip()
            return login or None
    except Exception:  # noqa: BLE001
        return None
    return None


def find_existing_guided_review_comment_id(
    comments: list[dict[str, Any]],
    remote: RemoteRepoInfo,
    gh_cli: str,
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
) -> int | None:
    """Find the existing anchored guided-pr-review-link comment from a trusted/own author."""
    anchored = [
        cm
        for cm in comments
        if isinstance(cm.get("id"), int)
        and str(cm.get("body") or "").lstrip().startswith(GUIDED_REVIEW_LINK_MARKER)
    ]
    if not anchored:
        return None
    login = _current_gh_login(gh_cli, remote.host)
    if login:
        allowed = {login.lower(), *GUIDED_ACTION_BOT_LOGINS}
        filtered = [
            cm
            for cm in anchored
            if str((cm.get("author") or {}).get("login") or "").strip().lower() in allowed
        ]
    else:
        trusted_lower = {s.strip().lower() for s in (trusted_logins or set()) if s and s.strip()}
        trusted_lower |= GUIDED_ACTION_BOT_LOGINS
        filtered = [
            cm
            for cm in anchored
            if (
                str((cm.get("author") or {}).get("login") or "").strip().lower() in trusted_lower
                or str(cm.get("authorAssociation") or "").strip().upper()
                in TRUSTED_COMMENT_ASSOCIATIONS
            )
        ]
    if not filtered:
        return None
    filtered.sort(
        key=lambda cm: (
            parse_iso_timestamp(cm.get("created_at") or cm.get("createdAt"))
            or datetime.max.replace(tzinfo=UTC),
            int(cm["id"]),
        )
    )
    return int(filtered[0]["id"])


def upsert_guided_review_comment(
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    body: str,
    existing_comment_id: int | None,
) -> tuple[str, int | None]:
    """Create or update the single guided-pr-review-link comment on GitHub."""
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
    api_args += ["-X", method, endpoint, "-f", f"body={body}"]
    raw = run_gh(gh_cli, api_args)
    comment_id = existing_comment_id
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict) and isinstance(parsed.get("id"), int):
            comment_id = parsed["id"]
    except (ValueError, TypeError):
        pass
    return action, comment_id


def write_review_bundle_file(
    repo_root: Path,
    bundle: dict[str, Any],
    *,
    extra_roots: Sequence[Path] = (),
) -> bool:
    """Atomically write `.agents/coordinator/runtime/review-bundle.json` unless view-only."""
    if str(os.environ.get("COORD_VIEW_ONLY") or "").strip() == "1":
        return False
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    runtime_dir.mkdir(parents=True, exist_ok=True)
    target = runtime_dir / REVIEW_BUNDLE_NAME
    clean = sanitize_portable_bundle(bundle, repo_root=repo_root, extra_roots=extra_roots)
    payload = json.dumps(clean, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".review-bundle-", suffix=".tmp", dir=str(runtime_dir))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return True


def publish_guided_review_handoff(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    bundle: dict[str, Any],
    existing_comment_id: int | None,
    *,
    repo_dir: Path | None = None,
    extra_roots: Sequence[Path] = (),
    dry_run: bool = False,
    post_non_fatal: bool = False,
) -> dict[str, Any]:
    """Write portable runtime/review-bundle.json and idempotently upsert PR review comment."""
    base_url = (
        normalize_guided_review_url(cfg.get("guided_review_url"))
        if guided_review_enabled(cfg)
        else None
    )
    review_url = (
        build_guided_review_pr_url(base_url, remote.repo_slug, pr_num) if base_url else None
    )
    if not review_url or not base_url:
        return {
            "posted": False,
            "comment_action": "skipped",
            "comment_id": None,
            "url": None,
            "bundle_written": False,
        }
    if dry_run:
        return {
            "posted": False,
            "comment_action": "dry_run",
            "comment_id": existing_comment_id,
            "url": review_url,
            "bundle_written": False,
        }

    all_extra_roots: tuple[Path, ...] = (
        *extra_roots,
        *([repo_dir] if repo_dir is not None and repo_dir != repo_root else []),
    )
    bundle_written = False
    try:
        bundle_written = write_review_bundle_file(repo_root, bundle, extra_roots=all_extra_roots)
    except Exception as exc:  # noqa: BLE001
        if not post_non_fatal:
            raise
        return {
            "posted": False,
            "comment_action": "error",
            "comment_id": existing_comment_id,
            "url": review_url,
            "bundle_written": False,
            "error": str(exc),
        }

    try:
        body = format_guided_review_comment(
            base_url,
            remote.repo_slug,
            pr_num,
            bundle,
            repo_root=repo_root,
            extra_roots=all_extra_roots,
        )
        action, comment_id = upsert_guided_review_comment(
            remote,
            gh_cli,
            pr_num,
            body,
            existing_comment_id,
        )
        return {
            "posted": True,
            "comment_action": action,
            "comment_id": comment_id,
            "url": review_url,
            "bundle_written": bundle_written,
        }
    except Exception as exc:  # noqa: BLE001
        if not post_non_fatal:
            raise
        return {
            "posted": False,
            "comment_action": "error",
            "comment_id": existing_comment_id,
            "url": review_url,
            "bundle_written": bundle_written,
            "error": str(exc),
        }
