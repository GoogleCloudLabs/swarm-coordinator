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

"""Bounded, non-blocking operational telemetry written apart from transitions.jsonl.

Records live in `.agents/coordinator/runtime/telemetry.jsonl`. No gate or merge check
reads this file. Lock acquisition uses non-blocking `fcntl.LOCK_EX | fcntl.LOCK_NB`
within a short bounded deadline so contended or slow storage never stalls delivery.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import json
import os
import re
import sys
import time
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    _utc_now,
    _view_only,
    read_gh_meta_cache,
)
from coord_lib.transitions import (
    _atomic_write_text,
    _file_needs_leading_newline,
    _runtime_dir_path,
)

TELEMETRY_FILENAME = "telemetry.jsonl"
TELEMETRY_STATE_FILENAME = "telemetry_state.json"
TELEMETRY_SCHEMA_VERSION = 1
TELEMETRY_MAX_BYTES = 2 * 1024 * 1024
TELEMETRY_MAX_ROTATIONS = 3
TELEMETRY_MAX_DEDUP_KEYS = 512
TELEMETRY_DEFAULT_LOCK_TIMEOUT_S = 0.05
TELEMETRY_LOCK_POLL_INTERVAL_S = 0.002
_MIN_HEAD_PREFIX_LEN = 7

EVIDENCE_CLASSES: tuple[str, ...] = ("observed", "inferred", "agent_reported")
TELEMETRY_KINDS: tuple[str, ...] = (
    "WORKSPACE_READY",
    "WORKSPACE_PRUNED",
    "CI_CHECKS_SNAPSHOT",
    "LOCK_RELEASED",
    "CAPACITY_SNAPSHOT",
    "DEPENDENCY_SNAPSHOT",
    "DEPENDENCY_REFS",
    "DISPATCH_DECISION",
    "LOCK_ACQUIRED",
    "PREVIEW_MERGED",
    "CONFLICT_DETECTED",
    "REBASE_START",
    "REBASE_DONE",
)

_BRANCH_ISSUE_RE = re.compile(r"(?:^|/)(?:feat|fix|chore|docs|refactor|test)/(\d+)(?:[-/]|$)")
_LOCK_CONTENDED_ERRNOS = frozenset({errno.EACCES, errno.EAGAIN})


def _telemetry_write_allowed(repo_root: Path) -> tuple[bool, str]:
    if _view_only():
        return False, "view_only"
    plugin_checkout_root = SCRIPT_DIR.parents[2].resolve()
    if (
        repo_root.resolve() == plugin_checkout_root
        and not (repo_root / ".agents" / "coordinator").exists()
    ):
        return False, "uninitialized_plugin_checkout"
    return True, ""


def telemetry_file_path(
    repo_root: Path, explicit_path: str | Path | None = None, *, ensure_dir: bool = False
) -> Path:
    if explicit_path is not None:
        return Path(explicit_path).expanduser().resolve()
    if ensure_dir:
        return _runtime_dir_path(repo_root) / TELEMETRY_FILENAME
    return (repo_root / DEFAULT_RUNTIME_REL / TELEMETRY_FILENAME).resolve()


def telemetry_state_path(telemetry_path: Path) -> Path:
    return telemetry_path.with_name(TELEMETRY_STATE_FILENAME)


def _rotated_path(telemetry_path: Path, index: int) -> Path:
    stem = telemetry_path.stem
    suffix = telemetry_path.suffix or ".jsonl"
    return telemetry_path.with_name(f"{stem}.{index}{suffix}")


@contextlib.contextmanager
def _try_telemetry_lock(target_path: Path, *, timeout_s: float) -> Iterator[bool]:
    """Try to acquire an exclusive flock within `timeout_s` without blocking indefinitely."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = target_path.with_name(f"{target_path.name}.lock")
    wait_s = max(0.0, float(timeout_s))
    deadline = time.monotonic() + wait_s
    acquired = False
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        while True:
            try:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except BlockingIOError:
                pass
            except OSError as exc:
                if exc.errno not in _LOCK_CONTENDED_ERRNOS:
                    raise
            remaining = deadline - time.monotonic()
            if remaining <= 0.0:
                break
            time.sleep(min(TELEMETRY_LOCK_POLL_INTERVAL_S, remaining))
        try:
            yield acquired
        finally:
            if acquired:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def _rotate_if_needed(
    telemetry_path: Path,
    incoming_bytes: int,
    *,
    max_bytes: int,
    max_rotations: int,
) -> None:
    if max_bytes <= 0 or not telemetry_path.is_file():
        return
    if telemetry_path.stat().st_size + incoming_bytes <= max_bytes:
        return
    keep = max(0, int(max_rotations))
    if keep == 0:
        telemetry_path.unlink(missing_ok=True)
        return
    oldest = _rotated_path(telemetry_path, keep)
    oldest.unlink(missing_ok=True)
    for idx in range(keep - 1, 0, -1):
        src = _rotated_path(telemetry_path, idx)
        if src.exists():
            os.replace(src, _rotated_path(telemetry_path, idx + 1))
    os.replace(telemetry_path, _rotated_path(telemetry_path, 1))


def _read_dedup_keys(state_path: Path) -> list[str]:
    if not state_path.is_file():
        return []
    try:
        parsed = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return []
    if not isinstance(parsed, dict):
        return []
    raw_keys = parsed.get("idempotency_keys")
    if not isinstance(raw_keys, list):
        return []
    return [str(k) for k in raw_keys if isinstance(k, str) and k]


def _write_dedup_keys(state_path: Path, keys: list[str], *, max_keys: int) -> None:
    limit = max(0, int(max_keys))
    trimmed = keys[-limit:] if limit > 0 else []
    payload = {"schema_version": TELEMETRY_SCHEMA_VERSION, "idempotency_keys": trimmed}
    _atomic_write_text(state_path, json.dumps(payload, separators=(",", ":")) + "\n")


def append_telemetry_event(
    repo_root: Path,
    kind: str,
    *,
    evidence_class: str,
    issue: int | None = None,
    pr: int | None = None,
    wave: int | None = None,
    agent: str = "coord_cli",
    payload: dict[str, Any] | None = None,
    idempotency_key: str | None = None,
    correlation_id: str | None = None,
    telemetry_path: str | Path | None = None,
    lock_timeout_s: float = TELEMETRY_DEFAULT_LOCK_TIMEOUT_S,
    max_bytes: int = TELEMETRY_MAX_BYTES,
    max_rotations: int = TELEMETRY_MAX_ROTATIONS,
    max_dedup_keys: int = TELEMETRY_MAX_DEDUP_KEYS,
) -> dict[str, Any]:
    """Append one compact UTC JSONL telemetry record using bounded non-blocking locking."""
    if kind not in TELEMETRY_KINDS:
        raise ValueError(f"Unknown telemetry kind: {kind!r}")
    if evidence_class not in EVIDENCE_CLASSES:
        raise ValueError(f"Unknown evidence_class: {evidence_class!r}")

    if telemetry_path is not None:
        if _view_only():
            return {"written": False, "skipped": True, "reason": "view_only"}
        t_path = telemetry_file_path(repo_root, telemetry_path)
    else:
        allowed, skip_reason = _telemetry_write_allowed(repo_root)
        if not allowed:
            return {"written": False, "skipped": True, "reason": skip_reason}
        t_path = telemetry_file_path(repo_root, ensure_dir=True)

    norm_key = str(idempotency_key).strip() if idempotency_key else None
    norm_corr = str(correlation_id).strip() if correlation_id else None
    ts_str = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
    record: dict[str, Any] = {
        "schema_version": TELEMETRY_SCHEMA_VERSION,
        "event_id": uuid.uuid4().hex,
        "idempotency_key": norm_key,
        "correlation_id": norm_corr,
        "ts": ts_str,
        "kind": kind,
        "evidence_class": evidence_class,
        "issue": int(issue) if issue is not None else None,
        "pr": int(pr) if pr is not None else None,
        "wave": int(wave) if wave is not None else None,
        "agent": str(agent or "coord_cli"),
        "payload": dict(payload) if isinstance(payload, dict) else {},
    }
    encoded = json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n"
    encoded_bytes = encoded.encode("utf-8")
    s_path = telemetry_state_path(t_path)

    with _try_telemetry_lock(t_path, timeout_s=lock_timeout_s) as acquired:
        if not acquired:
            return {"written": False, "dropped": True, "reason": "lock_timeout"}
        keys = _read_dedup_keys(s_path) if norm_key else []
        if norm_key and norm_key in keys:
            return {"written": False, "duplicate": True, "idempotency_key": norm_key}
        _rotate_if_needed(
            t_path,
            len(encoded_bytes),
            max_bytes=max_bytes,
            max_rotations=max_rotations,
        )
        prefix = "\n" if _file_needs_leading_newline(t_path) else ""
        with t_path.open("a", encoding="utf-8") as fh:
            if prefix:
                fh.write(prefix)
            fh.write(encoded)
            fh.flush()
        if norm_key:
            keys.append(norm_key)
            _write_dedup_keys(s_path, keys, max_keys=max_dedup_keys)
    return {"written": True, "record": record}


def emit_telemetry_best_effort(
    repo_root: Path,
    kind: str,
    *,
    evidence_class: str,
    **kwargs: Any,
) -> dict[str, Any] | None:
    """Append telemetry without ever raising or altering a caller's outcome."""
    try:
        return cli_attr("append_telemetry_event", append_telemetry_event)(
            repo_root, kind, evidence_class=evidence_class, **kwargs
        )
    except Exception as exc:  # noqa: BLE001 - telemetry must never block delivery
        print(f"warning: telemetry write failed ({kind}): {exc}", file=sys.stderr)
        return None


def read_telemetry_events(
    repo_root: Path,
    *,
    include_rotated: bool = True,
    telemetry_path: str | Path | None = None,
    max_rotations: int = TELEMETRY_MAX_ROTATIONS,
) -> tuple[list[dict[str, Any]], int]:
    """Read telemetry events oldest-first, skipping blank or malformed lines."""
    t_path = telemetry_file_path(repo_root, telemetry_path, ensure_dir=False)
    paths: list[Path] = []
    if include_rotated:
        for idx in range(max(0, int(max_rotations)), 0, -1):
            rot = _rotated_path(t_path, idx)
            if rot.is_file():
                paths.append(rot)
    if t_path.is_file():
        paths.append(t_path)

    events: list[dict[str, Any]] = []
    skipped = 0
    for path in paths:
        try:
            raw_text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in raw_text.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped)
            except (ValueError, json.JSONDecodeError):
                skipped += 1
                continue
            if isinstance(obj, dict):
                events.append(obj)
            else:
                skipped += 1
    return events, skipped


def _issue_from_branch(branch: str | None) -> int | None:
    if not branch:
        return None
    match = _BRANCH_ISSUE_RE.search(str(branch).strip())
    if not match:
        return None
    return int(match.group(1))


def _cached_open_pr_with_meta(
    repo_root: Path, pr_num: int | None
) -> tuple[dict[str, Any] | None, str | None]:
    if not pr_num or pr_num <= 0:
        return None, None
    try:
        cache = read_gh_meta_cache(repo_root)
    except Exception:  # noqa: BLE001 - cache failure falls back to unknown
        return None, None
    raw_ts = cache.get("last_good_sync_utc") if isinstance(cache, dict) else None
    cache_ts = str(raw_ts).strip() or None if isinstance(raw_ts, str) else None
    for item in (cache.get("open_prs") or []) if isinstance(cache, dict) else []:
        if not isinstance(item, dict):
            continue
        raw_num = item.get("number")
        if isinstance(raw_num, bool):
            continue
        try:
            item_num = int(raw_num or 0)
        except (TypeError, ValueError):
            continue
        if item_num == int(pr_num):
            return item, cache_ts
    return None, cache_ts


def _cached_open_pr(repo_root: Path, pr_num: int | None) -> dict[str, Any] | None:
    return _cached_open_pr_with_meta(repo_root, pr_num)[0]


def record_workspace_ready(
    repo_root: Path, payload: dict[str, Any], started_monotonic: float
) -> dict[str, Any] | None:
    """Best-effort `WORKSPACE_READY` (observed) after `worktrees --create`."""
    branch = str(payload.get("branch") or "")
    head_oid = str(payload.get("head_oid") or payload.get("head") or "")
    if payload.get("existing"):
        action = "existing"
    elif payload.get("reset"):
        action = "reset"
    elif payload.get("resumed"):
        action = "resumed"
    else:
        action = "created"
    duration_ms = max(0, int(round((time.monotonic() - float(started_monotonic)) * 1000)))
    issue_val = payload.get("issue")
    issue_num = int(issue_val) if isinstance(issue_val, int) and issue_val > 0 else None
    return emit_telemetry_best_effort(
        repo_root,
        "WORKSPACE_READY",
        evidence_class="observed",
        issue=issue_num,
        idempotency_key=f"workspace_ready:{branch}:{head_oid}:{action}",
        payload={
            "branch": branch,
            "base_ref": str(payload.get("base_ref") or ""),
            "head_oid": head_oid,
            "action": action,
            "duration_ms": duration_ms,
        },
    )


def record_workspace_pruned(repo_root: Path, row: dict[str, Any]) -> None:
    """Best-effort `WORKSPACE_PRUNED` (observed cleanup) plus `LOCK_RELEASED` (inferred)."""
    branch = str(row.get("branch") or "")
    head_oid = str(row.get("head_oid") or row.get("head") or "")
    issue_num = _issue_from_branch(branch)
    # Worktree cleanup is an observed cleanup event, not an observed reservation release.
    first = emit_telemetry_best_effort(
        repo_root,
        "WORKSPACE_PRUNED",
        evidence_class="observed",
        issue=issue_num,
        idempotency_key=f"workspace_pruned:{branch}:{head_oid}",
        payload={
            "branch": branch or None,
            "head_oid": head_oid or None,
            "verdict": str(row.get("verdict") or ""),
        },
    )
    if isinstance(first, dict) and first.get("dropped"):
        return
    emit_telemetry_best_effort(
        repo_root,
        "LOCK_RELEASED",
        evidence_class="inferred",
        issue=issue_num,
        idempotency_key=f"lock_released:worktree_prune:{branch}:{head_oid}",
        payload={
            "source": "worktree_prune",
            "branch": branch or None,
            "head_oid": head_oid or None,
            "files": None,
        },
    )


def record_ci_checks_snapshot(
    repo_root: Path,
    *,
    pr_num: int | None,
    issue_num: int | None,
    head_oid: str,
    trigger_event: str,
    row: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Best-effort `CI_CHECKS_SNAPSHOT` (observed) with zero extra GitHub API calls."""
    if not pr_num or int(pr_num) <= 0:
        return None
    pr_int = int(pr_num)
    norm_head = str(head_oid or "").strip().lower()
    if isinstance(row, dict):
        source_row: dict[str, Any] | None = row
        row_source = "caller_row"
        cache_fetched_at: str | None = None
    else:
        source_row, cache_fetched_at = _cached_open_pr_with_meta(repo_root, pr_int)
        row_source = "gh_meta_cache" if isinstance(source_row, dict) else "none"
    row_head = (
        str(source_row.get("head_oid") or "").strip().lower()
        if isinstance(source_row, dict)
        else ""
    )
    checks: list[dict[str, Any]] | None = None
    fetch_gap = True
    fetch_gap_reason: str | None = None
    head_matches: bool | None = None
    if not norm_head:
        fetch_gap_reason = "missing_head_oid"
    elif not isinstance(source_row, dict):
        fetch_gap_reason = "missing_pr_row"
    elif not row_head:
        fetch_gap_reason = "missing_row_head_oid"
    elif min(len(norm_head), len(row_head)) < _MIN_HEAD_PREFIX_LEN:
        fetch_gap_reason = "ambiguous_head_prefix"
    elif not (row_head.startswith(norm_head) or norm_head.startswith(row_head)):
        head_matches = False
        fetch_gap_reason = "head_mismatch"
    else:
        head_matches = True
        raw_timings = source_row.get("check_run_timings")
        if source_row.get("checks_unknown") is not False:
            fetch_gap_reason = "checks_unknown"
        elif not isinstance(raw_timings, list):
            fetch_gap_reason = "missing_check_run_timings"
        else:
            checks = list(raw_timings)
            fetch_gap = False
    return emit_telemetry_best_effort(
        repo_root,
        "CI_CHECKS_SNAPSHOT",
        evidence_class="observed",
        issue=int(issue_num) if issue_num and int(issue_num) > 0 else None,
        pr=pr_int,
        idempotency_key=f"ci_checks:{pr_int}:{norm_head}:{trigger_event}",
        payload={
            "head_oid": norm_head or None,
            "row_head_oid": row_head or None,
            "head_matches": head_matches,
            "source": row_source,
            "cache_fetched_at": cache_fetched_at,
            "trigger_event": str(trigger_event),
            "fetch_gap": fetch_gap,
            "fetch_gap_reason": fetch_gap_reason,
            "checks": checks,
        },
    )


def record_transition_lock_released(
    repo_root: Path, record: dict[str, Any]
) -> dict[str, Any] | None:
    """Best-effort `LOCK_RELEASED` (inferred) on terminal/reopen gate transitions."""
    event = str(record.get("event") or "").upper()
    if event not in {"MERGED", "REOPENED"}:
        return None
    issue_val = record.get("issue")
    issue_num = int(issue_val) if isinstance(issue_val, int) and issue_val > 0 else None
    pr_val = record.get("pr")
    pr_num = int(pr_val) if isinstance(pr_val, int) and pr_val > 0 else None
    seq = record.get("seq")
    cached_pr = _cached_open_pr(repo_root, pr_num)
    raw_files = cached_pr.get("changed_files") if isinstance(cached_pr, dict) else None
    files = list(raw_files) if isinstance(raw_files, list) else None
    return emit_telemetry_best_effort(
        repo_root,
        "LOCK_RELEASED",
        evidence_class="inferred",
        issue=issue_num,
        pr=pr_num,
        idempotency_key=f"lock_released:{event}:{issue_num}:{pr_num}:{seq}",
        payload={
            "source": "transition",
            "trigger_event": event,
            "files": files,
        },
    )
