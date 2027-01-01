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

"""Gate speed and wave settings: budgets, the test sleep preflight, and their checks.

Holds the defaults for `gate_budget_seconds`, `gate_budget_mode` and `wave_gate_command`,
reads and checks them, scans a branch diff for wall-clock sleeps added to test files, and
works out whether a `verify-gate` run went over its time budget. This module never imports
`coord_lib.config`, so `config.py` can import it for its defaults.
"""

from __future__ import annotations

import argparse
import math
import re
import subprocess
from pathlib import Path
from typing import Any

from coord_lib.overlap_policy import overlapping_tickets_warnings, resolve_overlapping_tickets
from coord_lib.path_policy import matches_any_pattern

GATE_SETTINGS_DEFAULTS: dict[str, Any] = {
    "gate_budget_seconds": None,
    "gate_budget_mode": "warn",
    "wave_gate_command": None,
    "overlapping_tickets": "wait",
}
GATE_BUDGET_MODES = ("warn", "fail")
DELIVERY_MODES = ("github_pr", "local_branch", "wave_preview")
MIN_GATE_BUDGET_SECONDS = 1

# `time.sleep(`, `asyncio.sleep(` and `Thread.sleep(`, not `my_time.sleep(` or `x.time.sleep(`.
_SLEEP_CALL_RE = re.compile(r"(?<![\w.])(?:time|asyncio|Thread)\.sleep\s*\(")
# A call that only yields, such as `sleep(0)` or `sleep(0.0)`, costs no wall-clock time.
_ZERO_SLEEP_RE = re.compile(
    r"(?<![\w.])(?:time|asyncio|Thread)\.sleep\s*\(\s*(?:0+(?:\.0*)?|\.0+)\s*\)"
)
_COMMENT_PREFIXES = ("#", "//", "/*", "*", "--")
_HUNK_RE = re.compile(r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def resolve_gate_budget(cfg: dict[str, Any]) -> tuple[float | int | None, str, str | None]:
    """(budget seconds or None, mode, error). An error means the settings must be refused.

    A missing or blank mode means "warn", so a blank value never turns the check off.
    """
    raw_secs = cfg.get("gate_budget_seconds")
    raw_mode = cfg.get("gate_budget_mode")
    errors: list[str] = []
    mode = "warn"
    if raw_mode is not None:
        if not isinstance(raw_mode, str):
            errors.append(f"gate_budget_mode must be one of {', '.join(GATE_BUDGET_MODES)}.")
        elif raw_mode.strip():
            mode = raw_mode.strip().lower()
            if mode not in GATE_BUDGET_MODES:
                errors.append(
                    f"gate_budget_mode {raw_mode!r} is unknown; "
                    f"use one of {', '.join(GATE_BUDGET_MODES)}."
                )
    secs: float | int | None = None
    if raw_secs is not None:
        if (
            isinstance(raw_secs, bool)
            or not isinstance(raw_secs, (int, float))
            or not math.isfinite(raw_secs)
            or raw_secs < MIN_GATE_BUDGET_SECONDS
        ):
            errors.append(
                f"gate_budget_seconds must be null or a number >= {MIN_GATE_BUDGET_SECONDS} "
                f"(got {raw_secs!r})."
            )
        else:
            secs = raw_secs
    return secs, mode, (" ".join(errors) if errors else None)


def resolve_wave_gate_command(cfg: dict[str, Any]) -> tuple[str | None, str | None]:
    """(wave command or None when unset, error). A blank or non-string value is an error."""
    raw = cfg.get("wave_gate_command")
    if raw is None:
        return None, None
    if not isinstance(raw, str) or not raw.strip():
        return None, f"wave_gate_command must be null or a non-blank command string (got {raw!r})."
    return raw.strip(), None


def delivery_mode_error(cfg: dict[str, Any]) -> str | None:
    raw = cfg.get("delivery_mode")
    if raw is None or (isinstance(raw, str) and raw.strip() in DELIVERY_MODES):
        return None
    return f"delivery_mode {raw!r} is unknown; use one of {', '.join(DELIVERY_MODES)}."


def gate_settings_warnings(cfg: dict[str, Any]) -> list[str]:
    """One warning per gate speed, wave or delivery setting that cannot be used."""
    errors = [
        resolve_gate_budget(cfg)[2],
        resolve_wave_gate_command(cfg)[1],
        delivery_mode_error(cfg),
    ]
    return [e for e in errors if e]


def apply_gate_settings_info(
    payload: dict[str, Any], cfg: dict[str, Any], *, is_json: bool = False
) -> None:
    """Add the gate speed and wave settings, and any warnings about them, to `info`."""
    _secs, mode, _err = resolve_gate_budget(cfg)
    payload["gate_budget_seconds"] = cfg.get("gate_budget_seconds")
    payload["gate_budget_mode"] = mode if mode in GATE_BUDGET_MODES else cfg.get("gate_budget_mode")
    payload["wave_gate_command"] = cfg.get("wave_gate_command")
    payload["config_warnings"] = list(payload.get("config_warnings") or []) + (
        gate_settings_warnings(cfg) + overlapping_tickets_warnings(cfg)
    )
    overlap_mode = resolve_overlapping_tickets(cfg)
    if is_json or overlap_mode != "wait":
        payload["overlapping_tickets"] = overlap_mode


def _diff_target_path(header: str) -> str:
    """The new-side path of a `+++ b/<path>` header line, '' for a deleted file."""
    raw = header[4:].strip()
    if raw.startswith('"') and raw.endswith('"'):
        raw = raw[1:-1]
    return raw[2:] if raw.startswith("b/") else ""


def scan_test_sleep_calls(
    worktree: Path,
    base_ref: str,
    *,
    test_globs: list[str],
    head_ref: str = "HEAD",
    pin_to_head: bool = False,
) -> list[dict[str, Any]]:
    """Wall-clock sleep calls on lines the branch adds to files matching `test_globs`.

    Only added lines count, so sleeps already on the base are left alone. A line that is
    only a comment, or a `sleep(0)` that just yields, is not flagged. When the diff cannot
    be read the scan refuses with a `diff_unreadable` finding rather than passing.
    """
    mb_proc = subprocess.run(
        ["git", "-C", str(worktree), "merge-base", base_ref, head_ref],
        capture_output=True,
        text=True,
    )
    anchor = (
        mb_proc.stdout.strip() if mb_proc.returncode == 0 and mb_proc.stdout.strip() else base_ref
    )
    diff_cmd = ["git", "-C", str(worktree), "diff", "-U0", "-M", "--no-color", anchor]
    if pin_to_head:
        diff_cmd.append(head_ref)
    diff_proc = subprocess.run(diff_cmd, capture_output=True, text=True)
    if diff_proc.returncode != 0:
        return [
            {
                "path": "",
                "line": 0,
                "kind": "diff_unreadable",
                "detail": (
                    f"git diff against {base_ref} could not be read "
                    f"(exit {diff_proc.returncode}); the sleep check cannot pass unread."
                ),
            }
        ]
    findings: list[dict[str, Any]] = []
    cur_file = ""
    in_test_file = False
    new_line = 0
    # Lines still owed to the current hunk. Only outside a hunk can a line be a file
    # header: inside one, an added line that itself starts with "++" reads "+++".
    rem_old = rem_new = 0
    for line in diff_proc.stdout.splitlines():
        if rem_old <= 0 and rem_new <= 0:
            hunk = _HUNK_RE.match(line)
            if hunk:
                rem_old = int(hunk.group(1) if hunk.group(1) is not None else 1)
                new_line = int(hunk.group(2))
                rem_new = int(hunk.group(3) if hunk.group(3) is not None else 1)
            elif line.startswith("+++ "):
                cur_file = _diff_target_path(line)
                in_test_file = bool(cur_file) and matches_any_pattern(cur_file, test_globs)
            continue
        if line.startswith("\\"):
            continue
        if line.startswith("-"):
            rem_old -= 1
            continue
        if not line.startswith("+"):
            rem_old -= 1
            rem_new -= 1
            new_line += 1
            continue
        rem_new -= 1
        line_no = new_line
        new_line += 1
        if not in_test_file:
            continue
        added = line[1:]
        if added.lstrip().startswith(_COMMENT_PREFIXES):
            continue
        calls = _SLEEP_CALL_RE.findall(added)
        if not calls or len(calls) == len(_ZERO_SLEEP_RE.findall(added)):
            continue
        findings.append(
            {
                "path": cur_file,
                "line": line_no,
                "kind": "test_sleep_call",
                "detail": (
                    f"Wall-clock sleep added to a test file: {added.strip()[:120]} "
                    "(use a fake clock or event wait; pass --allow-test-sleep if it is required)"
                ),
            }
        )
    return findings


def preflight(
    args: argparse.Namespace,
    cfg: dict[str, Any],
    worktree: Path,
    base_ref: str,
    head_ref: str,
    pin_to_head: bool,
    test_globs: list[str],
) -> dict[str, Any]:
    """The speed facts `verify-gate` reports, before its command runs."""
    secs, mode, error = resolve_gate_budget(cfg)
    findings = (
        []
        if getattr(args, "allow_test_sleep", False)
        else scan_test_sleep_calls(
            worktree, base_ref, test_globs=test_globs, head_ref=head_ref, pin_to_head=pin_to_head
        )
    )
    return {
        "test_speed_findings": findings,
        "gate_budget_seconds": secs,
        "gate_budget_mode": mode,
        "gate_budget_error": error,
        "budget_exceeded": False,
    }


def apply_budget(speed: dict[str, Any], duration_seconds: float) -> bool:
    """Mark `speed` when the run went over budget. True when that must fail the gate."""
    budget = speed.get("gate_budget_seconds")
    speed["budget_exceeded"] = bool(budget is not None and duration_seconds > budget)
    return bool(speed["budget_exceeded"] and speed.get("gate_budget_mode") == "fail")


def receipt_fields(speed: dict[str, Any], passed: bool, cmd_exit_code: int) -> dict[str, Any]:
    """Budget fields for the gate receipt row; empty when no budget is set."""
    if speed.get("gate_budget_seconds") is None:
        return {}
    out: dict[str, Any] = {"budget_exceeded": bool(speed.get("budget_exceeded"))}
    if out["budget_exceeded"] and not passed and cmd_exit_code == 0:
        out["failure"] = "over budget"
    return out


def text_lines(speed: dict[str, Any]) -> list[str]:
    """Lines `verify-gate` prints in text mode about budgets and test sleeps."""
    lines: list[str] = []
    if speed.get("gate_budget_error"):
        lines.append(f"gate_budget_error: {speed['gate_budget_error']}")
    for finding in speed.get("test_speed_findings") or []:
        where = f"{finding['path']}:{finding['line']}" if finding.get("path") else "diff"
        lines.append(f"test_speed_findings: {where} {finding['detail']}")
    if speed.get("budget_exceeded"):
        verdict = "failing the gate" if speed.get("gate_budget_mode") == "fail" else "warn only"
        lines.append(
            f"WARNING: gate run went over its budget of {speed['gate_budget_seconds']}s "
            f"({verdict}). Prune or speed up slow tests."
        )
    return lines
