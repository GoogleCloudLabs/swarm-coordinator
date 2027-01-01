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

"""Pull request enrichment, status listing, board sync, and nit tracking."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.backlog import (
    inspect_main_relation,
    is_pure_main_merge_since_adv_lgtm,
    load_command_tickets,
    load_local_markdown_tickets,
)
from coord_lib.config import (
    _SYNC_BOARD_OPEN_PRS_QUERY,
    DEFAULT_CONFIG,
    DEFAULT_RUNTIME_REL,
    GraphQLRateLimitError,
    RemoteRepoInfo,
    _ci_required,
    _configured_base_branch,
    _format_graphql_fallback_warning,
    _get_graphql_cooldown_state,
    _is_bot_login,
    _nit_tracker_numbers,
    _observe_graphql_rate_limit,
    _record_graphql_cooldown,
    _resolve_graphql_min_remaining,
    _resolve_settle_seconds,
    _runtime_context,
    _utc_now,
    _view_only,
    discover_worktree_root,
    extract_pr_issue_refs,
    extract_text_blockers,
    fetch_board_map,
    gh_rest_json,
    gql,
    matches_any_pattern,
    normalized_label_names,
    parse_iso_timestamp,
    read_gh_meta_cache,
    resolve_backlog_source,
    run_gh_cli,
    select_primary_pr_issue,
    update_gh_meta_cache,
)
from coord_lib.overlap_policy import check_live_pr_base, resolve_overlapping_tickets
from coord_lib.pr_queries import (
    FETCH_GAP_CHECKS,
    FETCH_GAP_LABELS,
    FETCH_GAP_REVIEW_THREADS,
    _check_context_kind_and_name,
    _fetch_open_prs_with_fallback,
    _fill_base_branch,
    _fill_review_threads,
    _normalize_github_timestamp,
    _read_bot_pr_transition_map,
    _rest_label_nodes,
    _rest_list_all_pages,
    _safe_parse_iso_timestamp,
    deduplicate_check_contexts,
)
from coord_lib.verdicts import (
    VERDICT_CHANGES_NEEDED,
    _has_reply_after,
    _verdict_comments_in_order,
    _verdict_commit_for_head,
    configured_trusted_logins,
    is_trusted_author,
    resolve_viewer_login,
    summarize_adversarial_reviews,
)


def normalized_human_review_labels(cfg: dict[str, Any] | None) -> list[str]:
    """The `human_review_labels` setting as trimmed lower-case names, each once.

    Omitting the key (or setting it to None) falls back to DEFAULT_CONFIG; an explicit
    empty list `[]` disables label-based holds.
    """
    if (
        not isinstance(cfg, dict)
        or "human_review_labels" not in cfg
        or cfg.get("human_review_labels") is None
    ):
        return normalized_label_names(DEFAULT_CONFIG, "human_review_labels")
    return normalized_label_names(cfg, "human_review_labels")


_PREVIEW_WAVE_REF_RE = re.compile(r"(?:^|/)preview/wave-(\d+)$")


def _wave_num_from_branch(ref: str) -> int | None:
    match = _PREVIEW_WAVE_REF_RE.search(str(ref or "").strip())
    return int(match.group(1)) if match else None


def _read_wave_review_rows_fallback(repo_root: Path) -> list[dict[str, Any]]:
    path = repo_root / DEFAULT_RUNTIME_REL / "wave_reviews.jsonl"
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    rows: list[dict[str, Any]] = []
    for ln in lines:
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _compute_wave_review_state_fallback(
    rows: list[dict[str, Any]],
    wave: int,
    *,
    head_ref: str,
    current_head_sha: str | None,
) -> dict[str, Any]:
    decisions = [
        r
        for r in rows
        if (
            (
                isinstance(r.get("wave"), int)
                and not isinstance(r.get("wave"), bool)
                and r["wave"] == wave
            )
            or (isinstance(r.get("wave"), str) and r["wave"].isdigit() and int(r["wave"]) == wave)
        )
        and r.get("action") in ("approve", "request_fixes")
    ]
    last = decisions[-1] if decisions else None
    if last is None:
        state = "AWAITING_WAVE_REVIEW"
    elif last.get("action") == "request_fixes":
        state = "FIXES_REQUESTED"
    elif current_head_sha and str(last.get("head_sha") or "") == current_head_sha:
        state = "APPROVED"
    else:
        state = "STALE_HEAD"
    return {"ok": True, "wave": wave, "state": state, "head_ref": head_ref}


def _extract_label_conn(conn: Any) -> tuple[list[str], bool]:
    """Extract label names from a GraphQL connection; False when missing, malformed, or paged."""
    if not isinstance(conn, dict):
        return [], False
    page_info = conn.get("pageInfo")
    if not isinstance(page_info, dict) or page_info.get("hasNextPage") is not False:
        return [], False
    nodes = conn.get("nodes")
    if not isinstance(nodes, list):
        return [], False
    names: list[str] = []
    for item in nodes:
        if not isinstance(item, dict):
            return [], False
        raw_name = item.get("name")
        if not isinstance(raw_name, str) or not raw_name.strip():
            return [], False
        names.append(raw_name.strip())
    return names, True


def _format_human_review_hold_reason(matches: list[dict[str, Any]]) -> str | None:
    if not matches:
        return None
    parts: list[str] = []
    for m in matches:
        kind = "PR" if m["source"] == "pr" else "issue"
        num = m.get("number")
        suffix = f" #{num}" if num else ""
        parts.append(f"'{m['label']}' on {kind}{suffix}")
    prefix = "label" if len(parts) == 1 else "labels"
    return f"{prefix} {', '.join(parts)}"


def _commit_oid_matches(a: str, b: str) -> bool:
    a_l = str(a or "").strip().lower()
    b_l = str(b or "").strip().lower()
    if len(a_l) < 7 or len(b_l) < 7:
        return False
    return a_l.startswith(b_l) or b_l.startswith(a_l)


def _select_pr_next_action(
    *,
    adv_loop_cap_exceeded: bool = False,
    adv_consecutive_failures: int = 0,
    adv_loop_cap: int = 3,
    is_draft: bool = False,
    failing_checks: list[str] | tuple[str, ...] = (),
    has_conflict: bool = False,
    base_ref_name: str = "",
    base_branch: str = "main",
    needs_human_changes_fix: bool = False,
    unresolved_human_threads: list[Any] | tuple[Any, ...] = (),
    unresolved_untrusted_threads: list[Any] | tuple[Any, ...] = (),
    unresolved_bot_threads: list[Any] | tuple[Any, ...] = (),
    bot_body_inline_reviews: list[Any] | tuple[Any, ...] = (),
    is_bot_pr: bool = False,
    bot_assessment_status: str = "not_applicable",
    bot_assessed_on_head: bool = False,
    needs_adv_rereview: bool = False,
    data_gaps: list[str] | tuple[str, ...] = (),
    pending_checks: list[str] | tuple[str, ...] = (),
    active_contexts_present: bool = False,
    ci_not_required: bool = False,
    local_gate_on_head: bool = False,
    settle_remaining: int | None = None,
    reviewers_needing_rerequest: list[str] | tuple[str, ...] = (),
    review_decision: str = "",
    configured_reviewers: list[str] | tuple[str, ...] = (),
    requested_reviewers: list[str] | tuple[str, ...] = (),
    effective_adv_lgtm: bool = False,
    merge_state: str = "UNKNOWN",
    ci_settled: bool = False,
    dry_run: bool = False,
    auto_merge: bool = False,
    waiting_rerequested_reviewers: list[str] | tuple[str, ...] = (),
    approved_head_by: list[str] | tuple[str, ...] = (),
    has_changes_requested: bool = False,
    human_review_hold: bool = False,
    human_review_hold_via_wave: bool = False,
    wave_review_approved_on_head: bool = False,
) -> str:
    """Pure decision ladder selecting the next coordinator action for an open PR."""
    if adv_loop_cap_exceeded:
        return f"ADV_LOOP_CAP_REACHED ({adv_consecutive_failures}/{adv_loop_cap})"
    if is_draft:
        return "DRAFT_FAILING_CI" if failing_checks else "DRAFT_INTERNAL_LOOP"
    if has_conflict:
        return "CONFLICTING_NEEDS_MAIN_MERGE"
    if base_ref_name and base_ref_name != base_branch:
        return "STACKED_BASE_WAIT_OR_RETARGET"
    if needs_human_changes_fix:
        return "CHANGES_REQUESTED_NEEDS_FIX"
    if unresolved_human_threads:
        return "UNRESOLVED_HUMAN_THREADS"
    if failing_checks:
        return "FAILING_CI"
    if unresolved_bot_threads or bot_body_inline_reviews:
        return "UNRESOLVED_BOT_THREADS"
    if unresolved_untrusted_threads:
        return "UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR"
    if is_bot_pr and bot_assessment_status == "concerns":
        return "BOT_PR_CONCERNS_NEEDS_OPERATOR"
    if is_bot_pr and bot_assessment_status == "assessing":
        return "BOT_PR_ASSESSING"
    if is_bot_pr and not bot_assessed_on_head:
        return "BOT_PR_NEEDS_ASSESSMENT"
    if needs_adv_rereview:
        return "BOUNCE_FIX_NEEDS_ADV_REREVIEW"
    if data_gaps:
        # Nothing past this point may call the pull request ready or mergeable.
        return f"WAITING_COMPLETE_DATA ({','.join(data_gaps)})"
    if not base_ref_name:
        return "WAITING_COMPLETE_DATA (base_branch)"
    if pending_checks or (not active_contexts_present and not ci_not_required):
        return "WAITING_CI"
    if ci_not_required and not local_gate_on_head:
        # With no CI, the local gate is the only proof this commit was tested.
        return "WAITING_LOCAL_GATE"
    if settle_remaining and settle_remaining > 0:
        return f"WAITING_5M_BOT_SETTLE ({settle_remaining}s left)"
    if reviewers_needing_rerequest:
        rereq_str = ",".join(reviewers_needing_rerequest)
        return f"CHANGES_REQUESTED_NEEDS_REREQUEST ({rereq_str})"
    if waiting_rerequested_reviewers:
        wait_str = ",".join(waiting_rerequested_reviewers)
        return f"WAITING_REREVIEW ({wait_str})"
    if has_changes_requested:
        return "WAITING_HUMAN_REVIEW"
    if human_review_hold:
        return "AWAITING_WAVE_REVIEW" if human_review_hold_via_wave else "WAITING_HUMAN_REVIEW"
    if (
        (
            review_decision == "APPROVED"
            or (
                not configured_reviewers
                and not requested_reviewers
                and review_decision == ""
                and effective_adv_lgtm
                and not is_bot_pr
            )
        )
        and merge_state in {"CLEAN", "HAS_HOOKS"}
        and ci_settled
    ):
        if dry_run:
            return "DRY_RUN_HOLD"
        if not auto_merge:
            return "READY_FOR_MANUAL_MERGE"
        return "READY_TO_MERGE"
    if is_bot_pr and ci_settled and merge_state in {"BLOCKED", "CLEAN", "HAS_HOOKS", "UNKNOWN"}:
        if dry_run:
            return "DRY_RUN_HOLD"
        if not auto_merge:
            return "READY_FOR_MANUAL_MERGE"
        return "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"
    if configured_reviewers and not requested_reviewers and review_decision != "APPROVED":
        return "DRY_RUN_NO_REVIEWER_PING" if dry_run else "NEEDS_REVIEWER_REQUEST"
    return "WAITING_HUMAN_REVIEW"


def _enrich_open_pr_node(
    pr: dict[str, Any],
    *,
    repo_root: Path,
    repo_dir: Path,
    remote: RemoteRepoInfo,
    gh_cli: str,
    now: datetime,
    bot_logins: set[str],
    configured_reviewers: list[str],
    ignored_checks: set[str],
    shared_patterns: list[str],
    nit_nums: set[int],
    base_branch: str,
    dry_run: bool,
    auto_merge: bool,
    settle_target: int,
    gate_receipt_map: dict[str, dict[str, Any]],
    verified_gate_shas: set[str],
    existing_ci_ids: set[str],
    allow_ci_ingest: bool,
    bot_pr_transitions: dict[int, dict[str, Any]] | None = None,
    ready_at_map: dict[int, datetime] | None = None,
    owner_login: str = "",
    workers_share_owner_login: bool | None = None,
    ci_required: bool = True,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_cache: dict[tuple[str, str], str] | None = None,
    human_review_labels: list[str] | set[str] | tuple[str, ...] | None = None,
    delivery_mode: str = "github_pr",
    review_surface: str = "github",
    backlog_source: str = "github",
    wave_review_rows: list[dict[str, Any]] | None = None,
    issue_labels_by_num: dict[int, list[str]] | None = None,
    issue_labels_load_failed: bool = False,
) -> dict[str, Any]:
    head_oid = str(pr.get("headRefOid") or "")
    author_obj = pr.get("author") or {}
    author_login = str(author_obj.get("login") or "")
    author_type = str(author_obj.get("__typename") or author_obj.get("type") or "")
    is_draft = bool(pr.get("isDraft"))
    head_branch = str(pr.get("headRefName") or "")
    is_cross_repo = pr.get("isCrossRepository")
    is_bot_pr = (
        author_type.strip().lower() == "bot"
        and is_cross_repo is False
        and _is_bot_login(author_login, bot_logins, author_type=author_type)
    )
    if trusted_logins is None:
        eff_trusted_logins = {
            str(x).strip().lower() for x in (owner_login, *configured_reviewers) if str(x).strip()
        }
    else:
        eff_trusted_logins = set(trusted_logins)
    eff_viewer_cache = viewer_cache if viewer_cache is not None else {}

    def _viewer_login() -> str:
        return resolve_viewer_login(remote, gh_cli, cache=eff_viewer_cache)

    base_ref_name = str(pr.get("baseRefName") or "").strip()

    commit_nodes = (pr.get("commits") or {}).get("nodes") or []
    commit_obj = (commit_nodes[0].get("commit") or {}) if commit_nodes else {}
    committed_dt = parse_iso_timestamp(commit_obj.get("committedDate"))
    rollup = commit_obj.get("statusCheckRollup") or {}
    contexts = (rollup.get("contexts") or {}).get("nodes") or []

    pending_checks: list[str] = []
    failing_checks: list[str] = []
    passing_checks: list[str] = []
    check_run_timings: list[dict[str, Any]] = []
    signal_times: list[datetime] = [committed_dt] if committed_dt else []

    for ctx in deduplicate_check_contexts(contexts):
        tname, cname = _check_context_kind_and_name(ctx)
        if tname == "CheckRun":
            status = (ctx.get("status") or "").upper()
            concl = (ctx.get("conclusion") or "").upper()
            if cname in ignored_checks:
                continue
            suite_obj = ctx.get("checkSuite") if isinstance(ctx.get("checkSuite"), dict) else {}
            wf_obj = (suite_obj.get("workflowRun") or {}).get("workflow") or {}
            wf_name = wf_obj.get("name") or ctx.get("workflowName") or ""
            # CheckRun has no individual queue timestamp; check_suite_created_at is suite-level.
            check_run_timings.append(
                {
                    "kind": "CheckRun",
                    "name": cname,
                    "workflow": str(wf_name),
                    "status": status,
                    "conclusion": concl or None,
                    "created_at": None,
                    "check_suite_created_at": _normalize_github_timestamp(
                        suite_obj.get("createdAt")
                    ),
                    "started_at": _normalize_github_timestamp(
                        ctx.get("startedAt") or ctx.get("started_at")
                    ),
                    "completed_at": _normalize_github_timestamp(
                        ctx.get("completedAt") or ctx.get("completed_at")
                    ),
                }
            )
            comp_dt = _safe_parse_iso_timestamp(
                ctx.get("completedAt")
            ) or _safe_parse_iso_timestamp(ctx.get("startedAt"))
            if comp_dt:
                signal_times.append(comp_dt)
            if status != "COMPLETED":
                pending_checks.append(cname)
            elif concl in {"SUCCESS", "NEUTRAL", "SKIPPED"}:
                passing_checks.append(cname)
            else:
                failing_checks.append(f"{cname}:{concl}")
        elif tname == "StatusContext":
            state = (ctx.get("state") or "").upper()
            if cname in ignored_checks:
                continue
            check_run_timings.append(
                {
                    "kind": "StatusContext",
                    "name": cname,
                    "workflow": "",
                    "status": "PENDING" if state == "PENDING" else "COMPLETED",
                    "conclusion": state or None,
                    "created_at": _normalize_github_timestamp(
                        ctx.get("createdAt") or ctx.get("created_at")
                    ),
                    "check_suite_created_at": None,
                    "started_at": None,
                    "completed_at": None,
                }
            )
            c_dt = _safe_parse_iso_timestamp(ctx.get("createdAt"))
            if c_dt:
                signal_times.append(c_dt)
            if state == "PENDING":
                pending_checks.append(cname)
            elif state == "SUCCESS":
                passing_checks.append(cname)
            else:
                failing_checks.append(f"{cname}:{state}")

    # Parts of the pull request that could not be read in full. A failed call for check
    # results is "unknown": it is never read as "no failures" or as "this repo has no CI".
    data_gaps = sorted({str(g) for g in (pr.get("fetchGaps") or []) if str(g)})
    checks_unknown = FETCH_GAP_CHECKS in data_gaps

    active_contexts_present = bool(passing_checks or pending_checks or failing_checks)
    # A repo that declares it has no CI has no check to wait for. If a check does show up
    # on a PR there, it is handled like any other check.
    ci_not_required = not ci_required and not active_contexts_present and not checks_unknown
    local_gate_on_head = bool(head_oid and head_oid in verified_gate_shas)
    ci_checks_complete = (
        (active_contexts_present and not pending_checks) or ci_not_required
    ) and not checks_unknown
    all_ci_green = ci_checks_complete and not failing_checks

    # Review bots start when a PR is marked ready, so the settle window is measured from the
    # later of "CI finished" and "marked ready". Without this, CI that finished while the PR
    # was still a Draft would make the window look over the moment the PR flips to Ready.
    ready_for_review_dt: datetime | None = None
    if not is_draft:
        if ready_at_map is None:
            ready_at_map = _read_takeover_times(repo_root)
        ready_for_review_dt = ready_at_map.get(int(pr.get("number") or 0))
        if (
            ready_for_review_dt is None
            and all_ci_green
            and settle_target > 0
            and not ci_not_required
        ):
            ready_for_review_dt = _fetch_ready_for_review_at(
                repo_root, remote, gh_cli, int(pr.get("number") or 0), head_oid
            )
        if ready_for_review_dt is not None:
            signal_times.append(ready_for_review_dt)

    latest_signal = max(signal_times) if signal_times else None
    elapsed_since_signal = (
        max(0, int((now - latest_signal).total_seconds())) if latest_signal else 0
    )
    settle_remaining = max(0, settle_target - elapsed_since_signal) if all_ci_green else None
    if ci_not_required:
        # The settle window waits for bots that react to CI; with no CI there is none.
        settle_remaining = 0
    ci_settled = all_ci_green and settle_remaining == 0

    unresolved_bot_threads: list[dict[str, Any]] = []
    unresolved_human_threads: list[dict[str, Any]] = []
    unresolved_untrusted_threads: list[dict[str, Any]] = []
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        if th.get("isResolved"):
            continue
        comments = (th.get("comments") or {}).get("nodes") or []
        if not comments:
            continue
        first = comments[0]
        last = comments[-1]
        c_author_obj = first.get("author") or {}
        c_author = c_author_obj.get("login") or ""
        c_author_type = str(c_author_obj.get("__typename") or c_author_obj.get("type") or "")
        entry: dict[str, Any] = {
            "thread_id": th.get("id"),
            "first_comment_db_id": first.get("databaseId"),
            "author": c_author,
            "last_reply_author": (last.get("author") or {}).get("login") or "",
            "is_outdated": th.get("isOutdated"),
            "path": th.get("path"),
            "line": th.get("line"),
            "snippet": " ".join((first.get("body") or "").split())[:180],
        }
        if _is_bot_login(c_author, bot_logins, author_type=c_author_type, require_allowlist=False):
            unresolved_bot_threads.append(entry)
        else:
            trusted = is_trusted_author(
                first, trusted_logins=eff_trusted_logins, viewer_resolver=_viewer_login
            )
            entry["trusted"] = trusted
            if trusted:
                unresolved_human_threads.append(entry)
            else:
                # Keep snippet strictly from trusted comments so stranger text never enters output.
                entry["snippet"] = ""
                unresolved_untrusted_threads.append(entry)

    bot_body_inline_reviews: list[dict[str, Any]] = []
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        r_author_obj = rev.get("author") or {}
        r_author = r_author_obj.get("login") or ""
        r_author_type = str(r_author_obj.get("__typename") or r_author_obj.get("type") or "")
        r_body = rev.get("body") or ""
        r_oid = (rev.get("commit") or {}).get("oid")
        if _is_bot_login(
            r_author, bot_logins, author_type=r_author_type, require_allowlist=False
        ) and ("Inline Comments" in r_body or "🔴" in r_body or "🟠" in r_body):
            if head_oid and r_oid == head_oid:
                bot_body_inline_reviews.append(
                    {
                        "review_db_id": rev.get("databaseId"),
                        "submitted_at": rev.get("submittedAt"),
                        "commit_oid": r_oid,
                        "snippet": " ".join(r_body.split())[:220],
                    }
                )

    requested_reviewers = [
        (n.get("requestedReviewer") or {}).get("login")
        for n in ((pr.get("reviewRequests") or {}).get("nodes") or [])
        if (n.get("requestedReviewer") or {}).get("login")
    ]
    closing_issues, related_issues = extract_pr_issue_refs(
        pr.get("title") or "",
        pr.get("body") or "",
        head_branch,
        nit_nums,
        closing_issues_references=pr.get("closingIssuesReferences"),
    )
    if failing_checks and allow_ci_ingest and not is_bot_pr and head_oid:
        missing_ci_capture = False
        for raw_chk in failing_checks:
            cname_only = raw_chk.rsplit(":", 1)[0] if ":" in raw_chk else raw_chk
            chk_slug = re.sub(r"[^a-z0-9]+", "-", cname_only.lower()).strip("-")
            if f"{pr['number']}:{head_oid[:7]}:{chk_slug}" not in existing_ci_ids:
                missing_ci_capture = True
                break
        if missing_ci_capture:
            try:
                inferred_issue = select_primary_pr_issue(
                    closing_issues,
                    title=str(pr.get("title") or ""),
                    branch=head_branch,
                )
                ingested = cli_attr("_ingest_pr_ci_failures")(
                    repo_root,
                    remote,
                    int(pr["number"]),
                    gh_cli=gh_cli,
                    issue_num=inferred_issue,
                )
                for rec in ingested.get("recorded") or []:
                    rec_id = str(rec.get("id") or "")
                    if rec_id:
                        existing_ci_ids.add(rec_id)
            except Exception:
                pass
    files_conn = pr.get("files") or {}
    changed_files = sorted({n["path"] for n in (files_conn.get("nodes") or []) if n.get("path")})
    changed_files_truncated = bool((files_conn.get("pageInfo") or {}).get("hasNextPage"))
    main_rel = inspect_main_relation(
        repo_dir,
        head_oid,
        changed_files,
        changed_files_truncated,
        base_branch=base_branch,
        shared_patterns=shared_patterns,
    )
    contains_main = main_rel["contains_origin_main"]

    adv = summarize_adversarial_reviews(
        list((pr.get("comments") or {}).get("nodes") or []),
        head_oid,
        trusted_logins=eff_trusted_logins,
        viewer_resolver=_viewer_login,
    )
    had_prior_adv_review = bool(adv["had_prior_adv_review"])
    had_prior_adv_lgtm = bool(adv["had_prior_adv_lgtm"])
    adv_review_rounds = int(adv["adv_review_rounds"])
    adv_consecutive_failures = int(adv["adv_consecutive_failures"])
    last_adv_review_oid: str | None = adv["last_adv_review_oid"]
    last_adv_review_verdict: str | None = adv["last_adv_review_verdict"]
    adv_lgtm_on_head = bool(adv["adv_lgtm_on_head"])
    first_adv_lgtm_dt: datetime | None = adv["first_adv_lgtm_dt"]
    adv_lgtm_short_oids: set[str] = set(adv["adv_lgtm_short_oids"])
    adv_bounce_origins: list[str] = list(adv["adv_bounce_origins"])
    adv_head_verdict: str | None = adv["head_verdict"]
    adv_verdict_issue: dict[str, str] | None = adv["verdict_issue"]

    latest_human_review: dict[str, dict[str, Any]] = {}
    human_escape_set: set[str] = set()
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        r_author_obj = rev.get("author") or {}
        r_author = r_author_obj.get("login") or ""
        r_author_type = str(r_author_obj.get("__typename") or r_author_obj.get("type") or "")
        if (
            not r_author
            or r_author.strip().lower() == author_login.strip().lower()
            or _is_bot_login(
                r_author, bot_logins, author_type=r_author_type, require_allowlist=False
            )
        ):
            continue
        if not is_trusted_author(
            rev, trusted_logins=eff_trusted_logins, viewer_resolver=_viewer_login
        ):
            continue
        r_state = (rev.get("state") or "").upper()
        if r_state in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
            latest_human_review[r_author] = rev
        if r_state == "CHANGES_REQUESTED" and had_prior_adv_lgtm:
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_short = ((rev.get("commit") or {}).get("oid") or "")[:7]
            if (
                (rev_short and rev_short in adv_lgtm_short_oids)
                or (rev_dt and first_adv_lgtm_dt and rev_dt >= first_adv_lgtm_dt)
                or (first_adv_lgtm_dt is None)
            ):
                human_escape_set.add(r_author)

    approved_by: list[str] = []
    approved_head_by: list[str] = []
    changes_requested_by: list[dict[str, Any]] = []
    for login, rev in sorted(latest_human_review.items()):
        r_state = (rev.get("state") or "").upper()
        if r_state == "APPROVED":
            approved_by.append(login)
            rev_oid = (rev.get("commit") or {}).get("oid") or ""
            if _commit_oid_matches(rev_oid, head_oid):
                approved_head_by.append(login)
        elif r_state == "CHANGES_REQUESTED":
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_oid = (rev.get("commit") or {}).get("oid") or ""
            is_descendant = False
            if head_oid and rev_oid and rev_oid[:7] != head_oid[:7]:
                res = subprocess.run(
                    ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", rev_oid, head_oid],
                    capture_output=True,
                )
                if res.returncode == 0:
                    is_descendant = True
            fix_pushed_since = bool(
                head_oid
                and rev_oid[:7] != head_oid[:7]
                and (
                    (committed_dt and rev_dt and committed_dt > rev_dt)
                    or (is_descendant and latest_signal and rev_dt and latest_signal > rev_dt)
                    or (is_descendant and adv_lgtm_on_head)
                )
            )
            changes_requested_by.append(
                {
                    "login": login,
                    "submitted_at": rev.get("submittedAt"),
                    "commit_oid": rev_oid[:7] if rev_oid else None,
                    "re_requested": login in requested_reviewers,
                    "fix_pushed_since": fix_pushed_since,
                    "replied_since": _has_reply_after(
                        pr,
                        login,
                        rev_dt,
                        bot_logins,
                        pr_author_login=author_login,
                        trusted_logins=eff_trusted_logins,
                        viewer_resolver=_viewer_login,
                    ),
                    "snippet": " ".join((rev.get("body") or "").split())[:200],
                }
            )

    needs_human_changes_fix = any(not d["fix_pushed_since"] for d in changes_requested_by)
    reviewers_needing_rerequest = [
        d["login"] for d in changes_requested_by if d["fix_pushed_since"] and not d["re_requested"]
    ]
    waiting_rerequested_reviewers = [
        d["login"] for d in changes_requested_by if d["fix_pushed_since"] and d["re_requested"]
    ]

    adv_loop_cap = 2 if (not is_draft and had_prior_adv_lgtm) else 3
    adv_loop_cap_exceeded = bool(adv_consecutive_failures >= adv_loop_cap)

    # Carry-over starts from the commit that the latest approval itself named, and only
    # while no later review comment of any kind followed that approval.
    carry_over_oid: str | None = adv["carry_over_oid"]
    pure_main_merge_since_adv_lgtm = bool(
        not adv_lgtm_on_head
        and carry_over_oid
        and not head_oid.startswith(carry_over_oid)
        and not any(d["fix_pushed_since"] for d in changes_requested_by)
        and head_oid
        and is_pure_main_merge_since_adv_lgtm(
            repo_dir,
            carry_over_oid,
            head_oid,
            changed_files,
            base_branch=base_branch,
        )
    )
    effective_adv_lgtm = adv_lgtm_on_head or pure_main_merge_since_adv_lgtm

    needs_adv_rereview = bool(
        not is_draft
        and not is_bot_pr
        and (had_prior_adv_review or any(d["fix_pushed_since"] for d in changes_requested_by))
        and not effective_adv_lgtm
    )

    merge_state = pr.get("mergeStateStatus") or "UNKNOWN"
    # The merge state of every draft reads DRAFT, so a conflict on a draft shows only in
    # the separate `mergeable` field (MERGEABLE, CONFLICTING or UNKNOWN).
    mergeable = str(pr.get("mergeable") or "").upper()
    has_conflict = merge_state == "DIRTY" or mergeable == "CONFLICTING"
    review_decision = pr.get("reviewDecision") or ""
    needs_trial_merge_gate = bool(main_rel["needs_trial_merge_gate"])
    merge_fast_path = bool(not has_conflict and not needs_trial_merge_gate)
    touches_shared_contract = any(matches_any_pattern(p, shared_patterns) for p in changed_files)
    # Feedback a person left after the Ready flip that led to more work counts as a human
    # escape even without a formal "changes requested" review (see the helper for why).
    head_headline = str(commit_obj.get("messageHeadline") or commit_obj.get("message") or "")
    trusted_reviews_for_escapes = [
        rev
        for rev in ((pr.get("reviews") or {}).get("nodes") or [])
        if is_trusted_author(rev, trusted_logins=eff_trusted_logins, viewer_resolver=_viewer_login)
    ]
    trusted_comments_for_escapes = [
        cm
        for cm in ((pr.get("comments") or {}).get("nodes") or [])
        if is_trusted_author(cm, trusted_logins=eff_trusted_logins, viewer_resolver=_viewer_login)
    ]
    trusted_threads_for_escapes: list[dict[str, Any]] = []
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        t_comments = ((th.get("comments") or {}).get("nodes")) or []
        if t_comments and is_trusted_author(
            t_comments[0], trusted_logins=eff_trusted_logins, viewer_resolver=_viewer_login
        ):
            trusted_threads_for_escapes.append(th)
    trusted_pr_for_escapes = {
        **pr,
        "reviews": {"nodes": trusted_reviews_for_escapes},
        "comments": {"nodes": trusted_comments_for_escapes},
        "reviewThreads": {"nodes": trusted_threads_for_escapes},
    }
    human_feedback = cli_attr("detect_post_ready_human_feedback")(
        trusted_pr_for_escapes,
        author_login=author_login,
        owner_login=owner_login,
        bot_logins=bot_logins,
        ready_at=ready_for_review_dt if (not is_draft and not is_bot_pr) else None,
        head_committed_at=committed_dt,
        head_is_merge_sync=bool(
            pure_main_merge_since_adv_lgtm or re.match(r"Merge\s+(?:branch|remote)", head_headline)
        ),
        workers_share_owner_login=workers_share_owner_login,
        head_oid=head_oid,
        trusted_logins=eff_trusted_logins,
        viewer_resolver=_viewer_login,
    )
    # Only an escape marks the pull request. A follow-up (a commit after an approval) is
    # recorded with its own classification and kept out of the escape figures.
    if human_feedback["detected"]:
        human_escape_set.update(human_feedback["reviewers"])
    human_escape_reviewers = sorted(human_escape_set)
    human_escape = bool(human_escape_reviewers)
    human_escape_recorded = False
    if human_feedback["classification"] != "none" and allow_ci_ingest:
        try:
            human_escape_recorded = cli_attr("auto_record_human_escape")(
                repo_root,
                remote.repo_slug,
                pr_num=int(pr.get("number") or 0),
                issue_num=select_primary_pr_issue(
                    closing_issues,
                    title=str(pr.get("title") or ""),
                    branch=head_branch,
                ),
                title=str(pr.get("title") or ""),
                area=(
                    "inferred:"
                    f"{cli_attr('infer_area_slug')(changed_files, str(pr.get('title') or ''))}"
                    if cli_attr("infer_area_slug")(changed_files, str(pr.get("title") or ""))
                    else "unscoped"
                ),
                head_oid=head_oid,
                adv_lgtm_oid=str(last_adv_review_oid or ""),
                reviewers=human_feedback["reviewers"],
                comments=human_feedback["comments"],
                fix_files=changed_files,
                detection=human_feedback["detection"],
                classification=human_feedback["classification"],
                rule=human_feedback["rule"],
                evidence=human_feedback["evidence"],
                extras=cli_attr("escape_record_extras")(
                    human_feedback,
                    cli_attr("read_agent_approvals")(repo_root).get(int(pr.get("number") or 0)),
                ),
            )
        except OSError:
            human_escape_recorded = False

    bot_assessment_status = "needs_assessment" if is_bot_pr else "not_applicable"
    bot_assessed_on_head = False
    bot_assessment_summary = ""
    bot_concerns: list[str] = []

    if is_bot_pr:
        bot_comments = list((pr.get("comments") or {}).get("nodes") or [])
        for cm, parsed, _when in _verdict_comments_in_order(
            bot_comments,
            "bot_pr",
            trusted_logins=eff_trusted_logins,
            viewer_resolver=_viewer_login,
        ):
            c_sha = _verdict_commit_for_head(parsed["shas"], head_oid)
            if c_sha and head_oid and not head_oid.startswith(c_sha):
                continue
            c_body = str(cm.get("body") or "")
            summary_line = " ".join(c_body.splitlines()[:4]).strip()[:240]
            if parsed["verdict"] == VERDICT_CHANGES_NEEDED:
                bot_assessment_status = "concerns"
                bot_assessed_on_head = True
                bot_assessment_summary = summary_line
                bot_concerns = [summary_line]

        if bot_pr_transitions:
            pr_num_int = int(pr["number"])
            btr = bot_pr_transitions.get(pr_num_int)
            if btr is None:
                for iss_id in sorted(closing_issues):
                    if iss_id in bot_pr_transitions:
                        btr = bot_pr_transitions[iss_id]
                        break
            if btr is not None:
                btr_sha = str(btr.get("head_oid") or "").strip().lower()
                head_l = str(head_oid or "").strip().lower()
                ev_name = btr["event"]
                if ev_name == "BOT_PR_APPROVED":
                    sha_ok = bool(
                        btr_sha
                        and head_l
                        and (
                            head_l == btr_sha
                            or (
                                len(btr_sha) >= 7
                                and len(head_l) >= 7
                                and (
                                    head_l.startswith(btr_sha[:7]) or btr_sha.startswith(head_l[:7])
                                )
                            )
                        )
                    )
                else:
                    sha_ok = (
                        not btr_sha
                        or not head_l
                        or head_l.startswith(btr_sha[:7])
                        or btr_sha.startswith(head_l[:7])
                    )
                if sha_ok:
                    reason_txt = str(btr.get("reason") or "").strip()
                    if ev_name == "BOT_PR_CONCERNS":
                        bot_assessment_status = "concerns"
                        bot_assessed_on_head = True
                        if reason_txt:
                            bot_assessment_summary = reason_txt
                            bot_concerns = [reason_txt]
                    elif ev_name == "BOT_PR_APPROVED":
                        bot_assessment_status = "approved"
                        bot_assessed_on_head = True
                        if reason_txt:
                            bot_assessment_summary = reason_txt
                        bot_concerns = []
                    elif ev_name == "BOT_PR_ASSESSING":
                        bot_assessment_status = "assessing"
                        bot_assessed_on_head = False
                        if reason_txt:
                            bot_assessment_summary = reason_txt

    # Labels and human-review hold evaluation (PR + closing issues, failing closed on gaps).
    pr_num_int = int(pr.get("number") or 0)
    hold_label_set = {
        str(x).strip().lower()
        for x in (
            human_review_labels
            if human_review_labels is not None
            else DEFAULT_CONFIG["human_review_labels"]
        )
        if str(x).strip()
    }
    pr_labels: list[str] = []
    labels_gap = FETCH_GAP_LABELS in data_gaps
    if "labels" in pr:
        pr_labels, pr_lbl_ok = _extract_label_conn(pr.get("labels"))
        if not pr_lbl_ok:
            labels_gap = True
    elif pr_num_int > 0 and pr.get("fetchSource") != "rest":
        lbl_items, lbl_ok = _rest_list_all_pages(
            gh_cli,
            remote,
            f"repos/{remote.owner}/{remote.name}/issues/{pr_num_int}/labels",
            preserve_non_dict=True,
        )
        lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
        if lbl_ok and lbl_valid:
            pr_labels = [n["name"] for n in lbl_nodes]
        else:
            labels_gap = True
    else:
        labels_gap = True

    closing_issue_labels: dict[int, list[str]] = {}
    unnumbered_issue_labels: list[str] = []
    if "closingIssuesReferences" in pr:
        cir = pr.get("closingIssuesReferences")
        cir_pi = cir.get("pageInfo") if isinstance(cir, dict) else None
        if (
            not isinstance(cir, dict)
            or not isinstance(cir_pi, dict)
            or cir_pi.get("hasNextPage") is not False
            or not isinstance(cir.get("nodes"), list)
        ):
            labels_gap = True
        else:
            for iss_node in cir.get("nodes") or []:
                if not isinstance(iss_node, dict):
                    labels_gap = True
                    continue
                raw_iss_num = iss_node.get("number")
                valid_iss_num = (
                    raw_iss_num
                    if isinstance(raw_iss_num, int)
                    and not isinstance(raw_iss_num, bool)
                    and raw_iss_num > 0
                    else None
                )
                if valid_iss_num is None:
                    labels_gap = True
                if "labels" in iss_node:
                    iss_lbls, iss_ok = _extract_label_conn(iss_node.get("labels"))
                    if not iss_ok:
                        labels_gap = True
                    elif valid_iss_num is not None:
                        closing_issue_labels[valid_iss_num] = iss_lbls
                    else:
                        unnumbered_issue_labels.extend(iss_lbls)
                elif (
                    valid_iss_num is not None
                    and backlog_source == "github"
                    and pr.get("fetchSource") != "rest"
                ):
                    iss_items, iss_ok = _rest_list_all_pages(
                        gh_cli,
                        remote,
                        f"repos/{remote.owner}/{remote.name}/issues/{valid_iss_num}/labels",
                        preserve_non_dict=True,
                    )
                    iss_nodes, iss_valid = _rest_label_nodes(iss_items) if iss_ok else ([], False)
                    if iss_ok and iss_valid:
                        closing_issue_labels[valid_iss_num] = [n["name"] for n in iss_nodes]
                    else:
                        labels_gap = True
                elif backlog_source == "github":
                    labels_gap = True
    elif backlog_source == "github":
        labels_gap = True

    body_closing_issues, _ = extract_pr_issue_refs(
        pr.get("title") or "",
        pr.get("body") or "",
        head_branch,
        nit_nums,
        closing_issues_references=None,
    )
    all_closing_candidates = closing_issues | body_closing_issues
    if backlog_source in {"local", "command"}:
        # Check configured local/command ticket labels independently of GitHub closing issues
        # and without excluding pr_num_int (local ticket numbers are a separate namespace).
        for iss_n in sorted(all_closing_candidates):
            if issue_labels_load_failed or issue_labels_by_num is None:
                labels_gap = True
            elif iss_n not in issue_labels_by_num:
                labels_gap = True
            else:
                merged_lbls = list(closing_issue_labels.get(iss_n) or [])
                seen_lower = {x.lower() for x in merged_lbls}
                for lbl in issue_labels_by_num[iss_n]:
                    if lbl.lower() not in seen_lower:
                        seen_lower.add(lbl.lower())
                        merged_lbls.append(lbl)
                closing_issue_labels[iss_n] = merged_lbls
    else:
        for iss_n in sorted(all_closing_candidates - {pr_num_int}):
            if iss_n in closing_issue_labels:
                continue
            if pr.get("fetchSource") != "rest":
                iss_items, iss_ok = _rest_list_all_pages(
                    gh_cli,
                    remote,
                    f"repos/{remote.owner}/{remote.name}/issues/{iss_n}/labels",
                    preserve_non_dict=True,
                )
                iss_nodes, iss_valid = _rest_label_nodes(iss_items) if iss_ok else ([], False)
                if iss_ok and iss_valid:
                    closing_issue_labels[iss_n] = [n["name"] for n in iss_nodes]
                else:
                    labels_gap = True
            else:
                labels_gap = True

    if labels_gap and FETCH_GAP_LABELS not in data_gaps:
        data_gaps = sorted({*data_gaps, FETCH_GAP_LABELS})

    human_review_hold_matches: list[dict[str, Any]] = []
    seen_hold_keys: set[tuple[str, int, str]] = set()
    if hold_label_set:
        for lbl in pr_labels:
            if lbl.lower() in hold_label_set:
                hkey = ("pr", pr_num_int, lbl.lower())
                if hkey not in seen_hold_keys:
                    seen_hold_keys.add(hkey)
                    human_review_hold_matches.append(
                        {"label": lbl, "source": "pr", "number": pr_num_int}
                    )
        for iss_n in sorted(closing_issue_labels):
            for lbl in closing_issue_labels[iss_n]:
                if lbl.lower() in hold_label_set:
                    hkey = ("issue", iss_n, lbl.lower())
                    if hkey not in seen_hold_keys:
                        seen_hold_keys.add(hkey)
                        human_review_hold_matches.append(
                            {"label": lbl, "source": "issue", "number": iss_n}
                        )
        for lbl in unnumbered_issue_labels:
            if lbl.lower() in hold_label_set:
                hkey = ("issue", 0, lbl.lower())
                if hkey not in seen_hold_keys:
                    seen_hold_keys.add(hkey)
                    human_review_hold_matches.append({"label": lbl, "source": "issue", "number": 0})

    wave_num = cli_attr("wave_from_ref", _wave_num_from_branch)(head_branch)
    is_wave_ui_batch = (
        str(delivery_mode or "").strip().lower() == "wave_preview"
        and str(review_surface or "").strip().lower() == "coordinator_ui"
        and wave_num is not None
    )
    wave_review_state: str | None = None
    if is_wave_ui_batch and wave_num is not None:
        wr_rows = (
            wave_review_rows
            if wave_review_rows is not None
            else cli_attr("read_wave_review_rows", _read_wave_review_rows_fallback)(repo_root)
        )
        wr_status = cli_attr("compute_wave_review_status", _compute_wave_review_state_fallback)(
            wr_rows,
            wave_num,
            head_ref=head_branch,
            current_head_sha=head_oid or None,
        )
        wave_review_state = str(wr_status.get("state") or "AWAITING_WAVE_REVIEW")

    wave_review_approved_on_head = wave_review_state == "APPROVED"
    # In wave_preview + coordinator_ui, only Wave Review APPROVED at head clears a wave hold.
    hold_cleared_by_approval = (
        wave_review_approved_on_head if is_wave_ui_batch else bool(approved_head_by)
    )
    human_review_hold = bool(human_review_hold_matches) and not hold_cleared_by_approval
    active_hold_matches = human_review_hold_matches if human_review_hold else []
    human_review_hold_reason = _format_human_review_hold_reason(active_hold_matches)
    human_review_hold_via_wave = bool(human_review_hold and is_wave_ui_batch)
    has_changes_requested = bool(changes_requested_by) or (review_decision == "CHANGES_REQUESTED")

    next_action = _select_pr_next_action(
        adv_loop_cap_exceeded=adv_loop_cap_exceeded,
        adv_consecutive_failures=adv_consecutive_failures,
        adv_loop_cap=adv_loop_cap,
        is_draft=is_draft,
        failing_checks=failing_checks,
        has_conflict=has_conflict,
        base_ref_name=base_ref_name,
        base_branch=base_branch,
        needs_human_changes_fix=needs_human_changes_fix,
        unresolved_human_threads=unresolved_human_threads,
        unresolved_untrusted_threads=unresolved_untrusted_threads,
        unresolved_bot_threads=unresolved_bot_threads,
        bot_body_inline_reviews=bot_body_inline_reviews,
        is_bot_pr=is_bot_pr,
        bot_assessment_status=bot_assessment_status,
        bot_assessed_on_head=bot_assessed_on_head,
        needs_adv_rereview=needs_adv_rereview,
        data_gaps=data_gaps,
        pending_checks=pending_checks,
        active_contexts_present=active_contexts_present,
        ci_not_required=ci_not_required,
        local_gate_on_head=local_gate_on_head,
        settle_remaining=settle_remaining,
        reviewers_needing_rerequest=reviewers_needing_rerequest,
        review_decision=review_decision,
        configured_reviewers=configured_reviewers,
        requested_reviewers=requested_reviewers,
        effective_adv_lgtm=effective_adv_lgtm,
        merge_state=merge_state,
        ci_settled=ci_settled,
        dry_run=dry_run,
        auto_merge=auto_merge,
        waiting_rerequested_reviewers=waiting_rerequested_reviewers,
        approved_head_by=approved_head_by,
        has_changes_requested=has_changes_requested,
        human_review_hold=human_review_hold,
        human_review_hold_via_wave=human_review_hold_via_wave,
        wave_review_approved_on_head=wave_review_approved_on_head,
    )

    return {
        "number": pr["number"],
        "title": pr.get("title") or "",
        "url": pr.get("url") or f"{remote.web_base_url}/pull/{pr['number']}",
        "author": author_login,
        "is_bot_pr": is_bot_pr,
        "bot_assessment_status": bot_assessment_status,
        "bot_assessed_on_head": bot_assessed_on_head,
        "bot_assessment_summary": bot_assessment_summary,
        "bot_concerns": bot_concerns,
        "is_draft": is_draft,
        "head_branch": head_branch,
        "base_branch": base_ref_name,
        "configured_base_branch": base_branch,
        "data_gaps": data_gaps,
        "checks_unknown": checks_unknown,
        "check_run_timings": check_run_timings,
        "review_comment_count": pr.get("reviewCommentCount"),
        "head_oid": head_oid,
        "verified_local_gate_on_head": local_gate_on_head,
        "ci_required": ci_required,
        "ci_not_required": ci_not_required,
        "head_gate_receipt": gate_receipt_map.get(head_oid) if head_oid else None,
        "contains_origin_main": contains_main,
        "merge_base_oid": main_rel["merge_base_oid"],
        "changed_files": changed_files,
        "changed_files_truncated": changed_files_truncated,
        "main_advanced_files": main_rel["main_advanced_files"],
        "overlapping_files_with_main": main_rel["overlapping_files_with_main"],
        "shared_contract_advanced_on_main": main_rel["shared_contract_advanced_on_main"],
        "needs_trial_merge_gate": needs_trial_merge_gate,
        "merge_fast_path": merge_fast_path,
        "touches_shared_contract": touches_shared_contract,
        "overlapping_open_prs": [],
        "review_decision": review_decision or None,
        "merge_state_status": merge_state,
        "mergeable": mergeable or None,
        "requested_reviewers": requested_reviewers,
        "approved_by": approved_by,
        "approved_head_by": approved_head_by,
        "changes_requested_by": changes_requested_by,
        "labels": pr_labels,
        "closing_issue_labels": {str(k): v for k, v in sorted(closing_issue_labels.items())},
        "human_review_hold": human_review_hold,
        "human_review_hold_matches": active_hold_matches,
        "human_review_hold_reason": human_review_hold_reason,
        "human_review_hold_via_wave": human_review_hold_via_wave,
        "wave_review_state": wave_review_state,
        "reviewers_needing_rerequest": reviewers_needing_rerequest,
        "waiting_rerequested_reviewers": waiting_rerequested_reviewers,
        "had_prior_adv_review": had_prior_adv_review,
        "had_prior_adv_lgtm": had_prior_adv_lgtm,
        "adv_review_rounds": adv_review_rounds,
        "adv_consecutive_failures": adv_consecutive_failures,
        "adv_loop_cap": adv_loop_cap,
        "adv_loop_cap_exceeded": adv_loop_cap_exceeded,
        "last_adv_review_oid": last_adv_review_oid,
        "last_adv_review_verdict": last_adv_review_verdict,
        "adv_lgtm_on_head": adv_lgtm_on_head,
        "adv_head_verdict": adv_head_verdict,
        "adv_verdict_issue": adv_verdict_issue,
        "effective_adv_lgtm": effective_adv_lgtm,
        "adv_bounce_origins": adv_bounce_origins,
        "pure_main_merge_since_adv_lgtm": pure_main_merge_since_adv_lgtm,
        "needs_adv_rereview": needs_adv_rereview,
        "human_escape": human_escape,
        "human_escape_reviewers": human_escape_reviewers,
        "human_escape_auto": {
            "detected": bool(human_feedback["detected"]),
            "detection": human_feedback["detection"],
            "classification": human_feedback["classification"],
            "rule": human_feedback["rule"],
            "pending_request": human_feedback["pending_request"],
            "comments": human_feedback["comments"][:5],
            "recorded_now": human_escape_recorded,
        },
        "closing_issues": sorted(closing_issues),
        "related_issues": sorted(related_issues),
        "passing_checks_count": len(passing_checks),
        "pending_checks": pending_checks,
        "failing_checks": failing_checks,
        "latest_signal_utc": latest_signal.isoformat() if latest_signal else None,
        "ready_for_review_utc": (ready_for_review_dt.isoformat() if ready_for_review_dt else None),
        "seconds_since_latest_signal": elapsed_since_signal,
        "settle_seconds_remaining": settle_remaining,
        "ci_settled_5m": ci_settled,
        "unresolved_human_threads": unresolved_human_threads,
        "unresolved_untrusted_threads": unresolved_untrusted_threads,
        "unresolved_bot_threads": unresolved_bot_threads,
        "bot_body_inline_reviews_on_head": bot_body_inline_reviews,
        "next_action": next_action,
    }


def _read_takeover_times(repo_root: Path) -> dict[int, datetime]:
    """Latest typed TAKEOVER timestamp per PR, from the local transition log (0 API calls)."""
    latest: dict[int, datetime] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        try:
            lines = fpath.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for ln in lines:
            if '"TAKEOVER"' not in ln:
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if str(row.get("event") or "").upper() != "TAKEOVER":
                continue
            pr_num = row.get("pr")
            when = parse_iso_timestamp(row.get("ts"))
            if isinstance(pr_num, int) and pr_num > 0 and when is not None:
                prev = latest.get(pr_num)
                if prev is None or when > prev:
                    latest[pr_num] = when
    return latest


def _fetch_ready_for_review_at(
    repo_root: Path,
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    head_oid: str,
) -> datetime | None:
    """When the PR was last marked ready for review, from the REST issue events.

    Used only when no local TAKEOVER exists (for example a PR flipped by hand in the web
    UI). The answer is cached per (PR, head commit) so repeat polls cost no API calls.
    """
    cache = read_gh_meta_cache(repo_root).get("ready_for_review_events") or {}
    cached = cache.get(str(pr_num))
    if isinstance(cached, dict) and str(cached.get("head_oid") or "") == head_oid:
        return parse_iso_timestamp(cached.get("at"))
    latest: datetime | None = None
    try:
        for page in range(1, 4):
            events = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues/{pr_num}/events?per_page=100&page={page}",
                host=remote.host,
            )
            if not isinstance(events, list) or not events:
                break
            for ev in events:
                if isinstance(ev, dict) and ev.get("event") == "ready_for_review":
                    when = parse_iso_timestamp(ev.get("created_at"))
                    if when is not None and (latest is None or when > latest):
                        latest = when
            if len(events) < 100:
                break
    except Exception:
        return None
    update_gh_meta_cache(
        repo_root,
        ready_for_review_events={
            str(pr_num): {"head_oid": head_oid, "at": latest.isoformat() if latest else None}
        },
    )
    return latest


def _compute_pr_rows(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    *,
    use_cache: bool = True,
    settle_seconds: int | None = None,
    auto_record_ci: bool = True,
    complete_threads_for: int | None = None,
) -> list[dict[str, Any]]:
    """Fetch and enrich every open PR, and store the result in gh_meta_cache.json.

    `complete_threads_for` names one pull request whose review threads must be known. When
    its data came over REST, which cannot say whether a thread is resolved, one small
    query reads them. This is for the Ready check, not for routine polling.
    """
    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    configured_reviewers = [
        str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
    ]
    ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
    shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    nit_nums = _nit_tracker_numbers(cfg)
    base_branch = _configured_base_branch(cfg)
    dry_run = bool(cfg.get("dry_run", False))
    auto_merge = bool(cfg.get("auto_merge", False))
    settle_target = (
        max(0, int(settle_seconds)) if settle_seconds is not None else _resolve_settle_seconds(cfg)
    )

    min_remaining = _resolve_graphql_min_remaining(cfg)
    prs, prs_rest_warning = cli_attr(
        "_fetch_open_prs_with_fallback", _fetch_open_prs_with_fallback
    )(
        remote,
        gh_cli=gh_cli,
        repo_root=repo_root,
        use_cache=use_cache,
        min_remaining=min_remaining,
    )

    if complete_threads_for is not None:
        for raw_pr in prs:
            if isinstance(raw_pr, dict) and int(raw_pr.get("number") or 0) == int(
                complete_threads_for
            ):
                if FETCH_GAP_REVIEW_THREADS in (raw_pr.get("fetchGaps") or []):
                    _fill_review_threads(raw_pr, remote, gh_cli=gh_cli)
                if not str(raw_pr.get("baseRefName") or "").strip():
                    _fill_base_branch(raw_pr, remote, gh_cli=gh_cli)

    now = cli_attr("_utc_now", _utc_now)()
    gate_receipt_map = cli_attr("_read_gate_receipt_map")(repo_root)
    verified_gate_shas = set(gate_receipt_map.keys())
    bot_pr_transitions = _read_bot_pr_transition_map(repo_root)
    existing_ci_ids = cli_attr("_read_existing_ci_failure_ids")(repo_root, remote.repo_slug)
    ready_at_map = _read_takeover_times(repo_root)
    trusted_logins = configured_trusted_logins(cfg)
    viewer_cache: dict[tuple[str, str], str] = {}
    human_review_labels = normalized_human_review_labels(cfg)
    delivery_mode = str(cfg.get("delivery_mode") or "github_pr").strip().lower()
    review_surface = str(cfg.get("review_surface") or "github").strip().lower()
    backlog_source = resolve_backlog_source(repo_root, cfg)
    wave_review_rows: list[dict[str, Any]] | None = None
    if delivery_mode == "wave_preview" and review_surface == "coordinator_ui":
        wave_review_rows = cli_attr("read_wave_review_rows", _read_wave_review_rows_fallback)(
            repo_root
        )
    issue_labels_by_num: dict[int, list[str]] | None = None
    issue_labels_load_failed = False
    if backlog_source in {"local", "command"} and prs:
        try:
            raw_tickets = (
                cli_attr("load_local_markdown_tickets", load_local_markdown_tickets)(repo_root, cfg)
                if backlog_source == "local"
                else cli_attr("load_command_tickets", load_command_tickets)(repo_root, cfg)
            )
            issue_labels_by_num = {
                int(t["number"]): [
                    str(x).strip() for x in (t.get("labels") or []) if str(x).strip()
                ]
                for t in raw_tickets
                if isinstance(t, dict) and isinstance(t.get("number"), int)
            }
        except Exception:
            issue_labels_load_failed = True
    results: list[dict[str, Any]] = [
        _enrich_open_pr_node(
            pr,
            repo_root=repo_root,
            repo_dir=repo_dir,
            remote=remote,
            gh_cli=gh_cli,
            now=now,
            bot_logins=bot_logins,
            configured_reviewers=configured_reviewers,
            ignored_checks=ignored_checks,
            shared_patterns=shared_patterns,
            nit_nums=nit_nums,
            base_branch=base_branch,
            dry_run=dry_run,
            auto_merge=auto_merge,
            settle_target=settle_target,
            gate_receipt_map=gate_receipt_map,
            verified_gate_shas=verified_gate_shas,
            existing_ci_ids=existing_ci_ids,
            allow_ci_ingest=auto_record_ci,
            bot_pr_transitions=bot_pr_transitions,
            ready_at_map=ready_at_map,
            owner_login=str(cfg.get("owner_login") or ""),
            workers_share_owner_login=cli_attr("workers_share_owner_login_setting")(cfg),
            ci_required=_ci_required(cfg),
            trusted_logins=trusted_logins,
            viewer_cache=viewer_cache,
            human_review_labels=human_review_labels,
            delivery_mode=delivery_mode,
            review_surface=review_surface,
            backlog_source=backlog_source,
            wave_review_rows=wave_review_rows,
            issue_labels_by_num=issue_labels_by_num,
            issue_labels_load_failed=issue_labels_load_failed,
        )
        for pr in prs
    ]

    if resolve_overlapping_tickets(cfg) == "together":
        check_live_pr_base(repo_dir, base_branch, results)

    for i, r_a in enumerate(results):
        set_a = set(r_a["changed_files"])
        if not set_a:
            continue
        overlaps_list: list[dict[str, Any]] = []
        for j, r_b in enumerate(results):
            if i == j:
                continue
            shared = sorted(set_a & set(r_b["changed_files"]))
            if shared:
                overlaps_list.append({"pr": r_b["number"], "files": shared})
        r_a["overlapping_open_prs"] = sorted(overlaps_list, key=lambda x: x["pr"])

    update_gh_meta_cache(
        repo_root,
        open_prs=results,
        sync_ok=True,
        sync_warning=prs_rest_warning,
        clear_warning=prs_rest_warning is None,
    )
    return results


def _default_worktree(args: argparse.Namespace) -> Path:
    """The checkout a command acts on when no --worktree is given.

    That is the checkout holding --repo-dir or the current folder: a linked worktree's own
    folder when the command is run from one, even though the repository root is the main
    checkout.
    """
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    return discover_worktree_root(Path(raw_dir).resolve() if raw_dir else None)


def _resolve_repo_dir(args: argparse.Namespace, repo_root: Path) -> Path:
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    return Path(raw_dir).resolve() if raw_dir else repo_root


def _git_fetch_origin(repo_dir: Path) -> None:
    if _view_only():
        return
    if repo_dir.exists() and (repo_dir / ".git").exists():
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
            text=True,
        )


def cmd_prs(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    if not getattr(args, "no_fetch", False):
        cli_attr("_git_fetch_origin", _git_fetch_origin)(repo_dir)

    results = cli_attr("_compute_pr_rows", _compute_pr_rows)(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        use_cache=not bool(getattr(args, "no_cache", False) or getattr(args, "force", False)),
        settle_seconds=args.settle_seconds,
        auto_record_ci=not bool(getattr(args, "no_auto_record_ci", False)) and not _view_only(),
    )

    if args.json:
        print(json.dumps(results, indent=2))
        return 0

    for r in results:
        fast_tag = "trial_gate=skip" if not r["needs_trial_merge_gate"] else "trial_gate=NEEDED"
        print(
            f"PR #{r['number']} [{r['next_action']}] {r['head_branch']}->{r['base_branch']}"
            f" @ {r['head_oid'][:7]} (review={r['review_decision'] or '-'},"
            f" merge={r['merge_state_status']}, main_in_head={r['contains_origin_main']},"
            f" {fast_tag}, settled_5m={r['ci_settled_5m']},"
            f" human_threads={len(r['unresolved_human_threads'])},"
            f" untrusted_threads={len(r['unresolved_untrusted_threads'])},"
            f" bot_threads={len(r['unresolved_bot_threads'])})"
        )
        print(f"    {r['title']}")
        if r["overlapping_open_prs"]:
            ov_str = "; ".join(
                f"PR #{o['pr']} ({', '.join(o['files'][:4])}{'...' if len(o['files']) > 4 else ''})"
                for o in r["overlapping_open_prs"]
            )
            print(f"    OPEN PR OVERLAPS: {ov_str}")
        if not r["contains_origin_main"] and r["needs_trial_merge_gate"]:
            print(
                f"    TRIAL MERGE GATE NEEDED: main_overlaps={r['overlapping_files_with_main']}"
                f" shared_contracts={r['shared_contract_advanced_on_main']}"
            )
        if r["pure_main_merge_since_adv_lgtm"]:
            print(
                f"    PURE MAIN MERGE SINCE ADV LGTM"
                f" ({r['last_adv_review_oid']} -> {r['head_oid'][:7]}): adv re-review skipped"
            )
        if r["human_escape"]:
            print(f"    HUMAN ESCAPE AFTER ADV LGTM: {r['human_escape_reviewers']}")
        if r.get("human_review_hold_reason"):
            print(f"    HUMAN REVIEW HOLD: {r['human_review_hold_reason']}")
        if r["failing_checks"]:
            print(f"    FAILING: {r['failing_checks']}")
        if r["pending_checks"]:
            print(f"    PENDING: {r['pending_checks']}")
        if r["changes_requested_by"]:
            for d in r["changes_requested_by"]:
                status_tag = (
                    "fix pushed, awaiting re-review"
                    if d["fix_pushed_since"] and d["re_requested"]
                    else "fix pushed, needs adv-rev + re-request"
                    if d["fix_pushed_since"]
                    else "NEEDS DEV FIX"
                )
                suffix = f" -> {d['snippet']}" if d["snippet"] else ""
                print(
                    f"    CHANGES_REQUESTED by @{d['login']} @ {d['commit_oid']}"
                    f" [{status_tag}]{suffix}"
                )
        if r["needs_adv_rereview"]:
            print(
                f"    NEEDS ADV REREVIEW: head {r['head_oid'][:7]} has no Adversarial Review LGTM"
                f" (last adv review: {r['last_adv_review_oid'] or 'none'})"
            )
        for t in r["unresolved_human_threads"]:
            print(
                f"    HUMAN THREAD [{t['thread_id']}] @{t['author']}"
                f" {t['path']}:{t['line']} -> {t['snippet'][:100]}"
            )
        for t in r.get("unresolved_untrusted_threads") or []:
            print(
                f"    UNTRUSTED THREAD [{t['thread_id']}] @{t['author']}"
                f" {t['path']}:{t['line']} (operator triage required)"
            )
        for t in r["unresolved_bot_threads"]:
            print(
                f"    BOT THREAD   [{t['thread_id']}]"
                f" {t['path']}:{t['line']} -> {t['snippet'][:100]}"
            )
        if r["bot_body_inline_reviews_on_head"]:
            cnt = len(r["bot_body_inline_reviews_on_head"])
            print(f"    BOT BODY INLINE ON HEAD: {cnt} review(s)")
    return 0


def _projects_v2_skip_warning(
    action: str,
    repo_root: Path | None,
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    exc: BaseException | None = None,
) -> str:
    """Describe why a Projects V2 GraphQL step was skipped while the budget is paused."""
    state = _get_graphql_cooldown_state(repo_root, host=remote.host)
    if not state["active"] and exc is not None:
        state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
    detail = _format_graphql_fallback_warning(state) if state["active"] else str(exc or "")
    return f"Skipped Projects V2 {action}: {detail}. Re-run after the GraphQL budget resets."


def cmd_sync_board(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print("No project_id configured in coordinator.json; skipping Projects V2 sync.")
        return 0

    nit_nums = _nit_tracker_numbers(cfg)
    min_remaining = _resolve_graphql_min_remaining(cfg)
    try:
        field_id, opt, by_num = cli_attr("fetch_board_map", fetch_board_map)(
            project_id,
            gh_cli=gh_cli,
            host=remote.host,
            include_relations=True,
            repo_root=repo_root,
            min_remaining=min_remaining,
            remote=remote,
        )
        open_prs_resp = cli_attr("gql", gql)(
            _SYNC_BOARD_OPEN_PRS_QUERY,
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
        )
        _observe_graphql_rate_limit(
            open_prs_resp, host=remote.host, repo_root=repo_root, min_remaining=min_remaining
        )
        open_prs = open_prs_resp["data"]["repository"]["pullRequests"]["nodes"]
    except GraphQLRateLimitError as exc:
        print(_projects_v2_skip_warning("sync", repo_root, remote, gh_cli=gh_cli, exc=exc))
        return 0

    pr_closed_nums: set[int] = set()
    pr_draft_nums: set[int] = set()
    for pr in open_prs:
        closing, _ = extract_pr_issue_refs(
            pr.get("title") or "",
            pr.get("body") or "",
            pr.get("headRefName") or "",
            nit_nums,
            closing_issues_references=pr.get("closingIssuesReferences"),
        )
        if pr.get("isDraft"):
            pr_draft_nums |= closing
        else:
            pr_closed_nums |= closing

    open_issue_nums = {n for n, entry in by_num.items() if entry["content"].get("state") == "OPEN"}
    desired: dict[int, str] = {}
    for n, entry in by_num.items():
        c = entry["content"]
        cur = entry["status"]
        native_open = {b["number"] for b in c["blockedBy"]["nodes"] if b["state"] == "OPEN"}
        text_open = {b for b in extract_text_blockers(c.get("body") or "") if b in open_issue_nums}
        open_blockers = sorted(native_open | text_open)
        has_ready_pr = n in pr_closed_nums or any(
            p["state"] == "OPEN" for p in c["closedByPullRequestsReferences"]["nodes"]
        )
        if c["state"] == "CLOSED":
            desired[n] = "Done"
        elif has_ready_pr and n not in pr_draft_nums:
            desired[n] = "In review"
        elif n in pr_draft_nums:
            desired[n] = "In progress"
        elif open_blockers:
            desired[n] = "Blocked"
        elif cur in {"In progress", "Blocked"}:
            desired[n] = cur
        else:
            desired[n] = "Ready"

    changes = {
        n: (by_num[n]["status"], s)
        for n, s in desired.items()
        if s in opt and by_num[n]["status"] != s
    }
    for n, (old, new) in sorted(changes.items()):
        print(f"#{n:<4} {old or '-':<12} -> {new:<12} {by_num[n]['content']['title'][:70]}")
    print(f"{len(changes)} change(s){'' if args.apply else ' (dry run; pass --apply)'}")
    if args.apply and changes:
        # The read queries above may have taken the budget below the floor.
        if _get_graphql_cooldown_state(repo_root, host=remote.host)["active"]:
            print(_projects_v2_skip_warning("apply", repo_root, remote, gh_cli=gh_cli))
            return 0
        applied = 0
        try:
            for n, (_, new) in sorted(changes.items()):
                cli_attr("gql", gql)(
                    "mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){"
                    " updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,"
                    "fieldId:$f,value:{singleSelectOptionId:$o}}){ projectV2Item{ id } } }",
                    gh_cli=gh_cli,
                    host=remote.host,
                    p=project_id,
                    i=by_num[n]["item_id"],
                    f=field_id,
                    o=opt[new],
                )
                applied += 1
        except GraphQLRateLimitError as exc:
            print(f"applied {applied} of {len(changes)} change(s)")
            print(_projects_v2_skip_warning("apply", repo_root, remote, gh_cli=gh_cli, exc=exc))
            return 0
        print("applied")
    elif args.apply:
        print("applied")
    return 0


def cmd_set_status(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print(f"No project_id configured; skipped status update for #{args.issue}.")
        return 0

    try:
        return _set_project_status(args, repo_root, cfg, remote, gh_cli, project_id)
    except GraphQLRateLimitError as exc:
        print(
            _projects_v2_skip_warning(
                f"status update for #{args.issue}", repo_root, remote, gh_cli=gh_cli, exc=exc
            )
        )
        return 0


def _set_project_status(
    args: argparse.Namespace,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    project_id: str,
) -> int:
    field_id, opt, by_num = cli_attr("fetch_board_map", fetch_board_map)(
        project_id,
        gh_cli=gh_cli,
        host=remote.host,
        repo_root=repo_root,
        min_remaining=_resolve_graphql_min_remaining(cfg),
        remote=remote,
    )
    if args.status not in opt:
        raise SystemExit(f"Unknown status {args.status!r}; valid: {sorted(opt)}")

    issue_num = int(args.issue)
    if issue_num in by_num:
        item_id = by_num[issue_num]["item_id"]
    else:
        iss_id = cli_attr("gql", gql)(
            "query($o:String!,$r:String!,$n:Int!){"
            " repository(owner:$o,name:$r){ issue(number:$n){ id } } }",
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
            n=issue_num,
        )["data"]["repository"]["issue"]["id"]
        item_id = cli_attr("gql", gql)(
            "mutation($p:ID!,$c:ID!){"
            " addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }",
            gh_cli=gh_cli,
            host=remote.host,
            p=project_id,
            c=iss_id,
        )["data"]["addProjectV2ItemById"]["item"]["id"]

    cli_attr("gql", gql)(
        "mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){"
        " updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,"
        "fieldId:$f,value:{singleSelectOptionId:$o}}){ projectV2Item{ id } } }",
        gh_cli=gh_cli,
        host=remote.host,
        p=project_id,
        i=item_id,
        f=field_id,
        o=opt[args.status],
    )
    print(f"Set #{issue_num} -> {args.status}")
    return 0


def _resolve_nit_collector_issue(
    epic_arg: str | None,
    collector_issue_arg: int | None,
    config: dict[str, Any],
) -> int | None:
    if collector_issue_arg and collector_issue_arg > 0:
        return int(collector_issue_arg)
    nit_map = config.get("nit_collector_issues")
    if isinstance(nit_map, dict):
        if epic_arg:
            key = str(epic_arg).lower().lstrip("#")
            mapped = nit_map.get(key) or nit_map.get(f"e{key}")
            if isinstance(mapped, int) and mapped > 0:
                return mapped
            if key.isdigit():
                return int(key)
        default_num = nit_map.get("default")
        if isinstance(default_num, int) and default_num > 0:
            return default_num
    elif epic_arg:
        key = str(epic_arg).lower().lstrip("#")
        if key.isdigit():
            return int(key)
    return None


def cmd_append_nits(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    collector_issue = (
        None
        if args.local_only
        else _resolve_nit_collector_issue(args.epic, args.collector_issue, cfg)
    )

    ref_parts: list[str] = []
    if args.pr:
        ref_parts.append(f"PR #{args.pr}")
    if args.issue:
        if args.pr:
            ref_parts.append(f"(Issue #{args.issue})")
        else:
            ref_parts.append(f"Issue #{args.issue}")
    prefix = " ".join(ref_parts) if ref_parts else "Nit"

    if collector_issue is not None:
        raw = cli_attr("run_gh_cli", run_gh_cli)(
            gh_cli,
            [
                "issue",
                "view",
                str(collector_issue),
                "-R",
                remote.gh_repo_arg,
                "--json",
                "body",
            ],
        )
        body = (json.loads(raw).get("body") or "").rstrip()
        added: list[str] = []
        for nit in args.nit:
            clean = " ".join(nit.strip().split())
            if not clean:
                continue
            line = f"- [ ] {prefix}: {clean}"
            if clean.lower() in body.lower():
                continue
            body = f"{body}\n{line}" if body else line
            added.append(line)

        if added:
            with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as tf:
                tf.write(body + "\n")
                tmp_path = tf.name
            try:
                cli_attr("run_gh_cli", run_gh_cli)(
                    gh_cli,
                    [
                        "issue",
                        "edit",
                        str(collector_issue),
                        "-R",
                        remote.gh_repo_arg,
                        "--body-file",
                        tmp_path,
                    ],
                )
            finally:
                Path(tmp_path).unlink(missing_ok=True)
        payload = {
            "target": f"issue:#{collector_issue}",
            "added": added,
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        elif not added:
            print(f"No new nits to append to #{collector_issue} (already present).")
        else:
            print(f"Appended {len(added)} nit(s) to #{collector_issue}:")
            for line in added:
                print(f"  {line}")
        return 0

    local_nit_file = repo_root / ".agents" / "coordinator" / "nit-backlog.md"
    local_nit_file.parent.mkdir(parents=True, exist_ok=True)
    coord_gitignore = local_nit_file.parent / ".gitignore"
    if coord_gitignore.is_file():
        tracked_chk = subprocess.run(
            ["git", "-C", str(repo_root), "ls-files", "--error-unmatch", str(local_nit_file)],
            capture_output=True,
        )
        if tracked_chk.returncode != 0:
            existing_ig = coord_gitignore.read_text(encoding="utf-8", errors="replace")
            ig_lines = {ln.strip() for ln in existing_ig.splitlines() if ln.strip()}
            if "nit-backlog.md" not in ig_lines:
                suffix = "" if existing_ig.endswith("\n") or not existing_ig else "\n"
                coord_gitignore.write_text(
                    f"{existing_ig}{suffix}nit-backlog.md\n",
                    encoding="utf-8",
                )
    existing = (
        local_nit_file.read_text(encoding="utf-8")
        if local_nit_file.is_file()
        else "# Deferred Non-Blocking Nits\n"
    ).rstrip()
    added_local: list[str] = []
    for nit in args.nit:
        clean = " ".join(nit.strip().split())
        if not clean:
            continue
        line = f"- [ ] {prefix}: {clean}"
        if clean.lower() in existing.lower():
            continue
        existing = f"{existing}\n{line}"
        added_local.append(line)
    if added_local or not local_nit_file.is_file():
        local_nit_file.write_text(existing + "\n", encoding="utf-8")

    payload = {
        "target": str(local_nit_file),
        "added": added_local,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    elif not added_local:
        print(f"No new nits to append to {local_nit_file} (already present).")
    else:
        print(f"Appended {len(added_local)} nit(s) to {local_nit_file}:")
        for line in added_local:
            print(f"  {line}")
    return 0
