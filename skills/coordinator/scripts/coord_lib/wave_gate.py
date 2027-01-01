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

"""`coord_cli.py verify-wave`: the wave-end integration and semantic-graph gate.

Runs optional `semantic_graph_check_cmd` (fail-fast freshness check) and `wave_gate_command`
(an end-to-end smoke test, full-app integration test, or production build) once on the
combined wave branch, such as `preview/wave-<N>`, with the same time limit and
process-group handling as `verify-gate`. Each run that reaches a command appends a receipt
pinned to the commit it tested to `.agents/coordinator/runtime/wave_receipts.jsonl` in the
main checkout. In together mode, wave completion also requires a joint review receipt
for the current base and complete wave ticket set.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    _configured_base_branch,
    _profiles,
    _runtime_context,
    _utc_now,
    _view_only,
)
from coord_lib.gate_settings import resolve_wave_gate_command
from coord_lib.pr_enrichment import _default_worktree
from coord_lib.transitions import _runtime_dir_path
from coord_lib.worktrees_gates import (
    _read_head_oid,
    _resolve_gate_timeout_seconds,
    run_gate_command,
)

WAVE_RECEIPTS_NAME = "wave_receipts.jsonl"


def _wave_receipts_path(repo_root: Path) -> Path:
    return _runtime_dir_path(repo_root) / WAVE_RECEIPTS_NAME


class JointReviewError(ValueError):
    """The requested wave cannot close on the current base."""


def joint_review_target(
    repo_root: Path, cfg: dict[str, Any], wave: int | None, issues: list[int] | None
) -> dict[str, Any]:
    """Pin the complete supplied ticket set to the live local or hosted base."""
    if (
        type(wave) is not int
        or wave < 1
        or not isinstance(issues, list)
        or not issues
        or any(type(issue) is not int or issue < 1 for issue in issues)
    ):
        raise JointReviewError("Joint review requires --wave and every --issue (positive numbers).")
    branch = _configured_base_branch(cfg)
    ref = f"refs/heads/{branch}"
    local = cfg.get("delivery_mode") == "local_branch"
    cmd = (
        ["show-ref", "--verify", "--hash", ref]
        if local
        else ["ls-remote", "--refs", "--exit-code", "origin", ref]
    )
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), *cmd],
            capture_output=True,
            text=True,
            timeout=15,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        )
    except (OSError, subprocess.TimeoutExpired):
        proc = None
    fields = proc.stdout.split() if proc and proc.returncode == 0 else []
    if not fields or fields[1:] != ([] if local else [ref]):
        source = branch if local else f"origin/{branch}"
        raise JointReviewError(f"Could not resolve live base {source} for joint review.")
    return {
        "branch": branch,
        "head_oid": fields[0],
        "wave": wave,
        "issues": sorted(set(issues)),
        "joint_reviewer": f"joint-rev-w{wave}",
    }


def require_joint_review(repo_root: Path, target: dict[str, Any]) -> None:
    """Require the newest receipt for this wave, ticket set, reviewer and current commit."""
    path = repo_root / DEFAULT_RUNTIME_REL / WAVE_RECEIPTS_NAME
    try:
        with path.open(encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_SH)
            lines = fh.readlines()
        for line in reversed(lines):
            row = json.loads(line) if line.strip() else None
            if isinstance(row, dict) and all(row.get(key) == val for key, val in target.items()):
                if row.get("passed") is True and row.get("joint_review_clean") is True:
                    return
                break
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as exc:
        raise JointReviewError(f"Could not read joint review receipts: {exc}.") from exc
    raise JointReviewError(
        f"No clean joint review for wave {target['wave']} and its ticket set at "
        f"{target['branch']}@{target['head_oid'][:12]}."
    )


def _current_branch(worktree: Path) -> str:
    """The checked-out branch name, or '' for a detached HEAD."""
    proc = subprocess.run(
        ["git", "-C", str(worktree), "symbolic-ref", "--short", "-q", "HEAD"],
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip() if proc.returncode == 0 else ""


def _append_wave_receipt(path: Path, row: dict[str, Any]) -> None:
    """Append one row under an exclusive lock, ending a torn last line first."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0, os.SEEK_END)
            prefix = b""
            if fh.tell() > 0:
                fh.seek(-1, os.SEEK_END)
                if fh.read(1) != b"\n":
                    prefix = b"\n"
            fh.seek(0, os.SEEK_END)
            fh.write(prefix + (json.dumps(row) + "\n").encode("utf-8"))
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def _emit(args: argparse.Namespace, payload: dict[str, Any], code: int) -> int:
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
        return code
    if payload.get("skipped"):
        print(f"[verify-wave] SKIPPED: {payload['reason']}")
    elif payload.get("error"):
        print(f"[verify-wave] REFUSED: {payload['error']}", file=sys.stderr)
    elif payload.get("joint_review_clean"):
        print(
            f"[verify-wave] PASS: joint review clean for wave {payload['wave']} "
            f"@ {payload['head_oid'][:12]}"
        )
    else:
        verdict = "PASS" if payload["passed"] else "FAIL"
        print(
            f"[verify-wave] {verdict} on {payload['branch'] or '(detached)'} "
            f"@ {payload['head_oid'][:12]} in {payload['duration_seconds']}s"
        )
        graph_check = payload.get("semantic_graph_check")
        if isinstance(graph_check, dict) and not graph_check.get("passed"):
            print(
                f"  semantic_graph_check FAILED (exit {graph_check.get('exit_code')}): "
                f"{graph_check.get('command')}"
            )
        if payload["timed_out"]:
            print(f"  wave gate timed out after {payload['timeout_seconds']}s")
        if not payload["passed"] and payload.get("output_tail"):
            print(payload["output_tail"])
    return code


def _refuse(args: argparse.Namespace, message: str, **extra: Any) -> int:
    payload = {
        "ok": False,
        "skipped": False,
        "passed": False,
        "receipt_recorded": False,
        "error": message,
        **extra,
    }
    return _emit(args, payload, 2)


def cmd_verify_wave(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    command, cmd_error = resolve_wave_gate_command(cfg)
    if cmd_error:
        return _refuse(args, cmd_error)
    _, graph_cmd, graph_errors = _profiles.resolve_semantic_graph_settings(cfg)
    if graph_errors:
        return _refuse(args, "; ".join(graph_errors))
    together = cfg.get("overlapping_tickets") == "together"
    wave, issues, reviewed_head, reviewer = args.wave, args.issue, args.joint_clean, args.reviewer
    has_joint_args = any(val is not None for val in (wave, issues, reviewed_head, reviewer))
    if has_joint_args and not together:
        return _refuse(args, "Joint review flags require overlapping_tickets=together.")
    if reviewed_head is not None and _view_only():
        return _refuse(args, "Recording a joint review is disabled when COORD_VIEW_ONLY=1.")

    target_wt: Path | None = None
    joint: dict[str, Any] = {}
    if together:
        target_wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
        branch = _current_branch(target_wt)
        preview_gate = (
            not has_joint_args
            and cfg.get("delivery_mode") == "wave_preview"
            and re.fullmatch(r"preview/wave-[1-9]\d*", branch)
            and branch != _configured_base_branch(cfg)
        )
        if not preview_gate:
            try:
                joint = joint_review_target(repo_root, cfg, wave, issues)
            except JointReviewError as exc:
                return _refuse(args, str(exc))

    if command is None and graph_cmd is None and not joint:
        payload = {
            "ok": True,
            "skipped": True,
            "passed": None,
            "receipt_recorded": False,
            "reason": "wave_gate_command is not set; nothing to run.",
        }
        return _emit(args, payload, 0)

    if target_wt is None:
        target_wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
    head = _read_head_oid(target_wt)
    if not head:
        return _refuse(args, f"No committed HEAD in {target_wt}.", worktree=str(target_wt))
    branch = _current_branch(target_wt)
    wanted = str(getattr(args, "branch", None) or "").strip()
    if wanted and wanted != branch:
        return _refuse(
            args,
            f"{target_wt} has {branch or 'a detached HEAD'} checked out, not {wanted}.",
            worktree=str(target_wt),
            branch=branch,
        )
    if not cli_attr("_is_worktree_clean_for_receipt")(target_wt):
        return _refuse(
            args,
            "The worktree has uncommitted changes outside .agents/coordinator/; commit them "
            "so the wave receipt describes one commit.",
            worktree=str(target_wt),
        )

    if joint:
        if branch != joint["branch"] or head != joint["head_oid"]:
            return _refuse(
                args, "Check out the current configured base before verifying joint review."
            )
        if reviewed_head is None:
            if reviewer is not None:
                return _refuse(args, "--reviewer requires --joint-clean <SHA>.")
            try:
                require_joint_review(repo_root, joint)
            except JointReviewError as exc:
                return _refuse(args, str(exc))
            payload = dict(joint, ok=True, skipped=False, passed=True, joint_review_clean=True)
            return _emit(args, dict(payload, receipt_recorded=False), 0)
        if reviewed_head != head:
            return _refuse(args, "The joint reviewer must review the current base commit.")
        if reviewer != joint["joint_reviewer"]:
            return _refuse(args, f"Use --reviewer {joint['joint_reviewer']} for this wave.")

    timeout_s = _resolve_gate_timeout_seconds(cfg, getattr(args, "timeout_seconds", None))
    graph_check: dict[str, Any] | None = None
    if graph_cmd is not None:
        g_run = run_gate_command(
            graph_cmd, cwd=target_wt, env=dict(os.environ), timeout_seconds=timeout_s
        )
        mid_head = _read_head_oid(target_wt)
        if mid_head != head:
            return _refuse(
                args,
                f"HEAD moved from {head} to {mid_head or '<unknown>'} while semantic_graph_check "
                "ran; no receipt recorded. Run verify-wave again.",
                worktree=str(target_wt),
                output_tail=g_run["output_tail"],
            )
        graph_check = {
            "command": graph_cmd,
            "passed": bool(g_run["exit_code"] == 0 and not g_run["timed_out"]),
            "exit_code": int(g_run["exit_code"]),
            "duration_seconds": float(g_run["duration_seconds"]),
            "timed_out": bool(g_run["timed_out"]),
            "output_tail": str(g_run["output_tail"]),
        }

    wave_run: dict[str, Any] | None = None
    if command is not None and (graph_check is None or graph_check["passed"]):
        elapsed_g = float(graph_check["duration_seconds"]) if graph_check else 0.0
        rem_timeout = max(1, int(round(timeout_s - elapsed_g)))
        wave_run = run_gate_command(
            command, cwd=target_wt, env=dict(os.environ), timeout_seconds=rem_timeout
        )
        end_head = _read_head_oid(target_wt)
        if end_head != head:
            return _refuse(
                args,
                f"HEAD moved from {head} to {end_head or '<unknown>'} while the wave gate ran; "
                "no receipt recorded. Run verify-wave again.",
                worktree=str(target_wt),
                output_tail=wave_run["output_tail"],
            )

    if wave_run is not None:
        passed = bool(wave_run["exit_code"] == 0 and not wave_run["timed_out"])
        exit_code = int(wave_run["exit_code"])
        timed_out = bool(wave_run["timed_out"])
        output_tail = str(wave_run["output_tail"])
    elif graph_check is not None:
        passed = bool(graph_check["passed"])
        exit_code = int(graph_check["exit_code"])
        timed_out = bool(graph_check["timed_out"])
        output_tail = str(graph_check["output_tail"])
    else:
        passed, exit_code, timed_out, output_tail = True, 0, False, ""

    if joint:
        try:
            current = joint_review_target(repo_root, cfg, wave, issues)
        except JointReviewError as exc:
            return _refuse(args, str(exc))
        if current != joint or not cli_attr("_is_worktree_clean_for_receipt")(target_wt):
            return _refuse(args, "Base or worktree changed during joint verification; retry.")

    total_duration = round(
        (float(graph_check["duration_seconds"]) if graph_check else 0.0)
        + (float(wave_run["duration_seconds"]) if wave_run else 0.0),
        2,
    )
    row = {
        "ts": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "branch": branch,
        "head_oid": head,
        "passed": passed,
        "exit_code": exit_code,
        "duration_seconds": total_duration,
        "timed_out": timed_out,
        **joint,
    }
    if joint:
        row["joint_review_clean"] = passed
    receipts_path = _wave_receipts_path(repo_root)
    _append_wave_receipt(receipts_path, row)
    payload = {
        "ok": True,
        "skipped": False,
        **row,
        "worktree": str(target_wt),
        "command": command if command is not None else graph_cmd,
        "semantic_graph_check": graph_check,
        "timeout_seconds": timeout_s,
        "receipt_recorded": True,
        "receipt_path": str(receipts_path),
        "output_tail": output_tail,
    }
    return _emit(args, payload, 0 if passed else 1)
