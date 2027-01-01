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

"""Wave overlap settings, peer reservations, and gate base checks."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

from coord_lib.path_policy import is_effective_sensitive_path


def resolve_overlapping_tickets(cfg: dict[str, Any]) -> str:
    if cfg.get("overlapping_tickets") == "together" and not overlapping_tickets_warnings(cfg):
        return "together"
    return "wait"


def overlapping_tickets_warnings(cfg: dict[str, Any]) -> list[str]:
    setting = cfg.get("overlapping_tickets", "wait")
    if setting not in ("wait", "together"):
        return ['overlapping_tickets must be "wait" or "together". Using "wait".']
    if setting == "together" and (cfg.get("auto_merge") is not True or cfg.get("dry_run")):
        return [
            'overlapping_tickets "together" requires auto_merge: true and dry_run: false. '
            'Using "wait".'
        ]
    return []


def explicit_dependencies(text: str) -> set[int]:
    prefixes = r"^[ \t]*(?:[-*] +)?(?:\*\*)?depends[ \t]+on[ \t]*:?(?:\*\*)?[ \t]*"
    references = r"((?:#\d+(?:[ \t]*(?:,|and|\+|/)[ \t]*)?)+)"
    return {
        int(issue)
        for match in re.finditer(prefixes + references, text, re.IGNORECASE | re.MULTILINE)
        for issue in re.findall(r"#(\d+)", match.group(1))
    }


def teammate_owned(assignees: list[str], teammates: set[str], owner: str) -> bool:
    return bool(teammates.intersection(assignees) and (not owner or owner not in assignees))


def remaining_backlog_locks(
    cfg: dict[str, Any],
    issues: list[dict[str, Any]],
    prs: dict[int, dict[str, Any]],
    requested_issues: list[int],
    in_flight: dict[str, list[int]],
    active: dict[str, list[int]],
    settled: dict[str, dict[str, Any]],
) -> tuple[dict[str, list[int]], dict[str, list[int]], dict[str, dict[str, Any]]]:
    teammates = {str(x) for x in (cfg.get("teammate_logins") or [])}
    owner = str(cfg.get("owner_login") or "").strip()
    teammate_issues = {
        row["number"] for row in issues if teammate_owned(row["assignees"], teammates, owner)
    }
    peer_issues = set(requested_issues) - teammate_issues
    peer_locks = peer_issues
    if prs:
        peer_locks = {
            number
            for number, pr in prs.items()
            if peer_issues.intersection(pr["related_issues"])
            and not teammate_issues.intersection(pr["related_issues"])
            and not pr.get("is_bot_pr")
            and pr.get("author") not in teammates
            and (pr.get("verified_local_gate_on_head") or (owner and pr.get("author") == owner))
        }

    def kept_locks(locks: dict[str, list[int]]) -> dict[str, list[int]]:
        kept = {}
        for path, owners in locks.items():
            remaining = (
                owners
                if is_effective_sensitive_path(path, cfg)
                else [n for n in owners if n not in peer_locks]
            )
            if remaining:
                kept[path] = remaining
        return kept

    in_flight = kept_locks(in_flight)
    return (
        in_flight,
        kept_locks(active),
        {path: info for path, info in settled.items() if path in in_flight},
    )


def report_backlog_header(cfg: dict[str, Any], result: dict[str, Any], *, as_json: bool) -> bool:
    warnings = overlapping_tickets_warnings(cfg)
    if as_json:
        result["overlapping_tickets"] = resolve_overlapping_tickets(cfg)
        if warnings:
            result["config_warnings"] = warnings
        print(json.dumps(result, indent=2))
        return True
    for warning in warnings:
        print(f"WARNING: {warning}", file=sys.stderr)
    if result["board_warning"]:
        print(f"WARNING (board fallback): {result['board_warning']}", file=sys.stderr)
    return False


def print_backlog_locks(
    active: dict[str, list[int]], settled: dict[str, dict[str, Any]], *, together: bool
) -> None:
    if active:
        print(f"\n=== ACTIVE_EDIT_FILE_LOCKS ({len(active)} files \N{EM DASH} hard lock) ===")
        for path, pr_nums in sorted(active.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            tag = " [OVERLAP!]" if len(pr_nums) > 1 else ""
            print(f"  {path} -> PRs {pr_nums}{tag}")
    if settled:
        status = "keep locked" if together else "depth-1 pre-stage ok"
        print(f"\n=== SETTLED_REVIEW_FILES ({len(settled)} files \N{EM DASH} {status}) ===")
        for path, info in sorted(settled.items()):
            print(f"  {path} -> PR #{info['pr']} ({info['head_branch']} @ {info['head_oid'][:7]})")


def git_rev_parse_commit(repo_dir: Path, ref: str) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
        capture_output=True,
        text=True,
    )
    return (proc.stdout.strip() or None) if proc.returncode == 0 else None


def git_merge_base(repo_dir: Path, ref_a: str, ref_b: str) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", ref_a, ref_b],
        capture_output=True,
        text=True,
    )
    return (proc.stdout.strip() or None) if proc.returncode == 0 else None


def check_live_pr_base(worktree: Path, branch: str, rows: list[dict[str, Any]]) -> None:
    """Do not use a stale tracking ref to decide whether a pull request can merge."""
    if not rows:
        return
    base_oid = None
    try:
        proc = subprocess.run(
            [
                "git",
                "-C",
                str(worktree),
                "ls-remote",
                "--refs",
                "--exit-code",
                "origin",
                f"refs/heads/{branch}",
            ],
            capture_output=True,
            text=True,
            timeout=12,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        )
        if proc.returncode == 0 and proc.stdout.strip():
            base_oid = proc.stdout.split()[0]
    except (OSError, subprocess.TimeoutExpired):
        pass
    ready = {"READY_TO_MERGE", "READY_FOR_MANUAL_MERGE", "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"}
    for row in rows:
        head = row["head_oid"]
        contains = bool(base_oid and head and git_merge_base(worktree, base_oid, head) == base_oid)
        row["live_base_oid"] = base_oid
        row["contains_origin_main"] = contains
        if not contains:
            row["merge_fast_path"] = False
        if row["next_action"] in ready:
            if not contains:
                row["next_action"] = "STALE_BASE_NEEDS_MERGE"
            elif not row["is_bot_pr"] and not row["verified_local_gate_on_head"]:
                row["next_action"] = "WAITING_LOCAL_GATE"


def gate_base_snapshot(
    worktree: Path,
    delivery_mode: str,
    configured_branch: str,
    requested_base: str | None,
    head: str,
) -> tuple[str, dict[str, str | None], str | None]:
    """Pin the configured base and any preview destination, and check HEAD against both."""
    local_ref = f"refs/heads/{configured_branch}"
    remote_ref = f"refs/remotes/origin/{configured_branch}"
    remote_oid = (
        git_rev_parse_commit(worktree, remote_ref)
        if delivery_mode in {"github_pr", "wave_preview"}
        else None
    )
    base_ref = remote_ref if remote_oid else local_ref
    refs = [base_ref]
    if delivery_mode == "wave_preview":
        preview = (requested_base or "").removeprefix("refs/heads/")
        if re.fullmatch(r"preview/wave-\d+", preview):
            base_ref = f"refs/heads/{preview}"
            refs.append(base_ref)
        elif preview.startswith("preview/"):
            return base_ref, {}, "Use --base preview/wave-<W> to verify against a preview base."
    base_oids = {ref: git_rev_parse_commit(worktree, ref) for ref in refs}
    for ref, oid in base_oids.items():
        if not oid:
            return base_ref, base_oids, f"Cannot resolve current base {ref}."
        if not head or git_merge_base(worktree, oid, head) != oid:
            return (
                base_ref,
                base_oids,
                f"HEAD does not contain current base {ref}. Merge it and rerun the gate.",
            )
    return base_ref, base_oids, None


def moved_gate_base(worktree: Path, snapshot: dict[str, str | None]) -> str | None:
    for ref, oid in snapshot.items():
        if git_rev_parse_commit(worktree, ref) != oid:
            return f"The base {ref} moved during verify-gate. Merge it and rerun the gate."
    return None
