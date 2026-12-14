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

"""`coord_cli.py verify-wave`: the wave-end integration gate.

Runs `wave_gate_command` (an end-to-end smoke test, a full-app integration test or a
production build) once on the combined wave branch, such as `preview/wave-<N>`, with the
same time limit and process-group handling as `verify-gate`. Each run that reaches the
command appends a receipt pinned to the commit it tested to
`.agents/coordinator/runtime/wave_receipts.jsonl` in the main checkout.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import _runtime_context, _utc_now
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
    else:
        verdict = "PASS" if payload["passed"] else "FAIL"
        print(
            f"[verify-wave] {verdict} on {payload['branch'] or '(detached)'} "
            f"@ {payload['head_oid'][:12]} in {payload['duration_seconds']}s"
        )
        if payload["timed_out"]:
            print(f"  wave gate timed out after {payload['timeout_seconds']}s")
        if not payload["passed"]:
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
    if command is None:
        payload = {
            "ok": True,
            "skipped": True,
            "passed": None,
            "receipt_recorded": False,
            "reason": "wave_gate_command is not set; nothing to run.",
        }
        return _emit(args, payload, 0)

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

    timeout_s = _resolve_gate_timeout_seconds(cfg, getattr(args, "timeout_seconds", None))
    run = run_gate_command(command, cwd=target_wt, env=dict(os.environ), timeout_seconds=timeout_s)
    end_head = _read_head_oid(target_wt)
    if end_head != head:
        return _refuse(
            args,
            f"HEAD moved from {head} to {end_head or '<unknown>'} while the wave gate ran; "
            "no receipt recorded. Run verify-wave again.",
            worktree=str(target_wt),
            output_tail=run["output_tail"],
        )
    passed = bool(run["exit_code"] == 0 and not run["timed_out"])
    row = {
        "ts": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "branch": branch,
        "head_oid": head,
        "passed": passed,
        "exit_code": int(run["exit_code"]),
        "duration_seconds": float(run["duration_seconds"]),
        "timed_out": bool(run["timed_out"]),
    }
    receipts_path = _wave_receipts_path(repo_root)
    _append_wave_receipt(receipts_path, row)
    payload = {
        "ok": True,
        "skipped": False,
        **row,
        "worktree": str(target_wt),
        "command": command,
        "timeout_seconds": timeout_s,
        "receipt_recorded": True,
        "receipt_path": str(receipts_path),
        "output_tail": run["output_tail"],
    }
    return _emit(args, payload, 0 if passed else 1)
