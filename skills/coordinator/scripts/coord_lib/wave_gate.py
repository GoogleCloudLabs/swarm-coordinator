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
for the integrated wave and complete wave ticket set.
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
    RemoteRepoInfo,
    _configured_base_branch,
    _gh_env,
    _profiles,
    _runtime_context,
    _utc_now,
    _view_only,
)
from coord_lib.gate_settings import resolve_wave_gate_command
from coord_lib.overlap_policy import resolve_overlapping_tickets
from coord_lib.pr_enrichment import _default_worktree
from coord_lib.transitions import _runtime_dir_path
from coord_lib.worktrees_gates import (
    _read_gate_receipt_map,
    _read_head_oid,
    _resolve_gate_timeout_seconds,
    run_gate_command,
)

WAVE_RECEIPTS_NAME = "wave_receipts.jsonl"


def _wave_receipts_path(repo_root: Path) -> Path:
    return _runtime_dir_path(repo_root) / WAVE_RECEIPTS_NAME


class JointReviewError(ValueError):
    """The requested wave cannot close on the current base."""


def _git(repo_root: Path, *args: str) -> str | None:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), *args],
            capture_output=True,
            text=True,
            errors="surrogateescape",
            timeout=15,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return proc.stdout if proc.returncode == 0 else None


def _is_oid(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", value))


def _is_ancestor(repo_root: Path, before: Any, after: str) -> bool:
    return _is_oid(before) and _git(repo_root, "merge-base", "--is-ancestor", before, after) == ""


def joint_review_target(
    repo_root: Path, cfg: dict[str, Any], wave: int | None, issues: list[int] | None
) -> dict[str, Any]:
    """Pin the supplied ticket set to the configured base or pre-batch preview."""
    if (
        type(wave) is not int
        or wave < 1
        or not isinstance(issues, list)
        or not issues
        or any(type(issue) is not int or issue < 1 for issue in issues)
    ):
        raise JointReviewError("Joint review requires --wave and every --issue (positive numbers).")
    target = {"wave": wave, "issues": sorted(set(issues))}
    if len(target["issues"]) == 1:
        return target
    mode = cfg.get("delivery_mode")
    branch = f"preview/wave-{wave}" if mode == "wave_preview" else _configured_base_branch(cfg)
    ref = f"refs/heads/{branch}"
    local = mode in {"local_branch", "wave_preview"}
    cmd = (
        ["show-ref", "--verify", "--hash", ref]
        if local
        else ["ls-remote", "--refs", "--exit-code", "origin", ref]
    )
    fields = (_git(repo_root, *cmd) or "").split()
    if not fields or not _is_oid(fields[0]) or fields[1:] != ([] if local else [ref]):
        source = branch if local else f"origin/{branch}"
        raise JointReviewError(f"Could not resolve live base {source} for joint review.")
    head = fields[0]
    if not local and _git(repo_root, "cat-file", "-e", f"{head}^{{commit}}") is None:
        if (
            _view_only()
            or _git(repo_root, "fetch", "--no-tags", "--no-write-fetch-head", "origin", head)
            is None
        ):
            raise JointReviewError(f"Fetch origin/{branch} before checking joint review.")
    return dict(target, branch=branch, head_oid=head)


def _valid_reviewer(wave: int, name: Any) -> bool:
    return isinstance(name, str) and bool(
        re.fullmatch(rf"joint-rev-w{wave}(?:-[0-9]+)?", name, re.IGNORECASE | re.ASCII)
    )


def _ticket_branch(name: Any) -> tuple[int, bool] | None:
    match = re.fullmatch(r"feat/([1-9][0-9]*)-(.+)", str(name or ""))
    return (int(match[1]), match[2] == "joint-fix") if match else None


def _merged_ticket_prs(
    repo_root: Path, remote: RemoteRepoInfo, gh_cli: str, branch: str
) -> list[dict[str, Any]]:
    try:
        proc = subprocess.run(
            [
                gh_cli,
                "pr",
                "list",
                "--repo",
                remote.gh_repo_arg,
                "--state",
                "merged",
                "--base",
                branch,
                "--limit",
                "100",
                "--json",
                "headRefName,headRefOid,mergeCommit,isCrossRepository",
            ],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=15,
            env=_gh_env(),
        )
        rows = json.loads(proc.stdout) if proc.returncode == 0 else []
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return []
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _diff_paths(repo_root: Path, before: str, after: str) -> set[str] | None:
    paths = _git(repo_root, "diff", "--name-only", "--no-renames", "-z", before, after)
    return set(filter(None, paths.split("\0"))) if paths is not None else None


def _local_branch_paths(repo_root: Path, ref: str, head: str) -> set[str] | None:
    if not ref.startswith("refs/heads/"):
        return None
    starts = _git(
        repo_root, "reflog", "show", "--format=%H", "--grep-reflog=^branch: Created ", ref
    )
    forks = (starts or "").splitlines()
    if forks and _is_ancestor(repo_root, forks[-1], head):
        return _diff_paths(repo_root, forks[-1], head)
    return None


def _landed_wave_paths(
    repo_root: Path,
    target: dict[str, Any],
    reviewed: str,
    hosted: tuple[RemoteRepoInfo, str] | None,
) -> list[str] | None:
    """Prove ticket landings and capture the files changed by the landed heads.

    A normal integration merge gives its exact first-parent diff. A fast-forward
    has no such boundary, so use its passing gate or locally recorded fork.
    """
    refs = _git(
        repo_root,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads/feat/",
        "refs/remotes/origin/feat/",
    )
    if refs is None:
        raise JointReviewError("Could not list ticket branches for joint review.")
    issues = set(target["issues"])
    needed = {(issue, False) for issue in issues}
    landed: dict[tuple[int, bool], list[tuple[str, str | None, str]]] = {}
    branches: dict[str, tuple[str, str]] = {}
    for line in refs.splitlines():
        ref, _, head = line.partition(" ")
        name = ref.removeprefix("refs/heads/").removeprefix("refs/remotes/origin/")
        # A stale remote-tracking copy must not hide an unlanded local head.
        branches.setdefault(name, (ref, head))
    for name, (ref, head) in branches.items():
        key = _ticket_branch(name)
        if key is None or key[0] not in issues:
            continue
        if key[1]:
            needed.add(key)
        if _is_ancestor(repo_root, head, reviewed):
            history = _git(
                repo_root,
                "log",
                "--first-parent",
                "--ancestry-path",
                "--reverse",
                "--format=%H %P",
                f"{head}..{reviewed}",
            )
            first = (history or "").splitlines()
            commit = first[0].split() if first else []
            merge = commit[0] if head in commit[2:] else None
            landed.setdefault(key, []).append((head, merge, ref))

    if hosted and needed - landed.keys():
        for row in _merged_ticket_prs(repo_root, *hosted, target["branch"]):
            name = str(row.get("headRefName") or "")
            key = _ticket_branch(name)
            head = row.get("headRefOid")
            current_ref, current_head = branches.get(name, ("", ""))
            if current_ref.startswith("refs/heads/") and head != current_head:
                continue
            merge_commit = row.get("mergeCommit")
            merge = merge_commit.get("oid") if isinstance(merge_commit, dict) else None
            if (
                key in needed
                and _is_oid(head)
                and row.get("isCrossRepository") is False
                and _is_ancestor(repo_root, merge, reviewed)
            ):
                landed.setdefault(key, []).append((head, merge, current_ref))

    missing = needed - landed.keys()
    if missing:
        labels = ", ".join(
            f"#{issue}{' joint fix' if fix else ''}" for issue, fix in sorted(missing)
        )
        raise JointReviewError(f"Joint review cannot prove {labels} landed in the reviewed commit.")

    files: set[str] = set()
    gates = None
    for (issue, _), commits in landed.items():
        for head, merge, ref in commits:
            paths = _diff_paths(repo_root, f"{merge}^1", merge) if merge else None
            if paths is None:
                if gates is None:
                    gates = _read_gate_receipt_map(repo_root)
                gate = gates.get(head, {})
                if gate.get("issue") == issue and gate.get("changed_files"):
                    paths = set(gate["changed_files"])
                else:
                    paths = _local_branch_paths(repo_root, ref, head)
            if paths is None:
                return None
            files.update(paths)
    return sorted(files)


def _allows_reviewed_head(repo_root: Path, reviewed: Any, live: str, paths: Any) -> bool:
    if reviewed == live:
        return True
    if (
        not isinstance(paths, list)
        or not all(isinstance(path, str) for path in paths)
        or not _is_ancestor(repo_root, reviewed, live)
    ):
        return False
    later = _git(
        repo_root,
        "log",
        "--format=",
        "--name-only",
        "--no-renames",
        "-z",
        "--diff-merges=first-parent",
        f"{reviewed}..{live}",
    )
    return later is not None and set(paths).isdisjoint(later.split("\0"))


def require_joint_review(repo_root: Path, target: dict[str, Any]) -> dict[str, Any]:
    """Return the newest clean receipt that still covers the live target."""
    if len(target["issues"]) == 1:
        return target
    path = repo_root / DEFAULT_RUNTIME_REL / WAVE_RECEIPTS_NAME
    try:
        with path.open(encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_SH)
            lines = fh.readlines()
        for line in reversed(lines):
            row = json.loads(line) if line.strip() else None
            if not isinstance(row, dict) or any(
                row.get(key) != target[key] for key in ("wave", "issues", "branch")
            ):
                continue
            # Older receipts did not require proof that the tickets landed.
            if (
                row.get("passed") is True
                and row.get("joint_review_clean") is True
                and _valid_reviewer(target["wave"], row.get("joint_reviewer"))
                and _is_ancestor(repo_root, row.get("head_oid"), target["head_oid"])
                and _allows_reviewed_head(
                    repo_root,
                    row.get("reviewed_head_oid"),
                    target["head_oid"],
                    row.get("wave_files"),
                )
            ):
                return row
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
    repo_root, cfg, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    command, cmd_error = resolve_wave_gate_command(cfg)
    if cmd_error:
        return _refuse(args, cmd_error)
    _, graph_cmd, graph_errors = _profiles.resolve_semantic_graph_settings(cfg)
    if graph_errors:
        return _refuse(args, "; ".join(graph_errors))
    together = resolve_overlapping_tickets(cfg) == "together"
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
            if len(joint["issues"]) == 1:
                if reviewed_head is not None or reviewer is not None:
                    return _refuse(args, "A one-ticket wave does not need a joint review receipt.")
                joint = {}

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

    review_fields: dict[str, Any] = {}
    if joint:
        if reviewed_head is None:
            if reviewer is not None:
                return _refuse(args, "--reviewer requires --joint-clean <SHA>.")
            try:
                receipt = require_joint_review(repo_root, joint)
            except JointReviewError as exc:
                return _refuse(args, str(exc))
            payload = dict(receipt, ok=True, skipped=False, receipt_recorded=False)
            return _emit(args, payload, 0)
        if branch != joint["branch"] or head != joint["head_oid"]:
            return _refuse(args, f"Check out the live target {joint['branch']} first.")
        if not _valid_reviewer(joint["wave"], reviewer):
            return _refuse(args, f"Use --reviewer joint-rev-w{joint['wave']}[-<K>] for this wave.")
        if not _is_ancestor(repo_root, reviewed_head, head):
            return _refuse(args, "The reviewed commit must be an ancestor of the live base.")
        try:
            hosted = (remote, gh_cli) if cfg.get("delivery_mode") == "github_pr" else None
            paths = _landed_wave_paths(repo_root, joint, reviewed_head, hosted)
        except (JointReviewError, OSError, ValueError) as exc:
            return _refuse(args, str(exc))
        if not _allows_reviewed_head(repo_root, reviewed_head, head, paths):
            return _refuse(args, "The live base changed wave files or their paths are unknown.")
        review_fields = {
            "joint_reviewer": reviewer,
            "reviewed_head_oid": reviewed_head,
            "wave_files": paths,
        }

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
        **review_fields,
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
