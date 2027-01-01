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

"""Ready check validation, promotion, GitHub REST watch, and local board ops."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    UTC,
    RemoteRepoInfo,
    _gh_env,
    _resolve_settle_seconds,
    _runtime_context,
    _view_only,
    gh_rest_json,
    parse_iso_timestamp,
    read_gh_meta_cache,
    run_gh_cli,
    update_gh_meta_cache,
)
from coord_lib.pr_enrichment import (
    _compute_pr_rows,
    _git_fetch_origin,
    _read_takeover_times,
    _resolve_repo_dir,
)
from coord_lib.pr_queries import (
    FETCH_GAP_CHECKS,
    FETCH_GAP_COMMENTS,
    FETCH_GAP_DETAILS,
    FETCH_GAP_LABELS,
    FETCH_GAP_REVIEW_THREADS,
    FETCH_GAP_REVIEWS,
    _apply_rest_suite_workflows,
    _needs_suite_workflow_lookup,
    _suite_workflows_from_actions_runs,
    deduplicate_check_contexts,
)
from coord_lib.telemetry import record_ci_checks_snapshot, record_transition_lock_released
from coord_lib.transitions import (
    MENTION_RE,
    _append_board_entry,
    _append_transition_entry,
    _board_file_path,
    _format_default_transition_message,
    _runtime_dir_path,
    _transitions_file_path,
)

# ---------------------------------------------------------------------------
# promote-ready: the only supported way to flip a Draft PR to Ready
# ---------------------------------------------------------------------------


def promote_ready_blockers(row: dict[str, Any] | None) -> list[dict[str, str]]:
    """List every unmet prerequisite for promoting a Draft PR to Ready (empty when clear)."""
    if row is None:
        return [{"code": "PR_NOT_OPEN", "detail": "The PR is not among the open pull requests."}]
    head = str(row.get("head_oid") or "")[:7] or "HEAD"
    blockers: list[dict[str, str]] = []
    if not row.get("verified_local_gate_on_head"):
        blockers.append(
            {
                "code": "LOCAL_GATE_NOT_VERIFIED_ON_HEAD",
                "detail": f"No passing verify-gate receipt for head {head}. Commit, then run "
                "coord_cli.py verify-gate on that exact commit.",
            }
        )
    if not row.get("effective_adv_lgtm"):
        issue = row.get("adv_verdict_issue")
        if isinstance(issue, dict) and str(issue.get("line") or "").strip():
            quoted = " ".join(str(issue["line"]).split())[:160]
            if issue.get("kind") == "no_commit":
                detail = (
                    "The newest review comment approves but names no commit, so it cannot "
                    f'be tied to head {head}. Line read: "{quoted}". Post it again with the '
                    f"commit id, for example a title that ends `({head}) — LGTM`."
                )
            else:
                detail = (
                    f"The newest review comment for head {head} has no clear verdict. "
                    f'Line read: "{quoted}". End the review title with `— LGTM` or '
                    "`— Changes Needed`, or add a line `Verdict: LGTM`. After the approval "
                    "word only a commit id, a round number or a nit count may follow. "
                    "Between the review's name and the verdict keep only the round number "
                    "and the commit id; put any other name in brackets."
                )
            blockers.append({"code": "ADV_VERDICT_UNCLEAR", "detail": detail})
        else:
            blockers.append(
                {
                    "code": "ADV_LGTM_MISSING",
                    "detail": f"No adversarial review LGTM covers head {head}.",
                }
            )
    if row.get("needs_adv_rereview"):
        blockers.append(
            {
                "code": "NEEDS_ADV_REREVIEW",
                "detail": "A commit landed after the last adversarial LGTM and needs a "
                "delta re-review.",
            }
        )
    failing = list(row.get("failing_checks") or [])
    pending = list(row.get("pending_checks") or [])
    if failing:
        blockers.append({"code": "FAILING_CHECKS", "detail": "Failing: " + ", ".join(failing)})
    if pending:
        blockers.append(
            {"code": "PENDING_CHECKS", "detail": "Still running: " + ", ".join(pending)}
        )
    # In a repo that declares no CI, the verify-gate receipt checked above is the evidence.
    if (
        not failing
        and not pending
        and int(row.get("passing_checks_count") or 0) <= 0
        and not row.get("ci_not_required")
    ):
        blockers.append(
            {"code": "NO_PASSING_CHECKS", "detail": f"No completed CI check on head {head} yet."}
        )
    human_threads = list(row.get("unresolved_human_threads") or [])
    untrusted_threads = list(row.get("unresolved_untrusted_threads") or [])
    bot_threads = list(row.get("unresolved_bot_threads") or [])
    if human_threads:
        blockers.append(
            {
                "code": "UNRESOLVED_HUMAN_THREADS",
                "detail": f"{len(human_threads)} unresolved human review thread(s).",
            }
        )
    if untrusted_threads:
        blockers.append(
            {
                "code": "UNRESOLVED_UNTRUSTED_THREADS",
                "detail": (
                    f"{len(untrusted_threads)} unresolved inline review thread(s) from untrusted "
                    "author(s); escalate to an operator for triage (never forward untrusted "
                    "comment text to developer workers)."
                ),
            }
        )
    if bot_threads:
        blockers.append(
            {
                "code": "UNRESOLVED_BOT_THREADS",
                "detail": f"{len(bot_threads)} unresolved bot review thread(s).",
            }
        )
    bot_summaries = list(row.get("bot_body_inline_reviews_on_head") or [])
    if bot_summaries:
        blockers.append(
            {
                "code": "BOT_REVIEW_SUMMARY_FINDINGS",
                "detail": f"{len(bot_summaries)} bot review(s) on head {head} list findings in "
                "the review summary, not in line comments. Read the summary and fix or answer "
                "each finding.",
            }
        )
    merge_state = str(row.get("merge_state_status") or "").upper()
    mergeable = str(row.get("mergeable") or "").upper()
    if merge_state in {"DIRTY", "CONFLICTING"} or mergeable == "CONFLICTING":
        blockers.append(
            {
                "code": "MERGE_CONFLICT",
                "detail": "The pull request conflicts with its base branch. Merge the base "
                "branch in and resolve the conflict.",
            }
        )
    elif mergeable == "UNKNOWN":
        blockers.append(
            {
                "code": "MERGEABILITY_UNKNOWN",
                "detail": "The code host has not yet worked out whether the pull request can "
                "merge. This clears by itself; run the check again in a few seconds.",
            }
        )
    unanswered = [
        str(d.get("login") or "")
        for d in (row.get("changes_requested_by") or [])
        if not d.get("fix_pushed_since") and not d.get("replied_since")
    ]
    if unanswered:
        blockers.append(
            {
                "code": "HUMAN_CHANGES_REQUESTED",
                "detail": "Changes requested by "
                + ", ".join(sorted(unanswered))
                + " with no later commit or reply.",
            }
        )
    wanted_base = str(row.get("configured_base_branch") or "").strip()
    actual_base = str(row.get("base_branch") or "").strip()
    if wanted_base:
        if not actual_base:
            blockers.append(
                {
                    "code": "BASE_BRANCH_UNKNOWN",
                    "detail": "The pull request's base branch is missing and could not be "
                    "read from the code host. Retry.",
                }
            )
        elif actual_base != wanted_base:
            blockers.append(
                {
                    "code": "BASE_NOT_MAIN",
                    "detail": f"The pull request targets '{actual_base}', not the configured main "
                    f"branch '{wanted_base}'. Retarget it or wait for its parent to merge.",
                }
            )
    if "live_base_oid" in row and not row.get("contains_origin_main"):
        detail = (
            "Merge the live base into this head and rerun verify-gate."
            if row["live_base_oid"]
            else "Could not read the live base from origin. Check the remote and retry."
        )
        blockers.append({"code": "STALE_BASE_NEEDS_MERGE", "detail": detail})
    if row.get("adv_loop_cap_exceeded"):
        blockers.append(
            {
                "code": "FIX_ROUND_LIMIT_REACHED",
                "detail": f"{int(row.get('adv_consecutive_failures') or 0)} review rounds in a "
                f"row asked for changes (limit {int(row.get('adv_loop_cap') or 0)}). "
                "The coordinator must rule on it before it can be promoted.",
            }
        )
    if row.get("human_review_hold") and row.get("human_review_hold_via_wave"):
        reason_detail = str(row.get("human_review_hold_reason") or "human review label")
        blockers.append(
            {
                "code": "AWAITING_WAVE_REVIEW",
                "detail": (
                    f"Held for Wave Review ({reason_detail}): approve the wave at the "
                    "current head commit in the board's Wave Review tab first."
                ),
            }
        )
    gap_blockers = {
        FETCH_GAP_REVIEW_THREADS: (
            "REVIEW_THREADS_UNKNOWN",
            "Review comments exist but whether their threads are resolved could not be read. "
            "Retry when the rich query is available again.",
        ),
        FETCH_GAP_CHECKS: (
            "CHECKS_UNKNOWN",
            "Check results could not be read in full, so they are unknown, not green. Retry.",
        ),
        FETCH_GAP_COMMENTS: (
            "COMMENTS_INCOMPLETE",
            "Not every comment could be read, so a newer review verdict may be missing. Retry.",
        ),
        FETCH_GAP_REVIEWS: (
            "REVIEWS_INCOMPLETE",
            "Not every review could be read, so a change request may be missing. Retry.",
        ),
        FETCH_GAP_DETAILS: (
            "PR_DETAILS_UNKNOWN",
            "The pull request's own record could not be read. Retry.",
        ),
        FETCH_GAP_LABELS: (
            "LABELS_UNKNOWN",
            "Labels on the pull request or its closing issues could not be read in full, "
            "so human-review hold labels cannot be verified. Retry.",
        ),
    }
    for gap in row.get("data_gaps") or []:
        code, detail = gap_blockers.get(
            str(gap), ("PR_DATA_INCOMPLETE", f"Could not read in full: {gap}. Retry.")
        )
        blockers.append({"code": code, "detail": detail})
    return blockers


def run_ready_check(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    pr_num: int,
    *,
    skip_wait_if: Callable[[dict[str, Any]], bool] | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, str]]]:
    """Re-read live state for one pull request and list what blocks marking it ready.

    This is the one Ready check. `promote-ready` and every way of recording a TAKEOVER
    use it. It is also the only place that waits for the code host to work out whether
    the pull request can merge; listing pull requests never waits.
    """
    rows = cli_attr("_compute_pr_rows", _compute_pr_rows)(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        use_cache=False,
        complete_threads_for=pr_num,
    )
    row = next((r for r in rows if int(r.get("number") or 0) == pr_num), None)
    blockers = promote_ready_blockers(row)
    # Waiting is worth it only when mergeability is the one thing in the way, and never
    # when the caller already has what it came for.
    if (
        row is not None
        and [b["code"] for b in blockers] == ["MERGEABILITY_UNKNOWN"]
        and not (skip_wait_if is not None and skip_wait_if(row))
    ):
        _wait_for_mergeability(row, remote, gh_cli)
        blockers = promote_ready_blockers(row)
    return row, blockers


# Seconds to wait before each further read of one pull request: about 10 in total.
_MERGEABILITY_RETRY_DELAYS: tuple[float, ...] = (1.0, 2.0, 3.0, 4.0)


def _wait_for_mergeability(row: dict[str, Any], remote: RemoteRepoInfo, gh_cli: str) -> None:
    """Read one pull request over REST a few more times until its mergeability is known.

    The code host works this out only after it is first asked, so the first answer after
    the base branch moves is often "unknown". Updates `row["mergeable"]` when an answer
    for the same head commit arrives; leaves it unknown otherwise.
    """
    pr_num = int(row.get("number") or 0)
    head_oid = str(row.get("head_oid") or "")
    if pr_num <= 0:
        return
    endpoint = f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}"
    for delay in _MERGEABILITY_RETRY_DELAYS:
        time.sleep(delay)
        try:
            detail = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli, endpoint, host=remote.host, retries=1
            )
        except Exception:
            continue
        if not isinstance(detail, dict):
            continue
        live_head = str((detail.get("head") or {}).get("sha") or "")
        if live_head and head_oid and live_head != head_oid:
            return  # the pull request moved on; the answer is about another commit
        answer = detail.get("mergeable")
        if answer is True:
            row["mergeable"] = "MERGEABLE"
            return
        if answer is False:
            row["mergeable"] = "CONFLICTING"
            return


_MIN_COMMIT_PREFIX = 7


def _same_commit(a: str, b: str) -> bool:
    """True when two commit ids name the same commit. Fewer than 7 characters never match."""
    a, b = a.strip().lower(), b.strip().lower()
    if len(a) < _MIN_COMMIT_PREFIX or len(b) < _MIN_COMMIT_PREFIX:
        return False
    return a.startswith(b) or b.startswith(a)


def _is_default_transitions_file(repo_root: Path, explicit: str | None) -> bool:
    """True when a command writes the project's real transition log.

    Naming that same file with --transitions-file must not switch the TAKEOVER check off.
    """
    if explicit is None:
        return True
    try:
        return (
            Path(explicit).expanduser().resolve()
            == _transitions_file_path(repo_root, None).resolve()
        )
    except OSError:
        return True


def find_recorded_takeover(repo_root: Path, pr_num: int, head_oid: str) -> dict[str, Any] | None:
    """The newest checked TAKEOVER already recorded for this pull request on this commit.

    A forced record does not count: it says the check was skipped, not that it passed.
    """
    path = _transitions_file_path(repo_root, None)
    if not head_oid or not path.is_file():
        return None
    found: dict[str, Any] | None = None
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    for ln in lines:
        if '"TAKEOVER"' not in ln:
            continue
        try:
            rec = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if (
            isinstance(rec, dict)
            and str(rec.get("event") or "").upper() == "TAKEOVER"
            and rec.get("pr") == pr_num
            and not rec.get("forced")
            and _same_commit(str(rec.get("head_oid") or ""), head_oid)
        ):
            found = rec
    return found


def takeover_preflight(
    args: argparse.Namespace,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
) -> tuple[dict[str, Any] | None, str]:
    """Run the Ready check before a TAKEOVER is recorded by `transition` or `board`.

    Returns (already recorded TAKEOVER or None, head commit to record). Exits with the
    named blockers when the pull request is not ready. The live head commit is always read
    first; a TAKEOVER counts as already recorded only when it was recorded for that commit.
    Nothing is taken from an earlier snapshot.
    """
    head_arg = str(getattr(args, "head", "") or "").strip()
    pr_arg = getattr(args, "pr", None)
    if pr_arg is None:
        if str(cfg.get("delivery_mode") or "github_pr") != "local_branch":
            raise SystemExit(
                "A TAKEOVER needs --pr <N> so that the Ready check can run. Prefer "
                "`coord_cli.py promote-ready --pr <N>`, which checks and records it."
            )
        if not head_arg:
            raise SystemExit(
                "A TAKEOVER without a pull request needs --head <commit> so that its gate "
                "receipt can be checked, or --force with --reason for manual recovery."
            )
        receipt_head = next(
            (
                oid
                for oid in cli_attr("_read_gate_receipt_map")(repo_root)
                if _same_commit(oid, head_arg)
            ),
            None,
        )
        if receipt_head is None:
            raise SystemExit(
                f"Refusing TAKEOVER: LOCAL_GATE_NOT_VERIFIED_ON_HEAD: no passing verify-gate "
                f"receipt for {head_arg[:7]}."
            )
        return None, receipt_head

    pr_num = int(pr_arg)
    repo_dir = _resolve_repo_dir(args, repo_root)

    def _already_recorded(live_row: dict[str, Any]) -> bool:
        live = str(live_row.get("head_oid") or "")
        return find_recorded_takeover(repo_root, pr_num, live) is not None

    row, blockers = run_ready_check(
        repo_root, cfg, remote, gh_cli, repo_dir, pr_num, skip_wait_if=_already_recorded
    )
    live_head = str((row or {}).get("head_oid") or "")
    existing = find_recorded_takeover(repo_root, pr_num, live_head)
    if existing is not None:
        return existing, live_head
    if blockers:
        raise SystemExit(
            f"Refusing TAKEOVER for PR #{pr_num}: "
            + "; ".join(f"{b['code']}: {b['detail']}" for b in blockers)
            + f" Use `coord_cli.py promote-ready --pr {pr_num}` to check and promote the "
            "pull request, or pass --force with --reason for manual recovery."
        )
    if head_arg and not live_head.lower().startswith(head_arg.lower()):
        raise SystemExit(
            f"Refusing TAKEOVER for PR #{pr_num}: --head {head_arg[:12]} is not its head "
            f"commit ({live_head[:12]})."
        )
    return None, live_head


def forced_takeover_reason(args: argparse.Namespace) -> str:
    """The reason given for a forced TAKEOVER. A forced TAKEOVER without one is refused."""
    reason = str(getattr(args, "reason", "") or "").strip()
    if not reason:
        raise SystemExit(
            "A forced TAKEOVER skips the Ready check, so it must say why: add "
            '--reason "<why the check is skipped>". The record is marked as forced.'
        )
    pr_part = f" for PR #{int(args.pr)}" if getattr(args, "pr", None) is not None else ""
    print(
        f"warning: TAKEOVER{pr_part} recorded as forced; the Ready check was skipped. "
        f"Reason: {reason}",
        file=sys.stderr,
    )
    return reason


def cmd_promote_ready(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    pr_num = int(args.pr)
    dry_run = bool(cfg.get("dry_run", False))
    if not getattr(args, "no_fetch", False):
        cli_attr("_git_fetch_origin", _git_fetch_origin)(repo_dir)

    row, blockers = run_ready_check(repo_root, cfg, remote, gh_cli, repo_dir, pr_num)
    payload: dict[str, Any] = {
        "pr": pr_num,
        "head_oid": str((row or {}).get("head_oid") or ""),
        "promoted": False,
        "dry_run": dry_run,
        "blockers": blockers,
        "ran_pr_ready": False,
        "transition": None,
        "reviewers_requested": [],
    }

    if blockers:
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"PR #{pr_num} is NOT ready to promote ({len(blockers)} blocker(s)):")
            for b in blockers:
                print(f"  - {b['code']}: {b['detail']}")
        return 1

    assert row is not None
    was_draft = bool(row.get("is_draft"))
    explicit_issue = int(args.issue) if args.issue is not None else 0
    linked = [*(row.get("closing_issues") or []), *(row.get("related_issues") or [])]
    linked_issue_num: int | None = (
        explicit_issue if explicit_issue > 0 else (int(linked[0]) if linked else None)
    )
    issue_num = linked_issue_num if linked_issue_num is not None else pr_num

    if dry_run:
        payload["would_promote"] = True
        payload["note"] = (
            "dry_run is on: nothing was changed on GitHub and no TAKEOVER was recorded."
        )
    else:
        if was_draft:
            cli_attr("run_gh_cli", run_gh_cli)(
                gh_cli, ["pr", "ready", str(pr_num), "-R", remote.gh_repo_arg]
            )
            payload["ran_pr_ready"] = True
        payload["transition"] = _append_transition_entry(
            _transitions_file_path(repo_root, None),
            issue=issue_num,
            event="TAKEOVER",
            pr=pr_num,
            head_oid=str(row.get("head_oid") or ""),
            agent=str(args.agent or "coordinator"),
            reason="promote-ready: local gate, adversarial LGTM, CI, and review threads all clear",
        )
        payload["promoted"] = True
        cli_attr("record_ci_checks_snapshot", record_ci_checks_snapshot)(
            repo_root,
            pr_num=pr_num,
            issue_num=issue_num,
            head_oid=str(row.get("head_oid") or ""),
            trigger_event="TAKEOVER",
            row=row,
        )
        if args.request_reviewers:
            wanted = [
                str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
            ]
            owner = str(cfg.get("owner_login") or "").strip()
            if owner and owner not in wanted:
                wanted.append(owner)
            author = str(row.get("author") or "").strip()
            wanted = [w for w in wanted if w and w != author]
            if wanted:
                try:
                    cli_attr("run_gh_cli", run_gh_cli)(
                        gh_cli,
                        [
                            "pr",
                            "edit",
                            str(pr_num),
                            "-R",
                            remote.gh_repo_arg,
                            "--add-reviewer",
                            ",".join(wanted),
                        ],
                    )
                    payload["reviewers_requested"] = wanted
                except RuntimeError as exc:
                    payload["reviewer_request_error"] = str(exc)
        try:
            guide_result = cli_attr("publish_reading_guide")(
                repo_root,
                cfg,
                remote,
                gh_cli,
                repo_dir,
                pr_num,
                post=True,
                issue_override=linked_issue_num,
                record_risk=True,
                post_non_fatal=True,
            )
            payload["reading_guide"] = {
                "posted": guide_result.get("posted"),
                "comment_action": guide_result.get("comment_action"),
                "comment_id": guide_result.get("comment_id"),
                "risk_band": guide_result.get("risk_band"),
            }
            if isinstance(guide_result.get("guided_review"), dict):
                payload["guided_review"] = guide_result["guided_review"]
                if guide_result["guided_review"].get("error"):
                    print(
                        f"warning: guided-review comment upsert failed for PR #{pr_num}: "
                        f"{guide_result['guided_review']['error']}",
                        file=sys.stderr,
                    )
            if guide_result.get("comment_error"):
                payload["reading_guide_error"] = str(guide_result["comment_error"])
                print(
                    f"warning: reading-guide comment upsert failed for PR #{pr_num}: "
                    f"{guide_result['comment_error']}",
                    file=sys.stderr,
                )
        except Exception as exc:  # noqa: BLE001 - comment upsert must not block Ready promotion
            payload["reading_guide_error"] = str(exc)
            print(
                f"warning: reading-guide comment upsert failed for PR #{pr_num}: {exc}",
                file=sys.stderr,
            )
            _record_unknown_risk_fallback(
                repo_root,
                cfg,
                remote,
                pr_num=pr_num,
                issue_num=linked_issue_num,
                head_oid=str(row.get("head_oid") or ""),
            )

    if args.json:
        print(json.dumps(payload, indent=2))
    elif dry_run:
        print(f"PR #{pr_num} passes every prerequisite (dry_run: not promoted).")
    else:
        verb = "Promoted" if payload["ran_pr_ready"] else "Recorded TAKEOVER for already-ready"
        print(f"{verb} PR #{pr_num} @ {payload['head_oid'][:7]} (issue #{issue_num}).")
    return 0


# ---------------------------------------------------------------------------
# watch: sleep at zero model tokens until GitHub state changes
# ---------------------------------------------------------------------------

ACTIONABLE_NEXT_ACTIONS: frozenset[str] = frozenset(
    {
        "UNRESOLVED_BOT_THREADS",
        "UNRESOLVED_HUMAN_THREADS",
        "UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR",
        "BOUNCE_FIX_NEEDS_ADV_REREVIEW",
        "CHANGES_REQUESTED_NEEDS_FIX",
        "FAILING_CI",
        "CONFLICTING_NEEDS_MAIN_MERGE",
        "READY_TO_MERGE",
        "BOT_PR_NEEDS_ASSESSMENT",
        "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE",
    }
)
WATCH_STATE_VERSION = 1

# Module-level hooks so tests can drive the loop without real time or network.
_watch_sleep = time.sleep
_watch_clock = time.time


def _watch_rest_get(
    gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
) -> tuple[int, str, Any]:
    """GET one REST endpoint, sending If-None-Match when an ETag is known.

    Returns (status, etag, data). A 304 means nothing changed since `etag`; GitHub does not
    count those responses against the REST rate limit.
    """
    api_args = ["api", "-i"]
    if host and host.lower() != "github.com":
        api_args += ["--hostname", host]
    if etag:
        api_args += ["-H", f"If-None-Match: {etag}"]
    api_args.append(endpoint)
    proc = subprocess.run(
        [gh_cli, *api_args],
        capture_output=True,
        text=True,
        env=_gh_env(),
        cwd=tempfile.gettempdir(),
    )
    raw = proc.stdout or ""
    head, _, body = raw.replace("\r\n", "\n").partition("\n\n")
    m_status = re.match(r"HTTP/\S+\s+(\d{3})", head)
    status = int(m_status.group(1)) if m_status else (200 if proc.returncode == 0 else 0)
    m_etag = re.search(r"^etag:\s*(\S+)\s*$", head, re.IGNORECASE | re.MULTILINE)
    if status == 304 or (proc.returncode != 0 and "304" in (proc.stderr or "")):
        return 304, etag, None
    if proc.returncode != 0 or status == 0 or status >= 400:
        raise RuntimeError(f"{gh_cli} api {endpoint} failed: {(proc.stderr or head).strip()[:200]}")
    if not m_status:
        body = raw
    return status, (m_etag.group(1) if m_etag else ""), json.loads(body) if body.strip() else None


def _watch_state_path(repo_root: Path, override: str | None) -> Path:
    if override:
        return Path(override).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "watch_state.json"


def _watch_load_state(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = None
    if not isinstance(raw, dict) or raw.get("version") != WATCH_STATE_VERSION:
        return {"version": WATCH_STATE_VERSION, "initialized": False, "prs": {}, "http": {}}
    raw.setdefault("prs", {})
    raw.setdefault("http", {})
    raw.setdefault("initialized", True)
    return raw


def _watch_save_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _watch_summarize(kind: str, data: Any) -> Any:
    """Reduce a REST payload to the few fields a change check needs."""
    if kind == "pulls":
        return [
            {
                "number": int(p.get("number") or 0),
                "head_oid": str((p.get("head") or {}).get("sha") or ""),
                "is_draft": bool(p.get("draft")),
                "title": str(p.get("title") or ""),
                "labels": sorted(
                    {
                        str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                        for lbl in (p.get("labels") or [])
                        if (lbl.get("name") if isinstance(lbl, dict) else lbl)
                        and str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                    }
                ),
            }
            for p in (data if isinstance(data, list) else [])
            if isinstance(p, dict) and int(p.get("number") or 0) > 0
        ]
    if kind == "check_runs":
        raw_runs = (data or {}).get("check_runs") if isinstance(data, dict) else None
        runs = deduplicate_check_contexts([r for r in (raw_runs or []) if isinstance(r, dict)])
        pending = sum(1 for r in runs if str(r.get("status") or "").lower() != "completed")
        failed = sum(
            1
            for r in runs
            if str(r.get("status") or "").lower() == "completed"
            and str(r.get("conclusion") or "").lower() not in {"success", "neutral", "skipped"}
        )
        done = [str(r.get("completed_at") or "") for r in runs if r.get("completed_at")]
        return {
            "total": len(runs),
            "pending": pending,
            "failed": failed,
            "passed": len(runs) - pending - failed,
            "latest_completed_at": max(done) if done else "",
        }
    if kind == "status":
        raw_statuses = (data or {}).get("statuses") if isinstance(data, dict) else None
        status_items = [
            {"__typename": "StatusContext", **st}
            for st in (raw_statuses or [])
            if isinstance(st, dict)
        ]
        deduped = deduplicate_check_contexts(status_items)
        count = len(deduped)
        if not count:
            return {"state": "", "count": 0}
        if len(deduped) < len(status_items):
            states = [str(st.get("state") or "").lower() for st in deduped]
            if any(s in {"failure", "error"} for s in states):
                combined_state = "failure"
            elif any(s == "pending" for s in states):
                combined_state = "pending"
            else:
                combined_state = "success"
        else:
            combined_state = str((data or {}).get("state") or "")
        return {"state": combined_state, "count": count}
    items = [x for x in (data if isinstance(data, list) else []) if isinstance(x, dict)]
    if kind == "reviews":
        last = items[-1] if items else {}
        return {
            "count": len(items),
            "latest_id": int(last.get("id") or 0),
            "latest_state": str(last.get("state") or ""),
        }
    # Comment lists are requested newest first.
    return {"count": len(items), "latest_id": int(items[0].get("id") or 0) if items else 0}


def _watch_fetch(
    state: dict[str, Any],
    gh_cli: str,
    host: str,
    endpoint: str,
    kind: str,
    *,
    actions_runs_endpoint: str = "",
) -> Any:
    """Fetch one endpoint with its stored ETag and return the stored or fresh summary."""
    slot = state["http"].get(endpoint) if isinstance(state["http"].get(endpoint), dict) else {}
    status, etag, data = cli_attr("_watch_rest_get", _watch_rest_get)(
        gh_cli, endpoint, host=host, etag=str(slot.get("etag") or "")
    )
    if status == 304 and "summary" in slot:
        return slot["summary"]
    if status == 304:
        _, etag, data = cli_attr("_watch_rest_get", _watch_rest_get)(
            gh_cli, endpoint, host=host, etag=""
        )
    if kind == "check_runs" and actions_runs_endpoint and isinstance(data, dict):
        raw_runs = [r for r in (data.get("check_runs") or []) if isinstance(r, dict)]
        if _needs_suite_workflow_lookup(raw_runs):
            suite_workflows: dict[int, str] = {}
            try:
                _, _, runs_data = cli_attr("_watch_rest_get", _watch_rest_get)(
                    gh_cli, actions_runs_endpoint, host=host
                )
                suite_workflows = _suite_workflows_from_actions_runs(runs_data)
            except (RuntimeError, OSError, ValueError):
                suite_workflows = {}
            data = {
                **data,
                "check_runs": _apply_rest_suite_workflows(raw_runs, suite_workflows),
            }
    summary = _watch_summarize(kind, data)
    state["http"][endpoint] = {"etag": etag, "summary": summary}
    return summary


def _watch_fingerprint(
    state: dict[str, Any],
    pull: dict[str, Any],
    *,
    remote: RemoteRepoInfo,
    gh_cli: str,
    settle_target: int,
    ready_at_map: dict[int, datetime],
    ready_event_cache: dict[str, Any],
) -> dict[str, Any]:
    base = f"repos/{remote.owner}/{remote.name}"
    num = int(pull["number"])
    sha = str(pull["head_oid"])
    checks = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/commits/{sha}/check-runs?per_page=100",
        "check_runs",
        actions_runs_endpoint=f"{base}/actions/runs?head_sha={sha}&per_page=100",
    )
    status = _watch_fetch(state, gh_cli, remote.host, f"{base}/commits/{sha}/status", "status")
    reviews = _watch_fetch(
        state, gh_cli, remote.host, f"{base}/pulls/{num}/reviews?per_page=100", "reviews"
    )
    inline = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/pulls/{num}/comments?per_page=100&sort=created&direction=desc",
        "comments",
    )
    issue_comments = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/issues/{num}/comments?per_page=100&sort=created&direction=desc",
        "comments",
    )

    # When the post-Ready settle window ends: settle_seconds after the later of CI finishing
    # and the PR being marked ready.
    settle_expires_at = ""
    status_bad = str(status.get("state") or "") in {"failure", "error", "pending"}
    ci_green = (
        (checks["total"] > 0 or status.get("count", 0) > 0)
        and checks["pending"] == 0
        and checks["failed"] == 0
        and not status_bad
    )
    if not pull["is_draft"] and ci_green and settle_target > 0:
        anchors: list[datetime] = []
        done_dt = parse_iso_timestamp(checks.get("latest_completed_at"))
        if done_dt is not None:
            anchors.append(done_dt)
        ready_dt = ready_at_map.get(num)
        if ready_dt is None:
            cached = ready_event_cache.get(str(num))
            if isinstance(cached, dict) and str(cached.get("head_oid") or "") == sha:
                ready_dt = parse_iso_timestamp(cached.get("at"))
        if ready_dt is not None:
            anchors.append(ready_dt)
        if anchors:
            settle_expires_at = datetime.fromtimestamp(
                max(anchors).timestamp() + settle_target, tz=UTC
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "head_oid": sha,
        "is_draft": bool(pull["is_draft"]),
        "title": pull.get("title") or "",
        "labels": list(pull.get("labels") or []),
        "checks": checks,
        "status": status,
        "reviews": reviews,
        "inline_comments": inline,
        "issue_comments": issue_comments,
        "settle_expires_at": settle_expires_at,
    }


def _watch_diff(
    num: int, prev: dict[str, Any] | None, cur: dict[str, Any], *, now_ts: float
) -> list[dict[str, Any]]:
    """Changes on one PR that are worth waking the Coordinator for."""
    changes: list[dict[str, Any]] = []

    def add(kind: str, detail: str) -> None:
        changes.append({"pr": num, "kind": kind, "detail": detail})

    if prev is None:
        add("pr_opened", f"PR #{num} opened ({'Draft' if cur['is_draft'] else 'Ready'}).")
        return changes
    if prev.get("head_oid") != cur["head_oid"]:
        add("head_changed", f"New head commit {cur['head_oid'][:7]}.")
    if bool(prev.get("is_draft")) != cur["is_draft"]:
        add(
            "draft_to_ready" if not cur["is_draft"] else "ready_to_draft",
            "Marked ready for review." if not cur["is_draft"] else "Converted back to Draft.",
        )
    if "labels" in prev and prev.get("labels") != cur.get("labels"):
        cur_labels = cur.get("labels") or []
        add(
            "labels_changed",
            f"PR labels updated ({', '.join(cur_labels) if cur_labels else 'none'}).",
        )
    p_checks = prev.get("checks") or {}
    c_checks = cur["checks"]
    if p_checks != c_checks:
        if c_checks["failed"] > int(p_checks.get("failed") or 0):
            add("checks_failed", f"{c_checks['failed']} CI check(s) failing.")
        elif (
            c_checks["total"] > 0
            and c_checks["pending"] == 0
            and (
                int(p_checks.get("pending") or 0) > 0
                or int(p_checks.get("failed") or 0) > 0
                or p_checks.get("total") != c_checks["total"]
            )
        ):
            add("checks_finished", f"All {c_checks['total']} CI check(s) finished.")
    p_state = str((prev.get("status") or {}).get("state") or "")
    c_state = str(cur["status"].get("state") or "")
    if p_state != c_state and c_state in {"success", "failure", "error"}:
        add("status_changed", f"Commit status is now {c_state}.")
    if (prev.get("reviews") or {}) != cur["reviews"]:
        add("review", f"New or updated review ({cur['reviews'].get('latest_state') or 'review'}).")
    if (prev.get("inline_comments") or {}) != cur["inline_comments"]:
        add("inline_comment", "New inline review comment.")
    if (prev.get("issue_comments") or {}) != cur["issue_comments"]:
        add("issue_comment", "New PR conversation comment.")

    expires = str(cur.get("settle_expires_at") or "")
    if expires:
        expires_dt = parse_iso_timestamp(expires)
        fire_key = f"{cur['head_oid']}:{expires}"
        if (
            expires_dt is not None
            and now_ts >= expires_dt.timestamp()
            and prev.get("settle_fired") != fire_key
        ):
            add("settle_expired", "Post-Ready settle window finished.")
    return changes


def _watch_compact_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "number": row.get("number"),
        "title": row.get("title"),
        "head_oid": row.get("head_oid"),
        "is_draft": row.get("is_draft"),
        "next_action": row.get("next_action"),
        "ci_settled_5m": row.get("ci_settled_5m"),
        "settle_seconds_remaining": row.get("settle_seconds_remaining"),
        "failing_checks": row.get("failing_checks") or [],
        "pending_checks": row.get("pending_checks") or [],
        "unresolved_human_threads": len(row.get("unresolved_human_threads") or []),
        "unresolved_untrusted_threads": len(row.get("unresolved_untrusted_threads") or []),
        "unresolved_bot_threads": len(row.get("unresolved_bot_threads") or []),
        "verified_local_gate_on_head": row.get("verified_local_gate_on_head"),
        "effective_adv_lgtm": row.get("effective_adv_lgtm"),
        "needs_adv_rereview": row.get("needs_adv_rereview"),
        "closing_issues": row.get("closing_issues") or [],
        "human_review_hold": bool(row.get("human_review_hold", False)),
        "human_review_hold_reason": row.get("human_review_hold_reason"),
    }


def _watch_poll_once(
    state: dict[str, Any],
    *,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    only_prs: set[int],
) -> tuple[str, list[dict[str, Any]]]:
    """Poll GitHub once over REST. Returns (reason, changes) and updates `state` in place."""
    now_ts = float(cli_attr("_watch_clock", _watch_clock)())
    base = f"repos/{remote.owner}/{remote.name}"
    pulls = _watch_fetch(
        state, gh_cli, remote.host, f"{base}/pulls?state=open&per_page=100", "pulls"
    )
    if only_prs:
        pulls = [p for p in pulls if int(p["number"]) in only_prs]
    settle_target = _resolve_settle_seconds(cfg)
    ready_at_map = _read_takeover_times(repo_root)
    ready_event_cache = read_gh_meta_cache(repo_root).get("ready_for_review_events") or {}

    first_run = not state.get("initialized")
    prev_prs: dict[str, Any] = state.get("prs") or {}
    next_prs: dict[str, Any] = {}
    changes: list[dict[str, Any]] = []
    for pull in pulls:
        num = int(pull["number"])
        cur = _watch_fingerprint(
            state,
            pull,
            remote=remote,
            gh_cli=gh_cli,
            settle_target=settle_target,
            ready_at_map=ready_at_map,
            ready_event_cache=ready_event_cache,
        )
        prev = prev_prs.get(str(num))
        if isinstance(prev, dict):
            cur["settle_fired"] = prev.get("settle_fired") or ""
            cur["next_action"] = prev.get("next_action") or ""
        pr_changes = [] if first_run else _watch_diff(num, prev, cur, now_ts=now_ts)
        expires_dt = parse_iso_timestamp(cur.get("settle_expires_at"))
        if expires_dt is not None and now_ts >= expires_dt.timestamp():
            # Remember that this window has ended so it wakes the Coordinator only once.
            cur["settle_fired"] = f"{cur['head_oid']}:{cur['settle_expires_at']}"
        changes.extend(pr_changes)
        next_prs[str(num)] = cur
    if not first_run:
        for key in prev_prs:
            if key not in next_prs and (not only_prs or int(key) in only_prs):
                changes.append(
                    {
                        "pr": int(key),
                        "kind": "pr_closed",
                        "detail": f"PR #{key} is no longer open (merged or closed).",
                    }
                )
    # Drop stored ETags for commits and PRs that are gone.
    live_markers = {f"/pulls/{k}/" for k in next_prs} | {f"/issues/{k}/" for k in next_prs}
    live_markers |= {f"/commits/{fp['head_oid']}/" for fp in next_prs.values()}
    state["http"] = {
        ep: slot
        for ep, slot in state["http"].items()
        if "/pulls?state=open" in ep or any(marker in ep for marker in live_markers)
    }
    state["prs"] = next_prs
    state["initialized"] = True
    state["updated_at"] = datetime.fromtimestamp(now_ts, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")

    if changes:
        return "changed", changes
    if not next_prs:
        return "no_open_prs", []
    return "no_change", []


def cmd_watch(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    state_path = _watch_state_path(repo_root, getattr(args, "state_file", None))
    only_prs = {int(p) for p in (args.pr or []) if int(p) > 0}
    interval = max(1.0, float(args.interval))
    max_wait = max(0.0, float(args.max_wait))
    started = float(cli_attr("_watch_clock", _watch_clock)())
    polls = 0
    last_error = ""

    def emit(payload: dict[str, Any]) -> int:
        payload.setdefault("polls", polls)
        payload.setdefault(
            "waited_seconds", int(float(cli_attr("_watch_clock", _watch_clock)()) - started)
        )
        payload.setdefault("state_file", str(state_path))
        if last_error and "last_error" not in payload:
            payload["last_error"] = last_error
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"watch: {payload['reason']} after {payload['waited_seconds']}s")
            for ch in payload.get("changes") or []:
                print(f"  - PR #{ch['pr']} {ch['kind']}: {ch['detail']}")
            for ap in payload.get("actionable_prs") or []:
                print(f"  * PR #{ap['number']} needs action: {ap['next_action']}")
        return 0

    while True:
        state = _watch_load_state(state_path)
        reason = "no_change"
        changes: list[dict[str, Any]] = []
        try:
            reason, changes = _watch_poll_once(
                state, repo_root=repo_root, cfg=cfg, remote=remote, gh_cli=gh_cli, only_prs=only_prs
            )
            polls += 1
            last_error = ""
        except (RuntimeError, OSError, ValueError) as exc:
            # A network blip must not end the watch; the next poll tries again.
            last_error = str(exc)[:300]
        else:
            if reason == "changed":
                # One full enrichment per wake-up, never while idle.
                rows: list[dict[str, Any]] = []
                enrich_error = ""
                try:
                    cli_attr("_git_fetch_origin", _git_fetch_origin)(repo_dir)
                    rows = cli_attr("_compute_pr_rows", _compute_pr_rows)(
                        repo_root, cfg, remote, gh_cli, repo_dir, use_cache=False
                    )
                except (RuntimeError, OSError, ValueError) as exc:
                    enrich_error = str(exc)[:300]
                if only_prs:
                    rows = [r for r in rows if int(r.get("number") or 0) in only_prs]
                actionable = []
                for row in rows:
                    action = str(row.get("next_action") or "")
                    key = str(row.get("number"))
                    if key in state["prs"]:
                        state["prs"][key]["next_action"] = action
                    if action.split(" ")[0] in ACTIONABLE_NEXT_ACTIONS:
                        actionable.append(
                            {
                                "number": row.get("number"),
                                "next_action": action,
                                "head_oid": row.get("head_oid"),
                            }
                        )
                _watch_save_state(state_path, state)
                payload: dict[str, Any] = {
                    "reason": "changed",
                    "changes": changes,
                    "actionable_prs": actionable,
                    "prs": [_watch_compact_row(r) for r in rows],
                }
                if enrich_error:
                    payload["enrich_error"] = enrich_error
                return emit(payload)
            _watch_save_state(state_path, state)
            if reason == "no_open_prs":
                return emit(
                    {"reason": "no_open_prs", "changes": [], "actionable_prs": [], "prs": []}
                )

        if args.once:
            once_reason = "error" if last_error else "no_change"
            return emit({"reason": once_reason, "changes": [], "actionable_prs": [], "prs": []})
        remaining = max_wait - (float(cli_attr("_watch_clock", _watch_clock)()) - started)
        if remaining <= 0:
            return emit({"reason": "timeout", "changes": [], "actionable_prs": [], "prs": []})
        cli_attr("_watch_sleep", _watch_sleep)(min(interval, remaining))


def _read_prior_transitions_for_order_check(
    repo_root: Path,
    transitions_path: Path,
    explicit_transitions_file: str | None,
    new_record: dict[str, Any],
) -> list[dict[str, Any]]:
    """Read deduplicated prior transition records preceding new_record."""
    is_default = _is_default_transitions_file(repo_root, explicit_transitions_file)
    paths: list[tuple[str, Path]] = []
    if is_default:
        paths.append(("archive", transitions_path.parent / "archive.jsonl"))
    paths.append(("live", transitions_path))

    new_seq = int(new_record.get("seq") or 0)
    seen_keys: set[str] = set()
    rows: list[dict[str, Any]] = []
    file_idx = 0
    for kind, fpath in paths:
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict):
                continue
            if kind == "archive":
                arc_kind = str(obj.get("archive_kind") or obj.get("record_type") or "")
                if arc_kind not in ("transition", ""):
                    continue
            raw_ev = str(obj.get("event") or "").strip()
            if not raw_ev:
                continue
            issue = cli_attr("_int_or_zero")(obj.get("issue"))
            if issue <= 0:
                continue
            seq = cli_attr("_int_or_zero")(obj.get("seq"))
            if kind == "live" and new_seq > 0 and seq == new_seq:
                continue
            ev_upper = raw_ev.upper()
            pr_num = cli_attr("_int_or_zero")(obj.get("pr"))
            ts_str = str(obj.get("ts") or "")
            dedupe_key = (
                f"{issue}:{seq}:{ev_upper}:{ts_str}:{pr_num}" if seq > 0 else f"{kind}:{file_idx}"
            )
            file_idx += 1
            if dedupe_key in seen_keys:
                continue
            seen_keys.add(dedupe_key)
            parsed_ts = parse_iso_timestamp(ts_str) if ts_str else None
            rows.append(
                {
                    "issue": issue,
                    "pr": pr_num if pr_num > 0 else None,
                    "seq": seq,
                    "ts": ts_str,
                    "event": ev_upper,
                    "forced": obj.get("forced") is True,
                    "_ts_num": parsed_ts.timestamp() if parsed_ts is not None else 0.0,
                    "_idx": file_idx,
                }
            )
    rows.sort(key=lambda r: (r["_ts_num"], r["seq"], r["_idx"]))
    return rows


def _collect_unit_prior_cycle(
    prior_rows: list[dict[str, Any]],
    *,
    issue: int,
    pr: int | None,
) -> list[dict[str, Any]]:
    """Collect the unit's current REOPENED-delimited cycle prior events (including bundles)."""
    by_issue: dict[int, list[dict[str, Any]]] = {}
    for r in prior_rows:
        by_issue.setdefault(int(r["issue"]), []).append(r)

    collected: list[dict[str, Any]] = []
    seen_ids: set[int] = set()

    def _add(row: dict[str, Any]) -> None:
        rid = id(row)
        if rid not in seen_ids:
            seen_ids.add(rid)
            collected.append(row)

    def _split_cycles(iss_rows: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
        cycles: list[list[dict[str, Any]]] = []
        cur: list[dict[str, Any]] = []
        for r in iss_rows:
            cur.append(r)
            if r["event"] == "REOPENED":
                cycles.append(cur)
                cur = []
        if cur or not cycles:
            cycles.append(cur)
        return cycles

    if pr is not None and pr > 0:
        pr_rows = [r for r in prior_rows if r["pr"] == pr]
        for r in pr_rows:
            _add(r)
        linked_issues = {issue} | {int(r["issue"]) for r in pr_rows}
        for iss in linked_issues:
            cycles = _split_cycles(by_issue.get(iss, []))
            for idx, cyc in enumerate(cycles):
                cyc_prs = {r["pr"] for r in cyc if r["pr"]}
                is_last = idx == len(cycles) - 1
                if pr in cyc_prs or (is_last and not any(p != pr for p in cyc_prs)):
                    for r in cyc:
                        if r["pr"] is None:
                            _add(r)
    else:
        cycles = _split_cycles(by_issue.get(issue, []))
        latest_cyc = cycles[-1] if cycles else []
        for r in latest_cyc:
            _add(r)
        cyc_prs = {r["pr"] for r in latest_cyc if r["pr"]}
        if len(cyc_prs) == 1:
            only_pr = next(iter(cyc_prs))
            for r in prior_rows:
                if r["pr"] == only_pr:
                    _add(r)

    collected.sort(key=lambda r: (r["_ts_num"], r["seq"], r["_idx"]))
    # Keep only events after the last REOPENED in the combined unit stream.
    last_reopened = -1
    for idx, r in enumerate(collected):
        if r["event"] == "REOPENED":
            last_reopened = idx
    return collected[last_reopened + 1 :] if last_reopened >= 0 else collected


def _check_transition_order_warnings(
    repo_root: Path,
    transitions_path: Path,
    explicit_transitions_file: str | None,
    record: dict[str, Any],
) -> list[dict[str, Any]]:
    """Return gate-order warnings when record breaks any of the 4 rules against prior events."""
    norm_event = str(record.get("event") or "").strip().upper()
    if not norm_event or norm_event.startswith("BOT_PR_"):
        return []
    issue = cli_attr("_int_or_zero")(record.get("issue"))
    pr_val = cli_attr("_int_or_zero")(record.get("pr"))
    pr = pr_val if pr_val > 0 else None
    prior_rows = _read_prior_transitions_for_order_check(
        repo_root, transitions_path, explicit_transitions_file, record
    )
    prior_cycle = _collect_unit_prior_cycle(prior_rows, issue=issue, pr=pr)
    prior_evs = [r["event"] for r in prior_cycle]
    if any(ev.startswith("BOT_PR_") for ev in prior_evs):
        return []

    warnings: list[dict[str, Any]] = []
    plan_events = {"PLAN_APPROVED", "FAST_TRACK_APPROVED"}
    pr_ready_events = {"DRAFT_PR_OPEN", "LOCAL_PRE_PR_READY"}

    # Rule 1: PLAN_APPROVED or FAST_TRACK_APPROVED comes first.
    if norm_event in plan_events:
        if not any(ev in plan_events for ev in prior_evs):
            non_plan = [ev for ev in prior_evs if ev not in plan_events and ev != "REOPENED"]
            if non_plan:
                warnings.append(
                    {
                        "rule": 1,
                        "code": "PLAN_FIRST",
                        "message": f"{norm_event} recorded after {', '.join(non_plan)}.",
                    }
                )
    elif norm_event != "REOPENED":
        if not any(ev in plan_events for ev in prior_evs):
            warnings.append(
                {
                    "rule": 1,
                    "code": "PLAN_FIRST",
                    "message": (
                        f"{norm_event} recorded without prior PLAN_APPROVED or FAST_TRACK_APPROVED."
                    ),
                }
            )

    # Rule 2: TESTS_APPROVED ahead of DRAFT_PR_OPEN and LOCAL_PRE_PR_READY (unless fast-tracked).
    is_fast_track = norm_event == "FAST_TRACK_APPROVED" or "FAST_TRACK_APPROVED" in prior_evs
    if not is_fast_track:
        if norm_event in pr_ready_events:
            if "TESTS_APPROVED" not in prior_evs:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": f"{norm_event} recorded without prior TESTS_APPROVED.",
                    }
                )
        elif norm_event == "TESTS_APPROVED":
            prior_pr_ready = [ev for ev in prior_evs if ev in pr_ready_events]
            if prior_pr_ready:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": f"TESTS_APPROVED recorded after {prior_pr_ready[0]}.",
                    }
                )
        elif norm_event == "MERGED":
            if "TESTS_APPROVED" not in prior_evs:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": "MERGED recorded without prior TESTS_APPROVED.",
                    }
                )

    # Rule 3: ADV_REVIEW_CLEAN ahead of TAKEOVER, unless TAKEOVER was forced.
    is_forced = record.get("forced") is True
    if norm_event == "TAKEOVER" and not is_forced:
        if "ADV_REVIEW_CLEAN" not in prior_evs:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": "Non-forced TAKEOVER recorded without prior ADV_REVIEW_CLEAN.",
                }
            )
    elif norm_event == "ADV_REVIEW_CLEAN":
        prior_unforced_takeover = any(
            r["event"] == "TAKEOVER" and not r["forced"] for r in prior_cycle
        )
        if prior_unforced_takeover and "ADV_REVIEW_CLEAN" not in prior_evs:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": "ADV_REVIEW_CLEAN recorded after non-forced TAKEOVER.",
                }
            )
    elif norm_event == "MERGED":
        has_adv_clean = "ADV_REVIEW_CLEAN" in prior_evs
        has_forced_takeover = any(r["event"] == "TAKEOVER" and r["forced"] for r in prior_cycle)
        if not has_adv_clean and not has_forced_takeover:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": (
                        "MERGED recorded without prior ADV_REVIEW_CLEAN (or forced TAKEOVER)."
                    ),
                }
            )

    # Rule 4: MERGED comes last, unless REOPENED follows it.
    if "MERGED" in prior_evs and norm_event not in ("MERGED", "REOPENED"):
        warnings.append(
            {
                "rule": 4,
                "code": "MERGED_LAST",
                "message": f"{norm_event} recorded after MERGED without REOPENED.",
            }
        )

    return warnings


def _record_unknown_risk_fallback(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    *,
    pr_num: int,
    issue_num: int | None,
    head_oid: str,
) -> dict[str, Any] | None:
    if pr_num <= 0 or _view_only() or bool(cfg.get("dry_run", False)):
        return None
    try:
        ev = cli_attr("evaluate_risk_band")(
            repo_root,
            repo_slug=remote.repo_slug,
            pr_num=pr_num,
            issue_num=issue_num,
            head_oid=head_oid,
            diff_readable=False,
            approval_readable=False,
            cfg=cfg,
        )
        return cli_attr("record_risk_band")(
            repo_root,
            pr_num=pr_num,
            issue_num=issue_num,
            repo_slug=remote.repo_slug,
            head_oid=head_oid,
            evaluation=ev,
            dry_run=False,
        )
    except Exception:  # noqa: BLE001 - risk band persistence must never block TAKEOVER
        return None


def _record_takeover_risk_band(
    args: argparse.Namespace,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    *,
    pr_num: int | None,
    issue_num: int | None,
    head_oid: str,
) -> dict[str, Any] | None:
    if not pr_num or pr_num <= 0 or _view_only() or bool(cfg.get("dry_run", False)):
        return None
    try:
        repo_dir = _resolve_repo_dir(args, repo_root)
        guide_result = cli_attr("publish_reading_guide")(
            repo_root,
            cfg,
            remote,
            gh_cli,
            repo_dir,
            int(pr_num),
            post=True,
            issue_override=issue_num,
            record_risk=True,
            dry_run=False,
            post_non_fatal=True,
        )
        return guide_result.get("risk_band_record") or guide_result.get("risk_band")
    except Exception:  # noqa: BLE001 - metadata failure falls back to Unknown without blocking
        return _record_unknown_risk_fallback(
            repo_root,
            cfg,
            remote,
            pr_num=int(pr_num),
            issue_num=issue_num,
            head_oid=head_oid,
        )


def cmd_transition(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    transitions_path = _transitions_file_path(repo_root, args.transitions_file)
    head_to_record = str(args.head or "")
    forced = False
    already_recorded: dict[str, Any] | None = None
    if str(args.event).upper() == "TAKEOVER" and _is_default_transitions_file(
        repo_root, args.transitions_file
    ):
        # A TAKEOVER marks a pull request ready for human review. Recording one by hand
        # runs the same live check as `promote-ready`, whether or not the pull request
        # was in an earlier snapshot. --force skips it and is written into the record.
        if getattr(args, "force", False):
            forced_takeover_reason(args)
            forced = True
        else:
            already_recorded, head_to_record = takeover_preflight(
                args, repo_root, cfg, remote, gh_cli
            )
    order_warnings: list[dict[str, Any]] = []
    if already_recorded is not None:
        record = already_recorded
    else:
        record = _append_transition_entry(
            transitions_path,
            issue=int(args.issue),
            event=str(args.event),
            pr=int(args.pr) if args.pr is not None else None,
            head_oid=head_to_record,
            agent=str(args.agent or "coordinator"),
            reason=str(args.reason or ""),
            origin=str(args.origin or ""),
            forced=forced,
            round_num=args.round,
            test_category=str(args.test_category or ""),
            trigger=str(args.trigger or ""),
            focus=getattr(args, "focus", None),
        )
        order_warnings = _check_transition_order_warnings(
            repo_root, transitions_path, args.transitions_file, record
        )
        for warning in order_warnings:
            print(f"Warning: {warning['message']}", file=sys.stderr)
        if (
            str(record.get("event") or "").upper() == "TAKEOVER"
            and _is_default_transitions_file(repo_root, args.transitions_file)
            and record.get("pr")
        ):
            cli_attr("record_ci_checks_snapshot", record_ci_checks_snapshot)(
                repo_root,
                pr_num=record.get("pr"),
                issue_num=record.get("issue"),
                head_oid=str(record.get("head_oid") or ""),
                trigger_event="TAKEOVER",
            )
            if forced:
                _record_takeover_risk_band(
                    args,
                    repo_root,
                    cfg,
                    remote,
                    gh_cli,
                    pr_num=record.get("pr"),
                    issue_num=record.get("issue"),
                    head_oid=str(record.get("head_oid") or ""),
                )

    if args.post:
        board_path = _board_file_path(repo_root, args.board_file)
        msg_body = str(args.message or "").strip() or _format_default_transition_message(record)
        board_entry = _append_board_entry(
            board_path,
            author=record["agent"],
            message=msg_body,
            issue_num=record["issue"],
            kind="post",
            channel=args.channel or "main",
        )
        record["board_seq"] = board_entry["seq"]

    if args.transitions_file is None and args.board_file is None:
        if record["event"] == "MERGED":
            cli_attr("record_ci_checks_snapshot", record_ci_checks_snapshot)(
                repo_root,
                pr_num=record.get("pr"),
                issue_num=record.get("issue"),
                head_oid=str(record.get("head_oid") or ""),
                trigger_event="MERGED",
            )
            cli_attr("record_transition_lock_released", record_transition_lock_released)(
                repo_root, record
            )
            update_gh_meta_cache(
                repo_root,
                tombstones={
                    str(record["issue"]): {
                        "terminal": True,
                        "merged_pr": record.get("pr"),
                        "merged_at": record["ts"],
                        "seq": record["seq"],
                    }
                },
            )
            cli_attr("_compact_expired_runtime_records")(repo_root, cfg)
        elif record["event"] == "REOPENED":
            cli_attr("record_transition_lock_released", record_transition_lock_released)(
                repo_root, record
            )
            update_gh_meta_cache(
                repo_root,
                tombstones={
                    str(record["issue"]): {
                        "terminal": False,
                        "reopened_at": record["ts"],
                        "seq": record["seq"],
                    }
                },
            )

    if args.json:
        out_record = dict(record)
        if order_warnings:
            out_record["order_warnings"] = order_warnings
        print(json.dumps(out_record, indent=2))
    else:
        pr_part = f" PR #{record['pr']}" if record.get("pr") else ""
        print(
            f"[transition seq={record['seq']}] #{record['issue']}{pr_part} "
            f"{record['event']} (agent={record['agent']})"
        )
    return 0


def cmd_board(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    board_path = _board_file_path(repo_root, args.board_file)
    action_arg = str(getattr(args, "board_action", "") or "").lower()
    is_post = bool(args.post or action_arg == "post")

    if is_post:
        if not args.author or not args.message:
            raise SystemExit("board post requires both --author and --message")
        issue_num = int(args.issue) if args.issue is not None else None
        transition_entry: dict[str, Any] | None = None
        if getattr(args, "focus", None) and not getattr(args, "event", None):
            raise SystemExit(
                "board post --focus requires --event ADV_REVIEW_CLEAN or ADV_CHANGES_NEEDED"
            )
        if getattr(args, "event", None):
            if issue_num is None or issue_num <= 0:
                raise SystemExit("board post --event requires --issue <N>")
            head_to_record = str(getattr(args, "head", "") or "")
            already_recorded: dict[str, Any] | None = None
            forced = False
            if str(args.event).upper() == "TAKEOVER" and _is_default_transitions_file(
                repo_root, args.transitions_file
            ):
                # A TAKEOVER marks a pull request ready for human review, so this path
                # runs the same check as `promote-ready` before it records anything.
                # --force skips it and is written into the record.
                if getattr(args, "force", False):
                    forced_takeover_reason(args)
                    forced = True
                else:
                    already_recorded, head_to_record = takeover_preflight(
                        args, repo_root, cfg, remote, gh_cli
                    )
            if already_recorded is not None:
                transition_entry = already_recorded
            else:
                transitions_path = _transitions_file_path(repo_root, args.transitions_file)
                transition_entry = _append_transition_entry(
                    transitions_path,
                    issue=issue_num,
                    event=str(args.event),
                    pr=int(args.pr) if getattr(args, "pr", None) is not None else None,
                    head_oid=head_to_record,
                    agent=str(args.author),
                    reason=str(getattr(args, "reason", "") or ""),
                    origin=str(getattr(args, "origin", "") or ""),
                    forced=forced,
                    round_num=getattr(args, "round", None),
                    test_category=str(getattr(args, "test_category", "") or ""),
                    trigger=str(getattr(args, "trigger", "") or ""),
                    focus=getattr(args, "focus", None),
                )
                tr_warnings = _check_transition_order_warnings(
                    repo_root, transitions_path, args.transitions_file, transition_entry
                )
                for warning in tr_warnings:
                    print(f"Warning: {warning['message']}", file=sys.stderr)
                if tr_warnings:
                    transition_entry = {**transition_entry, "order_warnings": tr_warnings}
                if (
                    forced
                    and str(transition_entry.get("event") or "").upper() == "TAKEOVER"
                    and _is_default_transitions_file(repo_root, args.transitions_file)
                    and transition_entry.get("pr")
                ):
                    _record_takeover_risk_band(
                        args,
                        repo_root,
                        cfg,
                        remote,
                        gh_cli,
                        pr_num=transition_entry.get("pr"),
                        issue_num=transition_entry.get("issue"),
                        head_oid=str(transition_entry.get("head_oid") or ""),
                    )

        entry = _append_board_entry(
            board_path,
            author=args.author,
            message=args.message,
            issue_num=issue_num,
            kind=args.kind or "post",
            channel=args.channel or "main",
        )
        if transition_entry is not None:
            entry["transition"] = transition_entry

        if args.json:
            print(json.dumps(entry, indent=2))
        else:
            print(f"[seq={entry['seq']}] @{entry['agent']}: {entry['text']}")
        return 0

    rows: list[dict[str, Any]] = []
    if board_path.is_file():
        for ln in board_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                item = json.loads(ln)
            except json.JSONDecodeError:
                continue
            seq = int(item.get("seq") or 0)
            if seq <= int(args.since):
                continue
            if args.issue is not None:
                target_iss = int(args.issue)
                txt = str(item.get("text") or "")
                if item.get("issue") != target_iss and f"[#{target_iss}]" not in txt:
                    continue
            if args.mentions:
                target_handle = args.mentions.lstrip("@")
                item_mentions = item.get("mentions") or MENTION_RE.findall(
                    str(item.get("text") or "")
                )
                if target_handle not in item_mentions:
                    continue
            rows.append(item)

    if args.json:
        print(json.dumps(rows, indent=2))
    else:
        for r in rows:
            print(f"[{r['seq']}] ({r.get('time', '')}) {r.get('agent', '')}: {r.get('text', '')}")
    return 0
