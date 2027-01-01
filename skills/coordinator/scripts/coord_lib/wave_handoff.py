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

"""Wave-boundary handoff notes, hold guards, unread tracking, and conversation launch."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shlex
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.backlog import collect_local_worktree_locks, load_local_markdown_tickets
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    RemoteRepoInfo,
    _configured_base_branch,
    _nit_tracker_numbers,
    _runtime_context,
    _utc_now,
    _view_only,
    extract_text_blockers,
    normalized_label_names,
    normalized_ready_labels,
    parse_iso_timestamp,
    resolve_backlog_source,
)
from coord_lib.models import _exec_agentapi, _extract_trailing_json, _resolve_agentapi_bin
from coord_lib.overlap_policy import resolve_overlapping_tickets
from coord_lib.path_policy import is_ignored_coord_diff_path
from coord_lib.transitions import (
    _atomic_write_text,
    _dedicated_file_lock,
    _runtime_dir_path,
)
from coord_lib.wave_gate import JointReviewError, joint_review_target, require_joint_review
from coord_lib.worktrees_gates import _parse_worktree_porcelain

WAVE_HANDOFF_FILENAME = "wave_handoff.md"
WAVE_HANDOFF_STATE_FILENAME = "wave_handoff_state.json"
WAVE_HANDOFF_MAX_LINES = 99

_MISSING = object()
_NEEDS_DECISION_RE = re.compile(r"\[NEEDS_DECISION\]|\bNEEDS_DECISION\b|\bNEEDS_USER\b", re.I)
_DECISION_RESOLVED_RE = re.compile(r"\[DECISION_RESOLVED\]|\bDECISION_RESOLVED\b", re.I)
_OWNER_AGENTS = frozenset({"owner", "operator", "operator-ui", "human", "user"})
_GIT_MERGE_MARKERS: tuple[str, ...] = (
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
)
_EVENT_TO_GATE: dict[str, str] = {
    "PLAN_APPROVED": "Gate 1 (PLAN_APPROVED)",
    "FAST_TRACK_APPROVED": "Gate 1 (FAST_TRACK_APPROVED)",
    "RED_TESTS_READY": "Gate 2 (RED_TESTS_READY)",
    "TESTS_CHANGES_NEEDED": "Gate 2 (TESTS_CHANGES_NEEDED)",
    "TESTS_APPROVED": "Gate 2 (TESTS_APPROVED)",
    "DRAFT_PR_OPEN": "Gate 3 (DRAFT_PR_OPEN)",
    "LOCAL_PRE_PR_READY": "Gate 3 (LOCAL_PRE_PR_READY)",
    "ADV_CHANGES_NEEDED": "Gate 4 (ADV_CHANGES_NEEDED)",
    "ADV_REVIEW_CLEAN": "Gate 4 (ADV_REVIEW_CLEAN)",
    "BOT_PR_ASSESSING": "Gate 4 (BOT_PR_ASSESSING)",
    "BOT_PR_APPROVED": "Gate 4 (BOT_PR_APPROVED)",
    "BOT_PR_CONCERNS": "Gate 4 (BOT_PR_CONCERNS)",
    "LOOP_CAP_REACHED": "Gate 4 (LOOP_CAP_REACHED)",
    "REVIEW_CONFLICT": "Gate 4 (REVIEW_CONFLICT)",
    "LOOP_RESOLVED": "Gate 4 (LOOP_RESOLVED)",
    "TAKEOVER": "Gate 5 (TAKEOVER)",
    "BOUNCE": "Gate 5 (BOUNCE)",
    "REREVIEW_NEEDED": "Gate 5 (REREVIEW_NEEDED)",
    "BOUNCE_FIXED": "Gate 5 (BOUNCE_FIXED)",
    "REOPENED": "Reopened",
}


def resolve_fresh_coordinator_per_wave(cfg: dict[str, Any]) -> tuple[bool, str | None]:
    """Return `(value, warning)` for `fresh_coordinator_per_wave` (default True, fail-closed)."""
    raw = cfg.get("fresh_coordinator_per_wave", _MISSING)
    if raw is _MISSING:
        return True, None
    if isinstance(raw, bool):
        return raw, None
    return (
        True,
        f"fresh_coordinator_per_wave must be true or false (got {raw!r}); defaulting to true.",
    )


def wave_handoff_paths(repo_root: Path, *, ensure_dir: bool = False) -> tuple[Path, Path]:
    """Return `(wave_handoff.md, wave_handoff_state.json)` under `.agents/coordinator/runtime/`."""
    runtime_dir = (
        _runtime_dir_path(repo_root) if ensure_dir else (repo_root / DEFAULT_RUNTIME_REL).resolve()
    )
    return runtime_dir / WAVE_HANDOFF_FILENAME, runtime_dir / WAVE_HANDOFF_STATE_FILENAME


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _clean_single_line(text: Any, *, max_len: int = 120) -> str:
    collapsed = " ".join(str(text or "").split())
    if len(collapsed) <= max_len:
        return collapsed
    return collapsed[: max_len - 3].rstrip() + "..."


def inspect_wave_handoff_status(repo_root: Path) -> dict[str, Any]:
    """Read-only inspection of any wave handoff note and its read state (fail-closed)."""
    note_path, state_path = wave_handoff_paths(repo_root, ensure_dir=False)
    empty: dict[str, Any] = {
        "present": False,
        "unread": False,
        "path": None,
        "written_at": None,
        "read_at": None,
        "line_count": 0,
        "summary": None,
        "error": None,
    }
    if not note_path.exists() and not note_path.is_symlink():
        return empty
    try:
        if not note_path.is_file():
            return {
                **empty,
                "present": True,
                "unread": True,
                "path": str(note_path),
                "error": f"{WAVE_HANDOFF_FILENAME} exists but is not a readable regular file.",
            }
        content = note_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return {
            **empty,
            "present": True,
            "unread": True,
            "path": str(note_path),
            "error": f"Could not read {WAVE_HANDOFF_FILENAME}: {exc}",
        }

    content_sha = _sha256_text(content)
    line_count = len(content.splitlines())

    state: dict[str, Any] = {}
    state_error: str | None = None
    if state_path.exists() or state_path.is_symlink():
        try:
            raw_state = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(raw_state, dict):
                state = raw_state
            else:
                state_error = (
                    f"{WAVE_HANDOFF_STATE_FILENAME} must be a JSON object; treating note as unread."
                )
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            state_error = (
                f"{WAVE_HANDOFF_STATE_FILENAME} could not be read or parsed ({exc}); "
                "treating note as unread."
            )

    read_sha = str(state.get("read_sha256") or "") if not state_error else ""
    unread = bool(state_error) or not read_sha or read_sha != content_sha
    return {
        "present": True,
        "unread": unread,
        "path": str(note_path),
        "written_at": state.get("written_at") if isinstance(state.get("written_at"), str) else None,
        "read_at": (
            state.get("read_at") if (not unread and isinstance(state.get("read_at"), str)) else None
        ),
        "line_count": line_count,
        "summary": state.get("summary") if isinstance(state.get("summary"), str) else None,
        "error": state_error,
    }


def apply_wave_handoff_info(payload: dict[str, Any], repo_root: Path, cfg: dict[str, Any]) -> None:
    """Populate `fresh_coordinator_per_wave`, `unread_wave_handoff`, and `wave_handoff` in info."""
    fresh_val, fresh_warn = resolve_fresh_coordinator_per_wave(cfg)
    payload["fresh_coordinator_per_wave"] = fresh_val
    warnings = list(payload.get("config_warnings") or [])
    if fresh_warn:
        warnings.append(fresh_warn)
    status = inspect_wave_handoff_status(repo_root)
    if status.get("error"):
        warnings.append(str(status["error"]))
    payload["config_warnings"] = warnings
    payload["unread_wave_handoff"] = bool(status["unread"])
    payload["wave_handoff"] = status


def _read_json_strict(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    if not path.exists() and not path.is_symlink():
        return None, None
    try:
        if not path.is_file():
            return None, f"{path.name} exists but is not a regular file"
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        return None, f"{path.name} could not be read or parsed ({exc})"
    if not isinstance(parsed, dict):
        return None, f"{path.name} must contain a JSON object"
    return parsed, None


def _read_jsonl_strict(path: Path) -> tuple[list[dict[str, Any]], str | None]:
    if not path.exists() and not path.is_symlink():
        return [], None
    try:
        if not path.is_file():
            return [], f"{path.name} exists but is not a regular file"
        raw_text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return [], f"{path.name} could not be read ({exc})"
    rows: list[dict[str, Any]] = []
    for lineno, ln in enumerate(raw_text.splitlines(), start=1):
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except ValueError as exc:
            return [], f"{path.name} line {lineno} is not valid JSON ({exc})"
        if not isinstance(obj, dict):
            return [], f"{path.name} line {lineno} is not a JSON object"
        rows.append(obj)
    return rows, None


def _list_git_worktrees(repo_root: Path) -> tuple[list[dict[str, str]], str | None]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "worktree", "list", "--porcelain"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        return [], f"git worktree list failed ({exc})"
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
        return [], f"git worktree list failed ({err})"
    return _parse_worktree_porcelain(proc.stdout), None


def _worktree_git_dir(wt_path: Path) -> tuple[Path | None, str | None]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(wt_path), "rev-parse", "--path-format=absolute", "--git-dir"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        return None, f"git rev-parse --git-dir failed for {wt_path.name} ({exc})"
    if proc.returncode != 0 or not proc.stdout.strip():
        err = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
        return None, f"git rev-parse --git-dir failed for {wt_path.name} ({err})"
    return Path(proc.stdout.strip()).resolve(), None


def _parse_porcelain_paths(line: str) -> list[str]:
    raw = line[3:].strip() if len(line) > 3 else ""
    if not raw:
        return []
    parts = raw.split(" -> ") if " -> " in raw else [raw]
    out: list[str] = []
    for part in parts:
        cleaned = part.strip()
        if cleaned.startswith('"') and cleaned.endswith('"') and len(cleaned) >= 2:
            cleaned = cleaned[1:-1]
        if cleaned:
            out.append(cleaned)
    return out


def _dirty_non_runtime_paths(wt_path: Path) -> tuple[list[str], str | None]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(wt_path), "status", "--porcelain", "--untracked-files=all"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        return [], f"git status failed for {wt_path.name} ({exc})"
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
        return [], f"git status failed for {wt_path.name} ({err})"
    dirty: list[str] = []
    for ln in proc.stdout.splitlines():
        if not ln.strip():
            continue
        paths = _parse_porcelain_paths(ln)
        if not paths:
            dirty.append(ln.strip())
            continue
        if all(is_ignored_coord_diff_path(p) for p in paths):
            continue
        dirty.append(paths[-1])
    return dirty, None


def _parse_runtime_ts(raw: Any) -> datetime | None:
    """Parse ISO-8601 (`...Z`) or board (`YYYY-MM-DD HH:MM:SS UTC`) timestamps into UTC."""
    text = str(raw or "").strip()
    if not text:
        return None
    if text.endswith(" UTC"):
        text = text[:-4].strip().replace(" ", "T", 1) + "Z"
    try:
        return parse_iso_timestamp(text)
    except ValueError:
        return None


def _is_board_escalation_dismissed(seq: int, dismissed: dict[str, Any]) -> bool:
    if seq <= 0 or not dismissed:
        return False
    suffix = f":board:{seq}"
    exact = f"board:{seq}"
    for key, val in dismissed.items():
        if not val:
            continue
        ks = str(key)
        if ks == exact or ks.endswith(suffix):
            return True
    return False


def evaluate_handoff_holds(
    repo_root: Path,
    *,
    owner_question_pending: bool = False,
    merge_in_progress: bool = False,
) -> tuple[
    list[dict[str, str]],
    list[dict[str, str]],
    list[dict[str, Any]],
    dict[str, Any],
]:
    """Check all three wave-handoff hold guards fail-closed.

    Returns `(holds, worktree_entries, transitions_rows, gh_cache)`.
    """
    holds: list[dict[str, str]] = []
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()

    def add_hold(condition: str, detail: str) -> None:
        holds.append({"condition": condition, "detail": detail})

    # --- 1) Unanswered owner question ---
    if owner_question_pending:
        add_hold("unanswered_owner_question", "Caller flagged an unanswered question to the owner.")

    op_state, op_err = _read_json_strict(rt_dir / "operator_state.json")
    dismissed: dict[str, Any] = {}
    if op_err:
        add_hold(
            "unanswered_owner_question",
            f"Cannot verify dismissed owner escalations ({op_err}).",
        )
    elif op_state is not None:
        raw_dismissed = op_state.get("dismissedEscalations")
        if raw_dismissed is None:
            dismissed = {}
        elif isinstance(raw_dismissed, dict):
            dismissed = raw_dismissed
        else:
            add_hold(
                "unanswered_owner_question",
                "operator_state.json dismissedEscalations is not an object.",
            )

    transitions, tr_err = _read_jsonl_strict(rt_dir / "transitions.jsonl")
    latest_by_issue: dict[int, dict[str, Any]] = {}
    if tr_err:
        add_hold(
            "unanswered_owner_question",
            f"Cannot verify escalation transitions ({tr_err}).",
        )
    else:
        for row in transitions:
            raw_issue = row.get("issue")
            if isinstance(raw_issue, int) and not isinstance(raw_issue, bool) and raw_issue > 0:
                latest_by_issue[raw_issue] = row
        for issue_num, row in sorted(latest_by_issue.items()):
            ev = str(row.get("event") or "").strip().upper()
            if ev in {"LOOP_CAP_REACHED", "REVIEW_CONFLICT"}:
                add_hold(
                    "unanswered_owner_question",
                    f"Issue #{issue_num} is waiting on an owner ruling ({ev}).",
                )

    board_rows, board_err = _read_jsonl_strict(rt_dir / "board.jsonl")
    if board_err:
        add_hold(
            "unanswered_owner_question",
            f"Cannot verify board escalations ({board_err}).",
        )
    else:
        for idx, row in enumerate(board_rows):
            row_kind = str(row.get("kind") or "post").strip().lower()
            row_agent = str(row.get("agent") or "").strip().lower()
            if row_kind in {"brief", "directive"} or row_agent in _OWNER_AGENTS:
                continue
            text = str(row.get("text") or "")
            if not _NEEDS_DECISION_RE.search(text):
                continue
            raw_seq = row.get("seq")
            seq = int(raw_seq) if isinstance(raw_seq, int) and not isinstance(raw_seq, bool) else 0
            if _is_board_escalation_dismissed(seq, dismissed):
                continue
            raw_issue = row.get("issue")
            issue_num = (
                int(raw_issue)
                if isinstance(raw_issue, int) and not isinstance(raw_issue, bool) and raw_issue > 0
                else None
            )
            if issue_num is not None and issue_num in latest_by_issue:
                latest_tr = latest_by_issue[issue_num]
                latest_ev = str(latest_tr.get("event") or "").upper()
                if latest_ev in {"LOOP_RESOLVED", "MERGED"}:
                    post_dt = _parse_runtime_ts(row.get("time") or row.get("ts"))
                    tr_dt = _parse_runtime_ts(latest_tr.get("ts"))
                    if post_dt is not None and tr_dt is not None and tr_dt >= post_dt:
                        continue
            answered_later = False
            for later in board_rows[idx + 1 :]:
                later_agent = str(later.get("agent") or "").strip().lower()
                later_text = str(later.get("text") or "")
                raw_later_issue = later.get("issue")
                later_issue = (
                    int(raw_later_issue)
                    if isinstance(raw_later_issue, int)
                    and not isinstance(raw_later_issue, bool)
                    and raw_later_issue > 0
                    else None
                )
                if issue_num is None:
                    issue_match = later_issue is None
                else:
                    issue_match = later_issue in (None, issue_num)
                if not issue_match:
                    continue
                if later_agent in _OWNER_AGENTS or _DECISION_RESOLVED_RE.search(later_text):
                    answered_later = True
                    break
            if not answered_later:
                first_line = _clean_single_line(text.splitlines()[0] if text else "", max_len=90)
                seq_lbl = f"board seq #{seq}" if seq else "board post"
                add_hold(
                    "unanswered_owner_question",
                    f"Unanswered owner decision on {seq_lbl}: {first_line}",
                )

    gh_cache_raw, cache_err = _read_json_strict(rt_dir / "gh_meta_cache.json")
    gh_cache: dict[str, Any] = gh_cache_raw if gh_cache_raw is not None else {}
    if cache_err:
        add_hold(
            "unanswered_owner_question",
            f"Cannot verify cached PR triage state ({cache_err}).",
        )
    else:
        raw_open_prs = gh_cache.get("open_prs")
        if raw_open_prs is not None and (
            not isinstance(raw_open_prs, list)
            or any(not isinstance(pr, dict) for pr in raw_open_prs)
        ):
            add_hold(
                "unanswered_owner_question",
                "gh_meta_cache.json open_prs must be a list of objects.",
            )
        elif isinstance(raw_open_prs, list):
            for pr in raw_open_prs:
                if (
                    str(pr.get("next_action") or "")
                    == "UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR"
                ):
                    add_hold(
                        "unanswered_owner_question",
                        f"PR #{pr.get('number')} is waiting on operator triage for "
                        "untrusted threads.",
                    )

    # --- 2) Active merge in progress ---
    if merge_in_progress:
        add_hold("merge_in_progress", "Caller flagged an active merge in progress.")

    wt_entries, wt_err = _list_git_worktrees(repo_root)
    if wt_err:
        add_hold("merge_in_progress", f"Cannot inspect git worktrees ({wt_err}).")
        add_hold("unsaved_work", f"Cannot inspect git worktrees ({wt_err}).")
    else:
        for entry in wt_entries:
            if "bare" in entry:
                continue
            wt_path = Path(entry["worktree"])
            if not wt_path.exists():
                continue
            git_dir, gd_err = _worktree_git_dir(wt_path)
            if gd_err or git_dir is None:
                add_hold(
                    "merge_in_progress",
                    gd_err or f"Cannot inspect git state for {wt_path.name}.",
                )
            else:
                for marker in _GIT_MERGE_MARKERS:
                    if (git_dir / marker).exists():
                        branch = entry.get("branch", "").removeprefix("refs/heads/") or "detached"
                        add_hold(
                            "merge_in_progress",
                            f"Active git operation ({marker}) in worktree "
                            f"{wt_path.name} ({branch}).",
                        )
                        break

    members_doc, members_err = _read_json_strict(rt_dir / "members.json")
    if members_err:
        add_hold(
            "merge_in_progress",
            f"Cannot verify worker merge status ({members_err}).",
        )
    elif members_doc is not None:
        members_map = members_doc.get("members")
        if members_map is not None and not isinstance(members_map, dict):
            add_hold("merge_in_progress", "members.json members field is not an object.")
        elif isinstance(members_map, dict):
            for name, rec in sorted(members_map.items()):
                if not isinstance(rec, dict):
                    continue
                if rec.get("killed") is True:
                    continue
                role = str(rec.get("role") or "").strip().lower()
                wake = str(rec.get("wake_mode") or "").strip().lower()
                if (name.strip().lower() == "pr-mgr" or role == "pr-mgr") and wake == "working":
                    add_hold(
                        "merge_in_progress",
                        f"Worker {name} is actively working on PR merges in members.json.",
                    )

    # --- 3) Unsaved work ---
    if not wt_err:
        for entry in wt_entries:
            if "bare" in entry:
                continue
            wt_path = Path(entry["worktree"])
            if not wt_path.exists():
                continue
            dirty_paths, status_err = _dirty_non_runtime_paths(wt_path)
            if status_err:
                add_hold("unsaved_work", status_err)
            elif dirty_paths:
                sample = ", ".join(dirty_paths[:3])
                extra = f" (+{len(dirty_paths) - 3} more)" if len(dirty_paths) > 3 else ""
                add_hold(
                    "unsaved_work",
                    f"Uncommitted changes in {wt_path.name}: {sample}{extra}.",
                )

    return holds, wt_entries, transitions, gh_cache


def _collect_handoff_sections(
    repo_root: Path,
    cfg: dict[str, Any],
    wt_entries: list[dict[str, str]],
    transitions: list[dict[str, Any]],
    gh_cache: dict[str, Any],
    *,
    decisions: list[str],
    open_items: list[str],
    owner_requests: list[str],
) -> dict[str, Any]:
    base_branch = _configured_base_branch(cfg)

    # 1) Merged work (transitions MERGED + gh_meta_cache merged_prs)
    merged_by_key: dict[tuple[int | None, int | None], dict[str, Any]] = {}
    cached_merged_issues: set[int] = set()
    raw_merged_prs = gh_cache.get("merged_prs")
    if isinstance(raw_merged_prs, dict):
        for rec in raw_merged_prs.values():
            if not isinstance(rec, dict):
                continue
            pr_num = rec.get("number")
            pr_int = int(pr_num) if isinstance(pr_num, int) and pr_num > 0 else None
            closing = [
                int(x)
                for x in (rec.get("closingIssues") or [])
                if isinstance(x, int) and not isinstance(x, bool) and x > 0
            ]
            cached_merged_issues.update(closing)
            issue_int = closing[0] if closing else None
            key = (pr_int, issue_int)
            merged_by_key[key] = {
                "pr": pr_int,
                "issue": issue_int,
                "title": _clean_single_line(rec.get("title") or "", max_len=72),
                "merged_at": str(rec.get("mergedAt") or ""),
            }
    for row in transitions:
        if str(row.get("event") or "").upper() != "MERGED":
            continue
        pr_val = row.get("pr")
        pr_int = int(pr_val) if isinstance(pr_val, int) and pr_val > 0 else None
        issue_val = row.get("issue")
        issue_int = int(issue_val) if isinstance(issue_val, int) and issue_val > 0 else None
        key = (pr_int, issue_int)
        if key not in merged_by_key:
            merged_by_key[key] = {
                "pr": pr_int,
                "issue": issue_int,
                "title": _clean_single_line(row.get("reason") or "", max_len=72),
                "merged_at": str(row.get("ts") or ""),
            }
    merged_list = sorted(
        merged_by_key.values(),
        key=lambda m: (
            str(m.get("merged_at") or ""),
            int(m.get("pr") or 0),
            int(m.get("issue") or 0),
        ),
        reverse=True,
    )

    # 2) Open PRs and what each waits on
    open_prs: list[dict[str, Any]] = []
    open_pr_issues: set[int] = set()
    file_locks: dict[str, list[str]] = {}
    raw_open_prs = gh_cache.get("open_prs")
    for pr in raw_open_prs if isinstance(raw_open_prs, list) else []:
        if not isinstance(pr, dict):
            continue
        num = pr.get("number")
        if not isinstance(num, int) or num <= 0:
            continue
        wait_state = str(pr.get("next_action") or "UNKNOWN")
        details: list[str] = []
        failing = [str(x) for x in (pr.get("failing_checks") or []) if x]
        pending = [str(x) for x in (pr.get("pending_checks") or []) if x]
        if failing:
            details.append(f"failing: {', '.join(failing[:2])}")
        if pending:
            details.append(f"pending: {', '.join(pending[:2])}")
        if pr.get("human_review_hold_reason"):
            details.append(str(pr["human_review_hold_reason"]))
        elif pr.get("settle_seconds_remaining"):
            details.append(f"settle {int(pr['settle_seconds_remaining'])}s")
        issues = sorted(
            {
                int(x)
                for x in (*(pr.get("closing_issues") or []), *(pr.get("related_issues") or []))
                if isinstance(x, int) and x > 0
            }
        )
        open_pr_issues.update(issues)
        changed = [str(p) for p in (pr.get("changed_files") or []) if isinstance(p, str) and p]
        for rel in changed:
            file_locks.setdefault(rel, [])
            holder = f"PR #{num}"
            if holder not in file_locks[rel]:
                file_locks[rel].append(holder)
        open_prs.append(
            {
                "number": num,
                "title": _clean_single_line(pr.get("title") or "", max_len=64),
                "is_draft": bool(pr.get("is_draft")),
                "head_branch": str(pr.get("head_branch") or ""),
                "issues": issues,
                "wait_state": wait_state,
                "detail": "; ".join(details),
            }
        )
    open_prs.sort(key=lambda p: int(p["number"]))

    # 3) In-flight tickets with their gate
    latest_by_issue: dict[int, dict[str, Any]] = {}
    merged_issues: set[int] = set()
    reopened_issues: set[int] = set()
    for row in transitions:
        issue_val = row.get("issue")
        if not isinstance(issue_val, int) or isinstance(issue_val, bool) or issue_val <= 0:
            continue
        latest_by_issue[issue_val] = row
    in_flight: list[dict[str, Any]] = []
    in_flight_nums: set[int] = set()
    for issue_num, row in sorted(latest_by_issue.items()):
        ev = str(row.get("event") or "").strip().upper()
        if ev == "MERGED":
            merged_issues.add(issue_num)
            continue
        if ev == "REOPENED":
            reopened_issues.add(issue_num)
        in_flight_nums.add(issue_num)
        in_flight.append(
            {
                "issue": issue_num,
                "gate": _EVENT_TO_GATE.get(ev, ev),
                "event": ev,
                "pr": row.get("pr"),
                "agent": str(row.get("agent") or ""),
            }
        )
    raw_tombstones = gh_cache.get("tombstones")
    reopened_tombstones: set[int] = set()
    if isinstance(raw_tombstones, dict):
        for raw_key, tb in raw_tombstones.items():
            if not isinstance(tb, dict):
                continue
            try:
                tb_issue = int(str(raw_key).strip())
            except ValueError:
                continue
            if tb_issue <= 0:
                continue
            if tb.get("terminal") is True and tb_issue not in reopened_issues:
                merged_issues.add(tb_issue)
            elif tb.get("terminal") is False:
                reopened_tombstones.add(tb_issue)
    for m_iss in cached_merged_issues:
        if m_iss not in reopened_issues and m_iss not in reopened_tombstones:
            merged_issues.add(m_iss)
    for pr_rec in open_prs:
        for issue_num in pr_rec["issues"]:
            if issue_num not in in_flight_nums and issue_num not in merged_issues:
                in_flight_nums.add(issue_num)
                gate_lbl = "Gate 3/4 (Draft PR)" if pr_rec["is_draft"] else "Gate 5 (Ready PR)"
                in_flight.append(
                    {
                        "issue": issue_num,
                        "gate": gate_lbl,
                        "event": pr_rec["wait_state"],
                        "pr": pr_rec["number"],
                        "agent": "",
                    }
                )
    in_flight.sort(key=lambda t: int(t["issue"]))

    # 4) File locks (add local worktree diff locks)
    try:
        wt_related, wt_files = collect_local_worktree_locks(repo_root, base_branch=base_branch)
    except Exception:
        wt_related, wt_files = {}, {}
    del wt_related
    for rel, issue_nums in sorted(wt_files.items()):
        if is_ignored_coord_diff_path(rel):
            continue
        file_locks.setdefault(rel, [])
        for num in issue_nums:
            holder = f"issue #{num}"
            if holder not in file_locks[rel]:
                file_locks[rel].append(holder)
    sorted_locks = {k: sorted(v) for k, v in sorted(file_locks.items())}

    # 5) Kept worktrees (non-main linked worktrees)
    repo_real = repo_root.resolve()
    kept_worktrees: list[dict[str, Any]] = []
    for idx, entry in enumerate(wt_entries):
        wt_path = Path(entry["worktree"])
        if wt_path.resolve() == repo_real or (idx == 0 and "bare" not in entry):
            continue
        branch = entry.get("branch", "").removeprefix("refs/heads/") or "detached"
        kept_worktrees.append(
            {
                "path": str(wt_path),
                "name": wt_path.name,
                "branch": branch,
                "head": str(entry.get("HEAD") or "")[:7],
                "locked": "locked" in entry,
            }
        )

    # 6) Next ready tickets (local Markdown tickets or cached GitHub issues)
    ready_labels = set(normalized_ready_labels(cfg))
    human_only = set(normalized_label_names(cfg, "human_only_labels"))
    epic_labels = set(normalized_label_names(cfg, "epic_labels"))
    tracker_nums = _nit_tracker_numbers(cfg)
    active_or_done = in_flight_nums | open_pr_issues | merged_issues | tracker_nums
    next_ready: list[dict[str, Any]] = []

    backlog_src = resolve_backlog_source(repo_root, cfg)
    if backlog_src == "local":
        local_tickets = load_local_markdown_tickets(repo_root, cfg)
        open_nums = {int(t["number"]) for t in local_tickets if t.get("state") == "OPEN"}
        for tk in local_tickets:
            num = int(tk["number"])
            if tk.get("state") != "OPEN" or num in active_or_done:
                continue
            lbls = {str(x).strip().lower() for x in (tk.get("labels") or [])}
            if lbls & (human_only | epic_labels):
                continue
            if ready_labels and not (lbls & ready_labels):
                continue
            if any(b in open_nums for b in (tk.get("blocked_by") or [])):
                continue
            next_ready.append(
                {"number": num, "title": _clean_single_line(tk.get("title") or "", max_len=68)}
            )
    else:
        raw_issues = gh_cache.get("issues")
        if isinstance(raw_issues, dict):
            closed_or_merged = set(merged_issues)
            for rec in raw_issues.values():
                if not isinstance(rec, dict):
                    continue
                rnum = rec.get("number")
                if (
                    isinstance(rnum, int)
                    and not isinstance(rnum, bool)
                    and rnum > 0
                    and str(rec.get("state") or "").upper() != "OPEN"
                ):
                    closed_or_merged.add(rnum)
            for rec in sorted(
                (r for r in raw_issues.values() if isinstance(r, dict)),
                key=lambda r: int(r.get("number") or 0),
            ):
                num = rec.get("number")
                if (
                    not isinstance(num, int)
                    or isinstance(num, bool)
                    or num <= 0
                    or num in active_or_done
                ):
                    continue
                if str(rec.get("state") or "").upper() != "OPEN":
                    continue
                lbls = {str(x).strip().lower() for x in (rec.get("labels") or [])}
                if lbls & (human_only | epic_labels):
                    continue
                if ready_labels and not (lbls & ready_labels):
                    continue
                blockers: set[int] = set(extract_text_blockers(str(rec.get("body") or "")))
                for bkey in (
                    "native_open_blockers",
                    "text_open_blockers",
                    "open_blockers",
                    "blocked_by",
                ):
                    raw_blks = rec.get(bkey)
                    if isinstance(raw_blks, list):
                        for bval in raw_blks:
                            if isinstance(bval, int) and not isinstance(bval, bool) and bval > 0:
                                blockers.add(bval)
                blockers.discard(num)
                if any(b not in closed_or_merged for b in blockers):
                    continue
                next_ready.append(
                    {"number": num, "title": _clean_single_line(rec.get("title") or "", max_len=68)}
                )

    return {
        "merged": merged_list,
        "open_prs": open_prs,
        "in_flight_tickets": in_flight,
        "file_locks": sorted_locks,
        "kept_worktrees": kept_worktrees,
        "next_ready_tickets": next_ready,
        "coordinator_notes": {
            "decisions": [_clean_single_line(d, max_len=140) for d in decisions if d.strip()],
            "open_items": [_clean_single_line(o, max_len=140) for o in open_items if o.strip()],
            "owner_requests": [
                _clean_single_line(r, max_len=140) for r in owner_requests if r.strip()
            ],
        },
    }


def _format_section_items(sections: dict[str, Any]) -> list[tuple[str, list[str]]]:
    merged_lines = []
    for m in sections["merged"]:
        ref = f"PR #{m['pr']}" if m.get("pr") else ""
        iss = f"#{m['issue']}" if m.get("issue") else ""
        tag = f"{ref} ({iss})" if ref and iss else (ref or iss or "merged")
        title = f": {m['title']}" if m.get("title") else ""
        merged_lines.append(f"- {tag}{title}")

    pr_lines = []
    for p in sections["open_prs"]:
        kind = "Draft" if p["is_draft"] else "Ready"
        extra = f" ({p['detail']})" if p.get("detail") else ""
        pr_lines.append(
            f"- PR #{p['number']} [{kind}] `{p['head_branch']}` — {p['wait_state']}{extra}"
        )

    flight_lines = []
    for t in sections["in_flight_tickets"]:
        pr_part = f" (PR #{t['pr']})" if t.get("pr") else ""
        flight_lines.append(f"- #{t['issue']}{pr_part}: {t['gate']}")

    lock_lines = [
        f"- `{path}` ({', '.join(holders)})" for path, holders in sections["file_locks"].items()
    ]

    wt_lines = []
    for w in sections["kept_worktrees"]:
        lock_note = " [locked]" if w.get("locked") else ""
        wt_lines.append(f"- `{w['name']}` (`{w['branch']}` @ `{w['head']}`){lock_note}")

    ready_lines = [f"- #{t['number']}: {t['title']}" for t in sections["next_ready_tickets"]]

    return [
        ("## Merged Work", merged_lines),
        ("## Open PRs", pr_lines),
        ("## In-Flight Tickets", flight_lines),
        ("## File Locks", lock_lines),
        ("## Kept Worktrees", wt_lines),
        ("## Next Ready Tickets", ready_lines),
    ]


def _render_handoff_markdown(
    remote: RemoteRepoInfo,
    written_at: str,
    wave: int | None,
    sections: dict[str, Any],
) -> str:
    """Render wave handoff markdown guaranteed strictly < 100 lines (<= 99 lines)."""
    title = f"# Wave Handoff (Wave {wave})" if wave is not None else "# Wave Handoff"
    header_lines = [
        title,
        f"Repo: `{remote.repo_slug}` | Written: `{written_at}`",
        "Verify against live `prs`, `backlog`, and `worktrees`; live state wins on mismatch.",
    ]

    notes = sections["coordinator_notes"]
    note_lines = ["## Coordinator Notes"]
    for label, key, placeholder in (
        ("Decisions", "decisions", "(none recorded — fill in before ending wave)"),
        ("Open items", "open_items", "(none recorded)"),
        ("Owner requests outside tickets", "owner_requests", "(none recorded)"),
    ):
        vals = list(notes.get(key) or [])
        if not vals:
            note_lines.append(f"- {label}: {placeholder}")
        elif len(vals) == 1:
            note_lines.append(f"- {label}: {vals[0]}")
        else:
            note_lines.append(f"- {label}:")
            for item in vals[:4]:
                note_lines.append(f"  - {item}")
            if len(vals) > 4:
                note_lines.append(f"  - ... (+{len(vals) - 4} more)")

    data_sections = _format_section_items(sections)
    # Fixed overhead: header + blank lines + 6 section headings + coordinator notes block.
    fixed_lines = len(header_lines) + len(note_lines) + len(data_sections) * 2 + 1
    item_budget = max(len(data_sections), WAVE_HANDOFF_MAX_LINES - fixed_lines)

    # Allocate item lines fairly across the 6 data sections (at least 1 line each).
    needs = [max(1, len(items)) for _, items in data_sections]
    alloc = [1] * len(data_sections)
    remaining = max(0, item_budget - sum(alloc))
    while remaining > 0:
        progressed = False
        for i, need in enumerate(needs):
            if alloc[i] < need and remaining > 0:
                alloc[i] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break

    lines = list(header_lines)
    for (heading, items), cap in zip(data_sections, alloc, strict=True):
        lines.append("")
        lines.append(heading)
        if not items:
            lines.append("- (none)")
        elif len(items) <= cap:
            lines.extend(items)
        elif cap <= 1:
            lines.append(f"- {len(items)} item(s) — see live CLI output (+{len(items)} more)")
        else:
            shown = cap - 1
            lines.extend(items[:shown])
            lines.append(f"- ... (+{len(items) - shown} more)")

    lines.append("")
    lines.extend(note_lines)
    if len(lines) > WAVE_HANDOFF_MAX_LINES:
        lines = lines[: WAVE_HANDOFF_MAX_LINES - 1] + ["- ... (truncated to stay under 100 lines)"]
    return "\n".join(lines) + "\n"


def _summary_line(sections: dict[str, Any]) -> str:
    return (
        f"merged={len(sections['merged'])}, "
        f"open_prs={len(sections['open_prs'])}, "
        f"in_flight={len(sections['in_flight_tickets'])}, "
        f"locks={len(sections['file_locks'])}, "
        f"worktrees={len(sections['kept_worktrees'])}, "
        f"ready={len(sections['next_ready_tickets'])}"
    )


def _build_resume_prompt(
    repo_root: Path,
    remote: RemoteRepoInfo,
    wave: int | None,
) -> str:
    cli_path = (SCRIPT_DIR / "coord_cli.py").resolve()
    skill_md_path = (SCRIPT_DIR.parent / "SKILL.md").resolve()
    cli_q = shlex.quote(str(cli_path))
    repo_q = shlex.quote(str(repo_root))
    next_wave = f"Wave {wave + 1}" if wave is not None else "the next wave"
    return (
        f"You are the Coordinator for this repo (`{remote.repo_slug}` at `{repo_root}`), "
        f"picking up {next_wave}. "
        f"First read `{skill_md_path}` in full, then read the unread handoff note via "
        f"`python3 {cli_q} --repo-dir {repo_q} wave-handoff --read` "
        f"(and `python3 {cli_q} --repo-dir {repo_q} info --json`), then check live state "
        "with `prs`, `backlog`, and `worktrees --skip-sizes` (trusting live state on any "
        f"mismatch). In your first message, state that you are picking up {next_wave}, "
        "then dispatch the wave."
    )


def _launch_next_wave(
    repo_root: Path,
    remote: RemoteRepoInfo,
    note_path: Path,
    resume_prompt: str,
    *,
    wave: int | None = None,
    model: str = "",
) -> dict[str, Any]:
    clean_model = model.strip()
    model_omitted = not clean_model
    agentapi_bin = cli_attr("_resolve_agentapi_bin", _resolve_agentapi_bin)()
    fallback_line = (
        f"Wave handoff saved ({note_path.name}); host cannot open a new conversation, "
        "continuing next wave in this conversation."
    )
    if not agentapi_bin:
        return {
            "launched": False,
            "conversation_id": "",
            "model": clean_model or None,
            "model_omitted": model_omitted,
            "fallback": "continue_in_place",
            "status_line": fallback_line,
            "error": None,
        }

    next_label = f"Wave {wave + 1}" if wave is not None else "Next Wave"
    cmd_args = [agentapi_bin, "new-conversation"]
    if clean_model:
        cmd_args.append(f"--model={clean_model}")
    cmd_args.append(f"--title=Swarm Coordinator · {remote.repo_slug} ({next_label})")
    cmd_args.append(resume_prompt)

    try:
        proc = cli_attr("_exec_agentapi", _exec_agentapi)(cmd_args)
    except subprocess.TimeoutExpired as exc:
        return {
            "launched": False,
            "timed_out": True,
            "already_launched": False,
            "conversation_id": "",
            "model": clean_model or None,
            "model_omitted": model_omitted,
            "fallback": "check_before_continuing",
            "status_line": (
                f"Wave handoff launch timed out ({note_path.name}); "
                "the new conversation may have started, check before continuing."
            ),
            "error": str(exc),
        }
    except (OSError, subprocess.SubprocessError) as exc:
        err_msg = str(exc)
        return {
            "launched": False,
            "timed_out": False,
            "already_launched": False,
            "conversation_id": "",
            "model": clean_model or None,
            "model_omitted": model_omitted,
            "fallback": "continue_in_place",
            "status_line": (
                f"Wave handoff saved ({note_path.name}); conversation launch failed, "
                "continuing next wave in this conversation."
            ),
            "error": err_msg,
        }
    parsed = _extract_trailing_json(proc.stdout)
    if proc.returncode != 0 or parsed.get("error"):
        err_msg = str(parsed.get("error") or proc.stderr.strip() or proc.stdout.strip())
        return {
            "launched": False,
            "timed_out": False,
            "already_launched": False,
            "conversation_id": "",
            "model": clean_model or None,
            "model_omitted": model_omitted,
            "fallback": "continue_in_place",
            "status_line": (
                f"Wave handoff saved ({note_path.name}); conversation launch failed, "
                "continuing next wave in this conversation."
            ),
            "error": err_msg,
        }
    resp_obj = parsed.get("response") if isinstance(parsed.get("response"), dict) else {}
    new_conv = resp_obj.get("newConversation") or resp_obj.get("new_conversation") or {}
    conv_id = str(new_conv.get("conversationId") or new_conv.get("conversation_id") or "").strip()
    if clean_model:
        status_line = (
            f"Launched fresh coordinator conversation ({conv_id or 'started'}) "
            f"with model {clean_model}."
        )
    else:
        status_line = (
            f"Launched fresh coordinator conversation ({conv_id or 'started'}); "
            "--model was omitted (current model unknown)."
        )
    return {
        "launched": True,
        "timed_out": False,
        "already_launched": False,
        "conversation_id": conv_id,
        "model": clean_model or None,
        "model_omitted": model_omitted,
        "fallback": None,
        "status_line": status_line,
        "error": None,
    }


def _record_launch_outcome(
    state_path: Path,
    *,
    content_sha: str,
    launch_res: dict[str, Any],
) -> None:
    """Persist launched conversation ID or timeout stamp without marking the note read."""
    if not launch_res.get("launched") and not launch_res.get("timed_out"):
        return
    now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
    with _dedicated_file_lock(state_path):
        existing, _ = _read_json_strict(state_path)
        doc = dict(existing) if isinstance(existing, dict) else {}
        doc.setdefault("content_sha256", content_sha)
        if launch_res.get("launched"):
            doc["launched_at"] = now_iso
            doc["launched_conversation_id"] = str(launch_res.get("conversation_id") or "")
            doc["launched_sha256"] = content_sha
            doc["launch_timed_out_at"] = None
            doc["launch_timed_out_sha256"] = ""
            launch_res["launched_at"] = now_iso
        elif launch_res.get("timed_out"):
            doc["launch_timed_out_at"] = now_iso
            doc["launch_timed_out_sha256"] = content_sha
        _atomic_write_text(state_path, json.dumps(doc, indent=2) + "\n")


def _emit_hold_response(
    holds: list[dict[str, str]],
    *,
    as_json: bool,
    attempted_launch: bool = False,
    together: bool = False,
) -> int:
    hold_names = ", ".join(sorted({h["condition"] for h in holds}))
    guidance = (
        f"Clear any hold you can ({hold_names}); if you cannot clear it yourself, "
        "carry on with the next wave in this conversation and name the hold in one line."
    )
    payload: dict[str, Any] = {
        "written": False,
        "held": True,
        "holds": holds,
        "guidance": guidance,
        "status_line": (
            f"Wave handoff held ({hold_names}); clear what you can, or carry on with the "
            "next wave in this conversation and name the hold in one line."
        ),
    }
    if together:
        guidance = (
            "Finish joint review and write a current handoff before starting the next wave."
            if any(h["condition"] == "joint_review_pending" for h in holds)
            else "Clear what you can and confirm a clean joint review before continuing in place."
        )
        payload.update(
            guidance=guidance, status_line=f"Wave handoff held ({hold_names}). {guidance}"
        )
    if attempted_launch:
        payload["launched"] = False
    if as_json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Wave handoff HELD ({len(holds)} blocking condition(s)):")
        for h in holds:
            print(f"  - {h['condition']}: {h['detail']}")
        print(guidance)
    return 1


def _cmd_wave_handoff_read(args: argparse.Namespace, repo_root: Path) -> int:
    status = inspect_wave_handoff_status(repo_root)
    note_path, state_path = wave_handoff_paths(repo_root, ensure_dir=False)
    if not status["present"]:
        payload = {
            "exists": False,
            "unread_before_read": False,
            "unread": False,
            "marked_read": False,
            "path": None,
            "written_at": None,
            "read_at": None,
            "line_count": 0,
            "content": "",
            "data": None,
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print("No wave handoff note found.")
        return 0

    try:
        content = note_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        err = f"Failed to read {note_path}: {exc}"
        if args.json:
            print(json.dumps({"exists": True, "error": err, "unread": True}, indent=2))
        else:
            print(err, file=sys.stderr)
        return 1

    content_sha = _sha256_text(content)
    unread_before = bool(status["unread"])
    existing_state, _ = _read_json_strict(state_path)
    state_obj: dict[str, Any] = dict(existing_state) if isinstance(existing_state, dict) else {}
    marked_read = False
    read_at: str | None = (
        state_obj.get("read_at") if isinstance(state_obj.get("read_at"), str) else None
    )

    if not _view_only():
        now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
        with _dedicated_file_lock(state_path):
            fresh_state, _ = _read_json_strict(state_path)
            doc = dict(fresh_state) if isinstance(fresh_state, dict) else {}
            doc["content_sha256"] = content_sha
            doc["read_sha256"] = content_sha
            doc["read_at"] = now_iso
            doc.setdefault("line_count", len(content.splitlines()))
            _atomic_write_text(state_path, json.dumps(doc, indent=2) + "\n")
            read_at = now_iso
            marked_read = True
            state_obj = doc

    unread_after = False if marked_read else unread_before
    payload = {
        "exists": True,
        "unread_before_read": unread_before,
        "unread": unread_after,
        "marked_read": marked_read,
        "path": str(note_path),
        "written_at": state_obj.get("written_at"),
        "read_at": read_at if not unread_after else None,
        "line_count": len(content.splitlines()),
        "content": content,
        "data": state_obj.get("sections"),
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(content, end="" if content.endswith("\n") else "\n")
    return 0


def cmd_wave_handoff(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    do_write = bool(getattr(args, "write", False))
    do_launch = bool(getattr(args, "launch", False))
    do_read = bool(getattr(args, "read", False))

    if do_read and (do_write or do_launch):
        msg = "wave-handoff: --read cannot be combined with --write or --launch."
        if args.json:
            print(json.dumps({"error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 2

    if not do_write and not do_launch:
        return _cmd_wave_handoff_read(args, repo_root)

    if (do_write or do_launch) and _view_only():
        msg = "wave-handoff --write/--launch is disabled when COORD_VIEW_ONLY=1."
        if args.json:
            print(
                json.dumps(
                    {"written": False, "launched": False, "held": False, "error": msg},
                    indent=2,
                )
            )
        else:
            print(msg, file=sys.stderr)
        return 1

    together = resolve_overlapping_tickets(cfg) == "together"
    wave_arg = getattr(args, "wave", None)
    issues = getattr(args, "issue", None)
    holds, wt_entries, transitions, gh_cache = evaluate_handoff_holds(
        repo_root,
        owner_question_pending=bool(getattr(args, "owner_question_pending", False)),
        merge_in_progress=bool(getattr(args, "merge_in_progress", False)),
    )
    if holds:
        return _emit_hold_response(
            holds,
            as_json=args.json,
            attempted_launch=do_launch,
            together=together and not (issues and len(set(issues)) == 1),
        )

    def hold_joint(exc: JointReviewError) -> int:
        return _emit_hold_response(
            [{"condition": "joint_review_pending", "detail": str(exc)}],
            as_json=args.json,
            attempted_launch=do_launch,
            together=True,
        )

    def current_joint(wave: int | None, tickets: list[int] | None) -> dict[str, Any]:
        return require_joint_review(repo_root, joint_review_target(repo_root, cfg, wave, tickets))

    agentapi_avail = bool(cli_attr("_resolve_agentapi_bin", _resolve_agentapi_bin)())
    resume_prompt = _build_resume_prompt(repo_root, remote, wave_arg)

    if do_write:
        joint = None
        if together:
            try:
                joint = current_joint(wave_arg, issues)
            except JointReviewError as exc:
                return hold_joint(exc)
        written_at = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
        sections = _collect_handoff_sections(
            repo_root,
            cfg,
            wt_entries,
            transitions,
            gh_cache,
            decisions=list(getattr(args, "decision", None) or []),
            open_items=list(getattr(args, "open_item", None) or []),
            owner_requests=list(getattr(args, "owner_request", None) or []),
        )
        markdown = _render_handoff_markdown(remote, written_at, wave_arg, sections)
        note_path, state_path = wave_handoff_paths(repo_root, ensure_dir=True)
        content_sha = _sha256_text(markdown)
        line_count = len(markdown.splitlines())
        summary = _summary_line(sections)
        state_doc = {
            "written_at": written_at,
            "wave": wave_arg,
            "content_sha256": content_sha,
            "read_sha256": "",
            "read_at": None,
            "launched_at": None,
            "launched_conversation_id": "",
            "launched_sha256": "",
            "launch_timed_out_at": None,
            "launch_timed_out_sha256": "",
            "line_count": line_count,
            "summary": summary,
            "resume_prompt": resume_prompt,
            "sections": sections,
        }
        if joint is not None:
            state_doc["joint_review"] = joint
        with _dedicated_file_lock(state_path):
            _atomic_write_text(note_path, markdown)
            _atomic_write_text(state_path, json.dumps(state_doc, indent=2) + "\n")

        payload: dict[str, Any] = {
            "written": True,
            "held": False,
            "holds": [],
            "path": str(note_path),
            "written_at": written_at,
            "wave": wave_arg,
            "line_count": line_count,
            "unread": True,
            "summary": summary,
            "agentapi_available": agentapi_avail,
            "resume_prompt": resume_prompt,
            "sections": sections,
        }
        exit_code = 0
        if do_launch:
            if together:
                try:
                    if current_joint(wave_arg, issues) != joint:
                        raise JointReviewError("Joint review changed; write a new handoff first.")
                except JointReviewError as exc:
                    return hold_joint(exc)
            launch_res = _launch_next_wave(
                repo_root,
                remote,
                note_path,
                resume_prompt,
                wave=wave_arg,
                model=str(getattr(args, "model", "") or ""),
            )
            _record_launch_outcome(state_path, content_sha=content_sha, launch_res=launch_res)
            payload.update(launch_res)
            if launch_res.get("timed_out"):
                exit_code = 1
        if args.json:
            print(json.dumps(payload, indent=2))
        elif do_launch:
            print(payload["status_line"])
        else:
            print(f"Wrote wave handoff note to {note_path} ({line_count} lines; {summary}).")
        return exit_code

    # --launch only (after worker teardown): note must exist first.
    note_path, state_path = wave_handoff_paths(repo_root, ensure_dir=False)
    if not note_path.is_file():
        msg = (
            f"No wave handoff note found at {note_path}. "
            "Run `coord_cli.py wave-handoff --write` first."
        )
        if args.json:
            print(json.dumps({"launched": False, "held": False, "error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 1

    try:
        note_content = note_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        msg = f"Failed to read {note_path}: {exc}"
        if args.json:
            print(json.dumps({"launched": False, "held": False, "error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 1
    current_sha = _sha256_text(note_content)

    state_doc, state_err = _read_json_strict(state_path)
    if state_err:
        msg = f"Cannot verify prior launch state ({state_err}); refusing duplicate launch."
        if args.json:
            print(
                json.dumps(
                    {
                        "launched": False,
                        "already_launched": False,
                        "held": True,
                        "error": msg,
                        "status_line": msg,
                    },
                    indent=2,
                )
            )
        else:
            print(msg, file=sys.stderr)
        return 1

    if isinstance(state_doc, dict):
        if str(state_doc.get("launched_sha256") or "") == current_sha and (
            state_doc.get("launched_conversation_id") or state_doc.get("launched_at")
        ):
            prior_id = str(state_doc.get("launched_conversation_id") or "unknown")
            prior_at = str(state_doc.get("launched_at") or "")
            when_note = f" at {prior_at}" if prior_at else ""
            msg = (
                f"Wave handoff note was already launched in conversation {prior_id}"
                f"{when_note}; refusing duplicate launch. Write a new handoff note "
                "with `wave-handoff --write` first."
            )
            if args.json:
                print(
                    json.dumps(
                        {
                            "launched": False,
                            "already_launched": True,
                            "held": False,
                            "conversation_id": prior_id,
                            "launched_at": prior_at or None,
                            "error": msg,
                            "status_line": msg,
                        },
                        indent=2,
                    )
                )
            else:
                print(msg, file=sys.stderr)
            return 1
        if str(state_doc.get("launch_timed_out_sha256") or "") == current_sha:
            msg = (
                "Previous wave-handoff launch for this note timed out; "
                "the new conversation may have started, check before continuing "
                "or write a new handoff note with `wave-handoff --write`."
            )
            if args.json:
                print(
                    json.dumps(
                        {
                            "launched": False,
                            "already_launched": False,
                            "timed_out": True,
                            "held": False,
                            "fallback": "check_before_continuing",
                            "error": msg,
                            "status_line": msg,
                        },
                        indent=2,
                    )
                )
            else:
                print(msg, file=sys.stderr)
            return 1

    saved_wave = (
        state_doc.get("wave")
        if isinstance(state_doc, dict) and isinstance(state_doc.get("wave"), int)
        else wave_arg
    )
    if together:
        saved_joint = state_doc.get("joint_review") if isinstance(state_doc, dict) else None
        try:
            if not isinstance(saved_joint, dict):
                raise JointReviewError("Write a new handoff after joint review is clean.")
            if wave_arg is not None and wave_arg != saved_wave:
                raise JointReviewError("The requested wave does not match the saved handoff.")
            if issues is not None and sorted(set(issues)) != saved_joint.get("issues"):
                raise JointReviewError("The requested ticket set does not match the saved handoff.")
            if current_joint(saved_wave, saved_joint.get("issues")) != saved_joint:
                raise JointReviewError("Joint review changed; write a new handoff first.")
        except JointReviewError as exc:
            return hold_joint(exc)

    effective_prompt = (
        str(state_doc.get("resume_prompt"))
        if isinstance(state_doc, dict) and isinstance(state_doc.get("resume_prompt"), str)
        else _build_resume_prompt(repo_root, remote, saved_wave)
    )
    launch_res = _launch_next_wave(
        repo_root,
        remote,
        note_path,
        effective_prompt,
        wave=saved_wave,
        model=str(getattr(args, "model", "") or ""),
    )
    _record_launch_outcome(state_path, content_sha=current_sha, launch_res=launch_res)
    out = {
        "held": False,
        "holds": [],
        "path": str(note_path),
        "agentapi_available": agentapi_avail,
        "resume_prompt": effective_prompt,
        **launch_res,
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        print(out["status_line"])
    return 1 if launch_res.get("timed_out") else 0
