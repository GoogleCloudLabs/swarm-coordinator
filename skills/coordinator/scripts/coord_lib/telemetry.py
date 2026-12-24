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

import argparse
import contextlib
import errno
import fcntl
import json
import math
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
    DEFAULT_PRS_SNAPSHOT_TTL_SECONDS,
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    _configured_base_branch,
    _gh_meta_cache_paths,
    _resolve_max_parallel_gates_with_source,
    _resolve_recommended_wave_lanes_with_source,
    _runtime_context,
    _utc_now,
    _view_only,
    detect_host_capacity,
    parse_iso_timestamp,
    read_gh_meta_cache,
    resolve_backlog_source,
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
_STANDING_DAEMON_ROLES: frozenset[str] = frozenset({"coordinator", "pr-mgr", "pr_mgr", "monitor"})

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

TELEMETRY_ACTIONS: tuple[str, ...] = (
    "dispatch",
    "lock-acquired",
    "lock-released",
    "preview-merged",
    "conflict",
    "rebase-start",
    "rebase-done",
)
TELEMETRY_LOCK_MODES: tuple[str, ...] = ("exclusive", "settled_depth1", "optimistic")
TELEMETRY_CONFLICT_CONTEXTS: tuple[str, ...] = ("rebase", "merge", "preview")
TELEMETRY_REBASE_OUTCOMES: tuple[str, ...] = ("clean", "conflict", "aborted")
_MAX_DEPENDENCY_SNAPSHOT_ISSUES = 200
_BRANCH_ISSUE_RE = re.compile(r"(?:^|/)(?:feat|fix|chore|docs|refactor|test)/(\d+)(?:[-/]|$)")
_LOCK_CONTENDED_ERRNOS = frozenset({errno.EACCES, errno.EAGAIN})
GATE_COMMAND_SOURCES: frozenset[str] = frozenset({"default", "scoped", "override", "unknown"})
_UNKNOWN_MODEL_VALUES: frozenset[str] = frozenset(
    {"", "inherit", "auto", "default", "unknown", "none", "null", "other"}
)
_MODEL_PLACEHOLDER_RE = re.compile(r"^model_placeholder_", re.IGNORECASE)
_VENDOR_TOKEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Claude", re.compile(r"(?:^|[^a-z0-9])(?:claude|anthropic)(?:[^a-z0-9]|$)", re.IGNORECASE)),
    ("Gemini", re.compile(r"(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)", re.IGNORECASE)),
    (
        "OpenAI",
        re.compile(
            r"(?:^|[^a-z0-9])(?:openai|gpt)(?:[^a-z0-9]|$)|^(?:openai/)?o[134](?:[-_.]|$)",
            re.IGNORECASE,
        ),
    ),
)


def _positive_int_or_none(raw: Any) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    return val if val > 0 else None


def _parse_non_negative_seconds(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    if not math.isfinite(val) or val < 0.0:
        return None
    return round(val, 2)


def classify_gate_command_source(
    *,
    cli_gate_command: str | None,
    scoped_gate_pattern: str | None,
    gate_cmd: str | None,
    configured_gate_command: str | None,
    skipped: bool = False,
) -> str:
    """Classify the verification command source without storing command text, args, or env."""
    if skipped:
        return "unknown"
    raw_cli = str(cli_gate_command) if cli_gate_command is not None else ""
    if raw_cli:
        return "override" if raw_cli.strip() else "unknown"
    if str(scoped_gate_pattern or "").strip() and str(gate_cmd or "").strip():
        return "scoped"
    if str(gate_cmd or "").strip() and str(configured_gate_command or "").strip():
        return "default"
    return "unknown"


def build_gate_receipt_row(
    *,
    ts: str,
    issue: int,
    head_oid: str,
    passed: bool,
    duration_seconds: float,
    gate_cmd_seconds: float,
    path_gates_seconds: float,
    queue_wait_seconds: float,
    gate_command_source: str,
    scoped_gate_pattern: str | None,
    changed_files: list[str],
    timed_out: bool,
    timeout_seconds: int,
    extra_fields: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build one append-only gate_receipts.jsonl record with source category and queue wait."""
    norm_source = gate_command_source if gate_command_source in GATE_COMMAND_SOURCES else "unknown"
    wait_val = _parse_non_negative_seconds(queue_wait_seconds)
    row: dict[str, Any] = {
        "ts": ts,
        "issue": int(issue),
        "head_oid": head_oid,
        "passed": bool(passed),
        "duration_seconds": duration_seconds,
        "gate_cmd_seconds": gate_cmd_seconds,
        "path_gates_seconds": path_gates_seconds,
        "queue_wait_seconds": wait_val if wait_val is not None else 0.0,
        "gate_command_source": norm_source,
        "scoped_gate_pattern": scoped_gate_pattern,
        "changed_files": changed_files,
    }
    if not passed and timed_out:
        row["timed_out"] = True
        row["failure"] = "timed out"
        row["timeout_seconds"] = timeout_seconds
    if extra_fields:
        row.update(extra_fields)
    return row


def parse_gate_receipt_row(row: dict[str, Any]) -> dict[str, Any]:
    """Normalize a passing gate_receipts.jsonl row while keeping legacy rows readable."""
    raw_files = row.get("changed_files")
    changed_files = [str(f) for f in raw_files if f] if isinstance(raw_files, list) else []
    raw_issue = row.get("issue")
    issue_num = (
        int(raw_issue)
        if not isinstance(raw_issue, bool) and str(raw_issue or "").isdigit()
        else None
    )
    raw_source = row.get("gate_command_source")
    source = (
        raw_source
        if isinstance(raw_source, str) and raw_source in GATE_COMMAND_SOURCES
        else "unknown"
    )
    return {
        "passed": True,
        "ts": str(row.get("ts") or ""),
        "issue": issue_num,
        "duration_seconds": round(float(row.get("duration_seconds") or 0.0), 2),
        "gate_cmd_seconds": round(float(row.get("gate_cmd_seconds") or 0.0), 2),
        "path_gates_seconds": round(float(row.get("path_gates_seconds") or 0.0), 2),
        "queue_wait_seconds": _parse_non_negative_seconds(row.get("queue_wait_seconds")),
        "gate_command_source": source,
        "scoped_gate_pattern": row.get("scoped_gate_pattern"),
        "changed_files": changed_files,
    }


def _normalize_vendor_family_label(raw: Any) -> str:
    text = str(raw or "").strip()
    lower = text.lower()
    if lower in _UNKNOWN_MODEL_VALUES:
        return "unknown"
    canonical = {"claude": "Claude", "gemini": "Gemini", "openai": "OpenAI"}
    return canonical.get(lower, text)


def resolve_selected_model_family(
    selected_model: str | None,
    models: list[dict[str, Any]] | None = None,
) -> str:
    """Resolve the selected model's family from catalog matches or unambiguous vendor tokens.

    Returns `"unknown"` when evidence is missing, generic, placeholder-only, or conflicting.
    """
    raw = str(selected_model or "").strip()
    lower = raw.lower()
    if lower in _UNKNOWN_MODEL_VALUES or _MODEL_PLACEHOLDER_RE.match(raw):
        return "unknown"
    if isinstance(models, list) and models:
        matched_entries: list[dict[str, Any]] = []
        for item in models:
            if not isinstance(item, dict):
                continue
            cid = str(item.get("catalog_id") or "").strip().lower()
            lbl = str(item.get("label") or "").strip().lower()
            if lower in {cid, lbl}:
                matched_entries.append(item)
        if matched_entries:
            families = {
                _normalize_vendor_family_label(item.get("vendor_family"))
                for item in matched_entries
            } - {"unknown"}
            return next(iter(families)) if len(families) == 1 else "unknown"
    matched_tokens = {family for family, pattern in _VENDOR_TOKEN_PATTERNS if pattern.search(raw)}
    return next(iter(matched_tokens)) if len(matched_tokens) == 1 else "unknown"


def resolve_effective_cross_family_review(
    *,
    configured_cross_family_review: bool,
    no_cross_family: bool = False,
    force_cross_family: bool = False,
    dev_family: str | None = None,
    selected_model_family: str | None = None,
) -> tuple[bool | None, str | None]:
    """Return `(effective_cross_family_review, cross_family_override)` for a reviewer launch.

    When cross-family review is off (`configured=False` without `--force-cross-family`, or
    `--no-cross-family`), effective is `False` even if the chosen model belongs to another
    family. When cross-family review is requested (`True`), effective is
    `selected_model_family != dev_family` when both families are known, and `None` otherwise.
    """
    override: str | None = None
    if no_cross_family:
        requested = False
        override = "no_cross_family"
    elif force_cross_family:
        requested = True
        override = "force_cross_family"
    else:
        requested = bool(configured_cross_family_review)
    if not requested:
        return False, override
    norm_dev = _normalize_vendor_family_label(dev_family)
    norm_sel = _normalize_vendor_family_label(selected_model_family)
    if norm_dev == "unknown" or norm_sel == "unknown":
        return None, override
    return norm_sel != norm_dev, override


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


def _norm_ts(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or cleaned.startswith("0001-01-01T00:00:00"):
        return None
    return cleaned


def _summarize_model_quota(
    models: list[dict[str, Any]] | None,
) -> tuple[bool, dict[str, dict[str, Any]] | None]:
    if not isinstance(models, list) or not models:
        return False, None
    out: dict[str, dict[str, Any]] = {}
    any_known = False
    for item in models:
        if not isinstance(item, dict):
            continue
        cid = str(item.get("catalog_id") or "").strip()
        if not cid:
            continue
        raw_pct = item.get("pct")
        pct: int | None = (
            int(raw_pct)
            if isinstance(raw_pct, (int, float)) and not isinstance(raw_pct, bool)
            else None
        )
        if pct is not None:
            any_known = True
        out[cid] = {
            "pct": pct,
            "vendor_family": str(item.get("vendor_family") or "Other"),
            "quota_pool": str(item.get("quota_pool") or "") or None,
            "quota_source": str(item.get("quota_source") or "") or None,
        }
    return (any_known, out) if out else (False, None)


def _read_runtime_members_with_status(
    repo_root: Path,
) -> tuple[str, dict[str, dict[str, Any]] | None]:
    """Read local runtime members.json while separating empty from missing/unreadable/corrupt."""
    try:
        m_path = cli_attr("_members_file_path")(repo_root)
        if not m_path.exists():
            return "missing", None
        if not m_path.is_file():
            return "unreadable", None
        raw = m_path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return "corrupt", None
    except OSError:
        return "unreadable", None
    except Exception:  # noqa: BLE001 - unexpected roster lookup error stays unknown
        return "error", None
    try:
        parsed = json.loads(raw)
    except ValueError:
        return "corrupt", None
    if not isinstance(parsed, dict):
        return "corrupt", None
    members = parsed.get("members")
    if not isinstance(members, dict) or any(not isinstance(v, dict) for v in members.values()):
        return "corrupt", None
    return "ok", members


def _summarize_worker_roster(repo_root: Path) -> dict[str, Any]:
    """Count non-killed task workers, separating standing daemons and unknown roster states."""
    status, members = _read_runtime_members_with_status(repo_root)
    if status != "ok" or members is None:
        return {
            "worker_roster_status": status,
            "active_workers": None,
            "working_workers": None,
            "waiting_workers": None,
            "active_daemons": None,
        }
    active_workers = 0
    working_workers = 0
    waiting_workers = 0
    active_daemons = 0
    for name, entry in members.items():
        if bool(entry.get("killed")) or str(entry.get("state") or "").strip().lower() == "killed":
            continue
        norm_name = str(name or "").strip().lower()
        norm_role = str(entry.get("role") or "").strip().lower()
        if norm_name in _STANDING_DAEMON_ROLES or norm_role in _STANDING_DAEMON_ROLES:
            active_daemons += 1
            continue
        active_workers += 1
        wake = str(entry.get("wake_mode") or "").strip().lower()
        state = str(entry.get("state") or "").strip().lower()
        if wake == "working" or state == "working":
            working_workers += 1
        else:
            waiting_workers += 1
    return {
        "worker_roster_status": "ok",
        "active_workers": active_workers,
        "working_workers": working_workers,
        "waiting_workers": waiting_workers,
        "active_daemons": active_daemons,
    }


def _build_capacity_payload(
    repo_root: Path,
    cfg: dict[str, Any],
    *,
    models: list[dict[str, Any]] | None,
    quota_source_label: str,
) -> dict[str, Any]:
    try:
        raw_cap = cli_attr("detect_host_capacity", detect_host_capacity)()
        host_cap: dict[str, Any] | None = raw_cap if isinstance(raw_cap, dict) else None
    except Exception:  # noqa: BLE001 - missing host metadata stays None
        host_cap = None
    max_gates: int | None = None
    mpg_source = "unavailable"
    rec_lanes: int | None = None
    lanes_source = "unavailable"
    if host_cap is not None:
        try:
            max_gates, mpg_source = cli_attr(
                "_resolve_max_parallel_gates_with_source",
                _resolve_max_parallel_gates_with_source,
            )(cfg, host_capacity=host_cap)
            rec_lanes, lanes_source = cli_attr(
                "_resolve_recommended_wave_lanes_with_source",
                _resolve_recommended_wave_lanes_with_source,
            )(cfg, max_gates, host_capacity=host_cap)
        except Exception:  # noqa: BLE001 - keep capacity unknown rather than guessing
            max_gates = None
            mpg_source = "unavailable"
            rec_lanes = None
            lanes_source = "unavailable"
    roster = _summarize_worker_roster(repo_root)
    quota_available, quota_by_model = _summarize_model_quota(models)
    return {
        "host_capacity": host_cap,
        "max_parallel_gates": max_gates,
        "max_parallel_gates_source": mpg_source,
        "recommended_wave_lanes": rec_lanes,
        "recommended_wave_lanes_source": lanes_source,
        "delivery_mode": str(cfg.get("delivery_mode") or "github_pr"),
        "workflow_profile": str(cfg.get("workflow_profile") or "traditional"),
        "cross_family_review": bool(cfg.get("cross_family_review", True)),
        **roster,
        "quota_available": quota_available,
        "quota_source": quota_source_label,
        "quota_pct_by_model": quota_by_model,
    }


def record_spawn_capacity_snapshot(
    repo_root: Path,
    cfg: dict[str, Any],
    *,
    models: list[dict[str, Any]] | None,
    issue_num: int | None,
    pr_num: int | None = None,
    worker_name: str,
    role: str,
    selected_model: str,
    conversation_id: str,
    selected_model_family: str | None = None,
    configured_cross_family_review: bool | None = None,
    effective_cross_family_review: bool | None = None,
    cross_family_override: str | None = None,
    model_override: bool | None = None,
    quota_fallback: bool | None = None,
) -> dict[str, Any] | None:
    """Best-effort `CAPACITY_SNAPSHOT` (observed) reusing already-fetched reviewer models."""
    try:
        source_label = "discover_available_models" if models else "unavailable"
        payload = _build_capacity_payload(
            repo_root, cfg, models=models, quota_source_label=source_label
        )
        cfg_cf = (
            bool(cfg.get("cross_family_review", True))
            if configured_cross_family_review is None
            else bool(configured_cross_family_review)
        )
        sel_family = (
            _normalize_vendor_family_label(selected_model_family)
            if selected_model_family is not None
            else resolve_selected_model_family(selected_model, models)
        )
        payload["trigger"] = "spawn_reviewer"
        payload["worker_name"] = str(worker_name or "")
        payload["role"] = str(role or "")
        payload["selected_model"] = str(selected_model or "")
        payload["selected_model_family"] = sel_family
        payload["cross_family_review"] = cfg_cf
        payload["configured_cross_family_review"] = cfg_cf
        payload["effective_cross_family_review"] = effective_cross_family_review
        payload["cross_family_override"] = cross_family_override
        payload["model_override"] = model_override
        payload["quota_fallback"] = quota_fallback
        idem = f"spawn_capacity:{conversation_id}" if conversation_id else None
        return emit_telemetry_best_effort(
            repo_root,
            "CAPACITY_SNAPSHOT",
            evidence_class="observed",
            issue=_positive_int_or_none(issue_num),
            pr=_positive_int_or_none(pr_num),
            idempotency_key=idem,
            payload=payload,
        )
    except Exception as exc:  # noqa: BLE001 - telemetry must never block reviewer launch
        print(f"warning: telemetry write failed (CAPACITY_SNAPSHOT): {exc}", file=sys.stderr)
        return None


def _sorted_int_list(raw: Any) -> list[int] | None:
    if not isinstance(raw, list):
        return None
    out: set[int] = set()
    for val in raw:
        if isinstance(val, bool):
            continue
        try:
            num = int(val)
        except (TypeError, ValueError):
            continue
        if num > 0:
            out.add(num)
    return sorted(out)


def _read_gh_meta_cache_with_status(repo_root: Path) -> tuple[str, dict[str, Any] | None]:
    """Read raw gh_meta_cache.json while separating empty from missing/unreadable/corrupt."""
    try:
        cache_path, _ = cli_attr("_gh_meta_cache_paths", _gh_meta_cache_paths)(
            repo_root, ensure_dir=False
        )
        if not cache_path.exists():
            return "cache_missing", None
        if not cache_path.is_file():
            return "cache_unreadable", None
        raw = cache_path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return "cache_corrupt", None
    except OSError:
        return "cache_unreadable", None
    except Exception:  # noqa: BLE001
        return "cache_error", None
    try:
        parsed = json.loads(raw)
    except ValueError:
        return "cache_corrupt", None
    if not isinstance(parsed, dict):
        return "cache_corrupt", None
    return "ok", parsed


def _open_pr_classification_gap(pr_row: Any) -> str | None:
    """Return a reason string when a cached open PR row lacks lock-classification fields."""
    if not isinstance(pr_row, dict):
        return "invalid_open_pr_row"
    raw_num = pr_row.get("number")
    if isinstance(raw_num, bool) or not isinstance(raw_num, int) or raw_num <= 0:
        return "invalid_open_pr_row"
    if not isinstance(pr_row.get("changed_files"), list):
        return "missing_changed_files"
    if pr_row.get("changed_files_truncated"):
        return "changed_files_truncated"
    if not isinstance(pr_row.get("is_draft"), bool):
        return "missing_pr_draft_state"
    if pr_row["is_draft"]:
        return None
    if pr_row.get("checks_unknown") is True:
        return "checks_unknown"
    if not isinstance(pr_row.get("ci_settled_5m"), bool) or not isinstance(
        pr_row.get("effective_adv_lgtm"), bool
    ):
        return "missing_pr_settlement_fields"
    next_action = pr_row.get("next_action")
    if not isinstance(next_action, str) or not next_action.strip():
        return "missing_pr_settlement_fields"
    return None


def _build_dependency_payloads(
    repo_root: Path,
    cfg: dict[str, Any],
    *,
    scope_issues: set[int],
    backlog_data: dict[str, Any] | None,
) -> tuple[dict[str, Any], str, dict[str, Any]]:
    """Build strictly separated dependency snapshot and inferred dependency refs payloads."""
    observed_issues: list[dict[str, Any]] = []
    inferred_issues: list[dict[str, Any]] = []

    if isinstance(backlog_data, dict):
        # Caller-supplied JSON could be constructed or edited by an agent; never tag observed.
        seen_nums: set[int] = set()
        buckets = ("dispatchable_ready", "soft_ready", "blocked", "in_flight_pr", "not_ready")
        for bucket in buckets:
            rows = backlog_data.get(bucket)
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                try:
                    num = int(row.get("number") or 0)
                except (TypeError, ValueError):
                    continue
                if num <= 0 or num in seen_nums or (scope_issues and num not in scope_issues):
                    continue
                seen_nums.add(num)
                native = _sorted_int_list(row.get("native_open_blockers"))
                text_blk = _sorted_int_list(row.get("text_open_blockers"))
                dep_refs = _sorted_int_list(row.get("depends_on_refs"))
                legacy_blk = _sorted_int_list(row.get("open_blockers")) if native is None else None
                observed_issues.append(
                    {
                        "issue": num,
                        "bucket": bucket,
                        "native_open_blockers": native,
                        "created_at": _norm_ts(row.get("createdAt") or row.get("created_at")),
                        "ready_labeled_at": _norm_ts(row.get("ready_labeled_at")),
                    }
                )
                if text_blk is not None or dep_refs is not None or legacy_blk is not None:
                    inferred_issues.append(
                        {
                            "issue": num,
                            "text_open_blockers": text_blk,
                            "depends_on_refs": dep_refs,
                            **(
                                {"legacy_open_blockers": legacy_blk}
                                if legacy_blk is not None
                                else {}
                            ),
                        }
                    )
        active_files = backlog_data.get("active_edit_files")
        settled_files = backlog_data.get("settled_review_files")
        active_list = sorted(active_files.keys()) if isinstance(active_files, dict) else None
        settled_list = sorted(settled_files.keys()) if isinstance(settled_files, dict) else None
        res_ok = active_list is not None and settled_list is not None
        dep_snapshot = {
            "source": "backlog_json_arg",
            "cache_fetched_at": None,
            "issues": sorted(observed_issues, key=lambda r: r["issue"])[
                :_MAX_DEPENDENCY_SNAPSHOT_ISSUES
            ],
            "active_edit_files": active_list,
            "settled_review_files": settled_list,
            "reservation_status": "ok" if res_ok else "unknown",
            "reservation_unknown_reason": (
                None if res_ok else "missing_backlog_json_reservation_fields"
            ),
        }
        dep_refs_payload = {
            "source": "backlog_json_arg",
            "issues": sorted(inferred_issues, key=lambda r: r["issue"])[
                :_MAX_DEPENDENCY_SNAPSHOT_ISSUES
            ],
        }
        return dep_snapshot, "agent_reported", dep_refs_payload

    cache_status, cache = _read_gh_meta_cache_with_status(repo_root)
    cached_issues = cache.get("issues") if isinstance(cache, dict) else {}
    if isinstance(cached_issues, dict):
        items = []
        for k, row in cached_issues.items():
            if not isinstance(row, dict):
                continue
            if str(row.get("state") or "OPEN").upper() != "OPEN":
                continue
            try:
                num = int(row.get("number") or k)
            except (TypeError, ValueError):
                continue
            if num <= 0 or (scope_issues and num not in scope_issues):
                continue
            items.append((num, row))
        items.sort(key=lambda pair: pair[0])
        for num, row in items[:_MAX_DEPENDENCY_SNAPSHOT_ISSUES]:
            native = _sorted_int_list(row.get("native_open_blockers"))
            text_blk = _sorted_int_list(row.get("text_open_blockers"))
            dep_refs = _sorted_int_list(row.get("depends_on_refs"))
            # Legacy combined open_blockers may mix text regex matches; never tag observed.
            legacy_blk = _sorted_int_list(row.get("open_blockers")) if native is None else None
            observed_issues.append(
                {
                    "issue": num,
                    "native_open_blockers": native,
                    "created_at": _norm_ts(row.get("createdAt") or row.get("created_at")),
                    "ready_labeled_at": _norm_ts(row.get("ready_labeled_at")),
                }
            )
            if text_blk is not None or dep_refs is not None or legacy_blk is not None:
                inferred_issues.append(
                    {
                        "issue": num,
                        "text_open_blockers": text_blk,
                        "depends_on_refs": dep_refs,
                        **({"legacy_open_blockers": legacy_blk} if legacy_blk is not None else {}),
                    }
                )

    backlog_source = cli_attr("resolve_backlog_source", resolve_backlog_source)(repo_root, cfg)
    base_branch = _configured_base_branch(cfg)
    try:
        _, wt_files = cli_attr("collect_local_worktree_locks")(repo_root, base_branch=base_branch)
        local_files: list[str] | None = (
            sorted(wt_files.keys()) if isinstance(wt_files, dict) else None
        )
    except Exception:  # noqa: BLE001
        local_files = None

    raw_cache_ts = cache.get("last_good_sync_utc") if isinstance(cache, dict) else None
    cache_ts = _norm_ts(raw_cache_ts)
    cache_sync_warning = cache.get("sync_warning") if isinstance(cache, dict) else None
    cache_age_seconds: float | None = None
    if cache_ts is not None:
        try:
            fetched_dt = parse_iso_timestamp(cache_ts)
            if fetched_dt is not None:
                now_dt = cli_attr("_utc_now", _utc_now)()
                raw_age = (now_dt - fetched_dt).total_seconds()
                if raw_age >= -5.0:
                    cache_age_seconds = round(max(0.0, raw_age), 3)
        except (TypeError, ValueError):
            cache_age_seconds = None

    active_list = None
    settled_list = None
    res_status = "unknown"
    res_reason: str | None = None
    ttl_seconds = DEFAULT_PRS_SNAPSHOT_TTL_SECONDS
    if backlog_source in {"local", "command"}:
        if local_files is not None:
            active_list = local_files
            settled_list = []
            res_status = "ok"
        else:
            res_reason = "local_worktree_locks_unavailable"
    elif cache_status != "ok" or not isinstance(cache, dict):
        res_reason = cache_status
    elif not isinstance(cache.get("open_prs"), list):
        res_reason = "missing_open_prs"
    elif cache_ts is None:
        res_reason = "missing_cache_timestamp"
    elif cache_age_seconds is None:
        res_reason = "invalid_cache_timestamp"
    elif cache_age_seconds > float(ttl_seconds):
        res_reason = "cache_stale"
    else:
        open_prs = cache["open_prs"]
        gap = next((g for g in (_open_pr_classification_gap(r) for r in open_prs) if g), None)
        if gap is not None:
            res_reason = gap
        else:
            _, pr_active, pr_settled = cli_attr("_classify_open_pr_file_locks")(open_prs)
            active_list = sorted(pr_active.keys())
            settled_list = sorted(pr_settled.keys())
            res_status = "ok"

    dep_snapshot = {
        "source": "gh_meta_cache" if backlog_source == "github" else f"{backlog_source}_backlog",
        "backlog_source": backlog_source,
        "cache_status": cache_status,
        "cache_fetched_at": cache_ts,
        "cache_age_seconds": cache_age_seconds,
        "cache_ttl_seconds": ttl_seconds,
        "cache_sync_warning": cache_sync_warning,
        "issues": observed_issues,
        "active_edit_files": active_list,
        "settled_review_files": settled_list,
        "local_worktree_files": local_files,
        "reservation_status": res_status,
        "reservation_unknown_reason": res_reason,
    }
    dep_refs_payload = {"source": "gh_meta_cache", "issues": inferred_issues}
    return dep_snapshot, "observed", dep_refs_payload


def _parse_int_csv(values: list[str] | None, flag: str) -> list[int]:
    if not values:
        return []
    out: list[int] = []
    seen: set[int] = set()
    for chunk in values:
        for part in str(chunk).split(","):
            tok = part.strip()
            if not tok:
                continue
            try:
                num = int(tok)
            except ValueError as exc:
                raise ValueError(f"{flag}: expected integer issue number, got {tok!r}") from exc
            if num <= 0:
                raise ValueError(f"{flag}: issue number must be positive, got {num}")
            if num not in seen:
                seen.add(num)
                out.append(num)
    return out


def _parse_str_csv(values: list[str] | None) -> list[str]:
    if not values:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for chunk in values:
        for part in str(chunk).split(","):
            tok = part.strip()
            if tok and tok not in seen:
                seen.add(tok)
                out.append(tok)
    return out


def _safe_append(repo_root: Path, kind: str, **kwargs: Any) -> dict[str, Any]:
    try:
        res = cli_attr("append_telemetry_event", append_telemetry_event)(repo_root, kind, **kwargs)
    except Exception as exc:  # noqa: BLE001 - storage error must exit 0 with written=false
        return {"written": False, "error": str(exc), "kind": kind}
    return {"kind": kind, **res}


def cmd_telemetry(args: argparse.Namespace) -> int:
    """Record structured dispatch, reservation, and optional merge/rebase telemetry events."""
    action = str(getattr(args, "action", "") or "").strip()
    if action not in TELEMETRY_ACTIONS:
        print(f"telemetry: unsupported action {action!r}", file=sys.stderr)
        return 2

    try:
        ready_set = _parse_int_csv(getattr(args, "ready", None), "--ready")
        chosen_set = _parse_int_csv(getattr(args, "chosen", None), "--chosen")
        files = _parse_str_csv(getattr(args, "files", None))
        held: list[Any] = []
        held_raw = getattr(args, "held_json", None)
        if held_raw is not None:
            parsed_held = json.loads(held_raw)
            if not isinstance(parsed_held, list):
                raise ValueError("--held-json must be a JSON list")
            held = parsed_held
        quota_reported: Any = None
        quota_raw = getattr(args, "quota_json", None)
        if quota_raw is not None:
            quota_reported = json.loads(quota_raw)
            if not isinstance(quota_reported, (dict, list)):
                raise ValueError("--quota-json must be a JSON object or list")
        backlog_data: dict[str, Any] | None = None
        backlog_arg = getattr(args, "backlog_json", None)
        if backlog_arg is not None:
            if backlog_arg == "-":
                raw_bl = sys.stdin.read()
            else:
                raw_bl = Path(backlog_arg).expanduser().read_text(encoding="utf-8")
            parsed_bl = json.loads(raw_bl)
            if not isinstance(parsed_bl, dict):
                raise ValueError("--backlog-json must be a JSON object")
            backlog_data = parsed_bl
        timeout_ms = getattr(args, "lock_timeout_ms", 50)
        if timeout_ms is None or int(timeout_ms) < 0:
            raise ValueError("--lock-timeout-ms must be >= 0")
        lock_timeout_s = int(timeout_ms) / 1000.0
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        print(f"telemetry: invalid argument: {exc}", file=sys.stderr)
        return 2

    repo_root, cfg, _, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    agent = str(getattr(args, "agent", None) or "coordinator")
    issue = getattr(args, "issue", None)
    pr = getattr(args, "pr", None)
    wave = getattr(args, "wave", None)
    t_file = getattr(args, "telemetry_file", None)
    idem = getattr(args, "idempotency_key", None)
    corr_in = getattr(args, "correlation_id", None)
    corr_id = str(corr_in).strip() if corr_in else uuid.uuid4().hex
    common: dict[str, Any] = {
        "issue": issue,
        "pr": pr,
        "wave": wave,
        "agent": agent,
        "correlation_id": corr_id,
        "telemetry_path": t_file,
        "lock_timeout_s": lock_timeout_s,
    }

    results: list[dict[str, Any]] = []
    if action == "dispatch":
        no_probe = bool(getattr(args, "no_quota_probe", False))
        if quota_reported is not None:
            models: list[dict[str, Any]] | None = None
            q_source = "agent_reported_separate"
        elif no_probe:
            models = None
            q_source = "skipped"
        else:
            try:
                models = cli_attr("discover_available_models")()
            except Exception:  # noqa: BLE001
                models = []
            q_source = "discover_available_models" if models else "unavailable"
        cap_payload = _build_capacity_payload(
            repo_root, cfg, models=models, quota_source_label=q_source
        )
        scope = set(ready_set) | set(chosen_set)
        for h in held:
            if isinstance(h, dict) and isinstance(h.get("issue"), int) and h["issue"] > 0:
                scope.add(h["issue"])
        dep_payload, dep_ev_class, refs_payload = _build_dependency_payloads(
            repo_root, cfg, scope_issues=scope, backlog_data=backlog_data
        )
        decision_payload: dict[str, Any] = {
            "ready_set": ready_set,
            "chosen_set": chosen_set,
            "held": held,
            "tie_break": getattr(args, "tie_break", None) or None,
            "active_lanes": getattr(args, "active_lanes", None),
        }
        if quota_reported is not None:
            decision_payload["quota_reported"] = quota_reported

        plan: list[tuple[str, str, str, dict[str, Any]]] = [
            ("CAPACITY_SNAPSHOT", "observed", f"capacity:{idem or corr_id}", cap_payload),
            ("DEPENDENCY_SNAPSHOT", dep_ev_class, f"deps:{idem or corr_id}", dep_payload),
            ("DEPENDENCY_REFS", "inferred", f"dep_refs:{idem or corr_id}", refs_payload),
            (
                "DISPATCH_DECISION",
                "agent_reported",
                f"dispatch:{idem or corr_id}",
                decision_payload,
            ),
        ]
        if files:
            plan.append(
                (
                    "LOCK_ACQUIRED",
                    "agent_reported",
                    f"lock_acquired:{idem or corr_id}",
                    {
                        "files": files,
                        "mode": str(getattr(args, "mode", None) or "exclusive"),
                        "reason": str(getattr(args, "reason", None) or "dispatch"),
                    },
                )
            )
        for kind, ev_cls, key, pl in plan:
            res = _safe_append(
                repo_root, kind, evidence_class=ev_cls, idempotency_key=key, payload=pl, **common
            )
            results.append(res)
            if res.get("dropped") or res.get("error") or res.get("skipped"):
                break
    elif action == "lock-acquired":
        results.append(
            _safe_append(
                repo_root,
                "LOCK_ACQUIRED",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "files": files,
                    "mode": str(getattr(args, "mode", None) or "exclusive"),
                    "reason": str(getattr(args, "reason", None) or ""),
                },
                **common,
            )
        )
    elif action == "lock-released":
        results.append(
            _safe_append(
                repo_root,
                "LOCK_RELEASED",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "source": "explicit",
                    "files": files,
                    "reason": str(getattr(args, "reason", None) or ""),
                },
                **common,
            )
        )
    elif action == "preview-merged":
        results.append(
            _safe_append(
                repo_root,
                "PREVIEW_MERGED",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "branch": getattr(args, "branch", None) or None,
                    "target_branch": getattr(args, "target_branch", None) or None,
                    "head_oid": getattr(args, "head_oid", None) or None,
                    "conflict_count": getattr(args, "conflict_count", None),
                    "duration_ms": getattr(args, "duration_ms", None),
                },
                **common,
            )
        )
    elif action == "conflict":
        results.append(
            _safe_append(
                repo_root,
                "CONFLICT_DETECTED",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "files": files,
                    "hunk_count": getattr(args, "hunk_count", None),
                    "base_oid": getattr(args, "base_oid", None) or None,
                    "head_oid": getattr(args, "head_oid", None) or None,
                    "context": getattr(args, "context", None) or None,
                },
                **common,
            )
        )
    elif action == "rebase-start":
        results.append(
            _safe_append(
                repo_root,
                "REBASE_START",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "base_oid": getattr(args, "base_oid", None) or None,
                    "head_oid": getattr(args, "head_oid", None) or None,
                },
                **common,
            )
        )
    elif action == "rebase-done":
        results.append(
            _safe_append(
                repo_root,
                "REBASE_DONE",
                evidence_class="agent_reported",
                idempotency_key=idem,
                payload={
                    "new_head_oid": getattr(args, "new_head_oid", None) or None,
                    "outcome": getattr(args, "outcome", None) or None,
                    "duration_ms": getattr(args, "duration_ms", None),
                    "conflict_files_count": getattr(args, "conflict_files_count", None),
                },
                **common,
            )
        )

    any_written = any(bool(r.get("written")) for r in results)
    summary: dict[str, Any] = {
        "written": any_written,
        "action": action,
        "correlation_id": corr_id,
        "results": [
            {k: v for k, v in r.items() if k != "record"}
            | ({"event_id": r["record"]["event_id"]} if isinstance(r.get("record"), dict) else {})
            for r in results
        ],
    }
    if any(r.get("dropped") for r in results):
        summary["dropped"] = True
    if any(r.get("error") for r in results):
        summary["error"] = next(r["error"] for r in results if r.get("error"))
    if getattr(args, "json", False):
        print(json.dumps(summary, indent=2))
    else:
        status = "written" if any_written else ("dropped" if summary.get("dropped") else "skipped")
        print(f"telemetry {action}: {status} ({len(results)} event(s))")
    return 0
