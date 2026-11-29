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

"""Transition reason validation and locked runtime log appenders."""

from __future__ import annotations

import fcntl
import json
import os
import re
import unicodedata
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    BOUNCE_ORIGIN_BUCKETS,
    DEFAULT_RUNTIME_REL,
    _utc_now,
    _view_only,
    parse_iso_timestamp,
    update_gh_meta_cache,
)

MENTION_RE = re.compile(r"(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]*)")

TRANSITION_EVENTS: tuple[str, ...] = (
    "PLAN_APPROVED",
    "FAST_TRACK_APPROVED",
    "RED_TESTS_READY",
    "TESTS_CHANGES_NEEDED",
    "TESTS_APPROVED",
    "DRAFT_PR_OPEN",
    "LOCAL_PRE_PR_READY",
    "ADV_CHANGES_NEEDED",
    "ADV_REVIEW_CLEAN",
    "BOT_PR_ASSESSING",
    "BOT_PR_APPROVED",
    "BOT_PR_CONCERNS",
    "TAKEOVER",
    "BOUNCE",
    "REREVIEW_NEEDED",
    "BOUNCE_FIXED",
    "LOOP_CAP_REACHED",
    "REVIEW_CONFLICT",
    "LOOP_RESOLVED",
    "MERGED",
    "REOPENED",
)


def _runtime_dir_path(repo_root: Path) -> Path:
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    if _view_only():
        return runtime_dir
    runtime_dir.mkdir(parents=True, exist_ok=True)
    gitignore = runtime_dir / ".gitignore"
    if not gitignore.exists():
        gitignore.write_text("*\n", encoding="utf-8")
    return runtime_dir


def _board_file_path(repo_root: Path, explicit_path: str | None = None) -> Path:
    if explicit_path:
        return Path(explicit_path).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "board.jsonl"


def _transitions_file_path(repo_root: Path, explicit_path: str | None = None) -> Path:
    if explicit_path:
        return Path(explicit_path).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "transitions.jsonl"


def _append_board_entry(
    board_path: Path,
    *,
    author: str,
    message: str,
    issue_num: int | None = None,
    kind: str = "post",
    channel: str = "main",
) -> dict[str, Any]:
    raw_msg = message.strip()
    if issue_num is not None and f"[#{issue_num}]" not in raw_msg:
        formatted_text = f"[#{issue_num}] {raw_msg}"
    else:
        formatted_text = raw_msg
    mentions = sorted(set(MENTION_RE.findall(formatted_text)))

    board_path.parent.mkdir(parents=True, exist_ok=True)
    with board_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            max_seq = 0
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                    max_seq = max(max_seq, int(obj.get("seq") or 0))
                except (ValueError, json.JSONDecodeError):
                    continue
            entry: dict[str, Any] = {
                "seq": max_seq + 1,
                "time": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%d %H:%M:%S UTC"),
                "agent": author.strip(),
                "kind": kind or "post",
                "channel": channel or "main",
                "issue": issue_num,
                "mentions": mentions,
                "text": formatted_text,
            }
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    return entry


# Events that send work back. Each must say why: a cause and the finding in a sentence.
CHANGE_REQUEST_EVENTS = ("TESTS_CHANGES_NEEDED", "ADV_CHANGES_NEEDED", "BOUNCE")
# The causes in order of preference: take the first one that explains the finding.
# CODE_BUG comes last, for when no earlier cause explains it.
CAUSE_ORDER = ("SPEC", "PLAN", "WEAK_TESTS", "INFRA", "CODE_BUG")
_CAUSE_HELP = (
    "the cause: the first of " + ", ".join(CAUSE_ORDER) + " that explains the finding "
    "(CODE_BUG only when no earlier cause explains it)"
)


_NAMES_A_THING_RE = re.compile(r"\d|[A-Za-z][./_][A-Za-z]|[`()#]|[a-z][A-Z]")
# The review events that may carry a round number, and the highest round accepted.
REVIEW_ROUND_EVENTS = (
    "TESTS_CHANGES_NEEDED",
    "TESTS_APPROVED",
    "ADV_CHANGES_NEEDED",
    "ADV_REVIEW_CLEAN",
)
MAX_REVIEW_ROUND = 99


def names_a_finding(reason: str) -> bool:
    """True when the text says what was found and is not just a label.

    The check looks at the shape of the text, not at its wording. A finding has at least
    four different words, or three when one of them names a thing: a file, a number, an
    identifier. The tool's own labels (event names and causes) and a leading round label
    do not count as words, and a repeated word counts once. So "Round 1", "BOT_BLOCKER",
    "fix it" and "see the review" name nothing, and "Typo in README.md" does. Any script
    and any case counts; a script written without spaces is counted by its letters.

    It cannot tell a vague sentence from a concrete one: "The tests need changes." passes.
    """
    text = re.sub(
        r"^\s*round\s*\d+\s*[:.,)\-\u2013\u2014]*\s*", "", str(reason or ""), flags=re.IGNORECASE
    )
    own_labels = {*TRANSITION_EVENTS, *BOUNCE_ORIGIN_BUCKETS, *cli_attr("GATE2_ORIGIN_BUCKETS")}
    seen: set[str] = set()
    words = 0
    letters = 0
    names_a_thing = False
    for raw in text.split():
        token = raw.strip(".,;:!?\"'")
        if token.upper() in own_labels:
            continue
        if _NAMES_A_THING_RE.search(token):
            names_a_thing = True
        count = sum(1 for ch in token if ch.isalpha())
        key = token.casefold()
        if not count or key in seen:
            continue
        seen.add(key)
        letters += count
        unspaced = sum(1 for ch in token if unicodedata.category(ch) == "Lo")
        words += max(1, unspaced // 2)
    return letters >= 10 and (words >= 4 or (words >= 3 and names_a_thing))


def _append_transition_entry(
    transitions_path: Path,
    *,
    issue: int,
    event: str,
    pr: int | None = None,
    head_oid: str = "",
    agent: str = "coordinator",
    reason: str = "",
    origin: str = "",
    forced: bool = False,
    round_num: int | None = None,
    test_category: str = "",
    trigger: str = "",
) -> dict[str, Any]:
    if issue <= 0:
        raise SystemExit("transition requires --issue > 0")
    if pr is not None and pr <= 0:
        raise SystemExit("transition --pr must be > 0 when provided")
    norm_event = event.strip().upper()
    if norm_event not in TRANSITION_EVENTS:
        raise SystemExit(
            f"Invalid transition event {event!r}; expected one of {', '.join(TRANSITION_EVENTS)}"
        )
    norm_origin = origin.strip().upper()
    # Gate 2 test-review findings have their own origin list; every other event uses the
    # five bounce origins.
    allowed_origins = (
        (*cli_attr("GATE2_ORIGIN_BUCKETS"), *BOUNCE_ORIGIN_BUCKETS)
        if norm_event == "TESTS_CHANGES_NEEDED"
        else BOUNCE_ORIGIN_BUCKETS
    )
    if norm_origin and norm_origin not in allowed_origins:
        raise SystemExit(
            f"Invalid --origin {origin!r} for {norm_event}; expected one of "
            f"{', '.join(allowed_origins)}"
        )
    norm_category = test_category.strip().upper()
    norm_trigger = re.sub(r"[^A-Za-z0-9_]+", "_", trigger.strip()).strip("_").upper()
    if norm_event == "TESTS_CHANGES_NEEDED" and norm_origin in cli_attr("GATE2_ORIGIN_BUCKETS"):
        if norm_category and norm_category != norm_origin:
            raise SystemExit(
                f"Two different kinds of test gap were given: --origin {norm_origin} and "
                f"--test-category {norm_category}. Give the kind once, with --test-category, "
                "and the cause with --origin."
            )
        # The older way: the kind of test gap given as the cause. File it where it belongs.
        norm_category = norm_category or norm_origin
        norm_origin = "WEAK_TESTS"
    if norm_category and (
        norm_event != "TESTS_CHANGES_NEEDED"
        or norm_category not in cli_attr("GATE2_ORIGIN_BUCKETS")
    ):
        raise SystemExit(
            f"--test-category is for TESTS_CHANGES_NEEDED only and must be one of "
            f"{', '.join(cli_attr('GATE2_ORIGIN_BUCKETS'))}"
        )
    if round_num is not None and not 1 <= round_num <= MAX_REVIEW_ROUND:
        raise SystemExit(f"transition --round must be between 1 and {MAX_REVIEW_ROUND}")
    if round_num is not None and norm_event not in REVIEW_ROUND_EVENTS:
        raise SystemExit(
            f"--round is for the review events only ({', '.join(REVIEW_ROUND_EVENTS)}); "
            f"leave it out for {norm_event}."
        )
    if norm_trigger and norm_event != "BOUNCE":
        raise SystemExit(f"--trigger is for BOUNCE only; leave it out for {norm_event}.")
    if norm_event in CHANGE_REQUEST_EVENTS:
        # A change request that does not say why cannot be learned from later.
        if not norm_origin:
            raise SystemExit(f"{norm_event} needs --origin, {_CAUSE_HELP}.")
        if not names_a_finding(reason):
            raise SystemExit(
                f"{norm_event} needs --reason with one sentence that names the finding: what "
                'is wrong and where. A label such as "Round 1" or "BOT_BLOCKER" is not a '
                "finding."
            )
        if norm_event != "BOUNCE" and round_num is None:
            raise SystemExit(f"{norm_event} needs --round with the review round number.")

    transitions_path.parent.mkdir(parents=True, exist_ok=True)
    with transitions_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            max_seq = 0
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                    max_seq = max(max_seq, int(obj.get("seq") or 0))
                except (ValueError, json.JSONDecodeError):
                    continue
            entry: dict[str, Any] = {
                "seq": max_seq + 1,
                "ts": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
                "issue": int(issue),
                "pr": int(pr) if pr is not None else None,
                "event": norm_event,
                "head_oid": head_oid.strip(),
                "agent": agent.strip() or "coordinator",
                "reason": reason.strip(),
            }
            if norm_origin:
                entry["origin"] = norm_origin
            if round_num is not None:
                entry["round"] = int(round_num)
            if norm_category:
                entry["test_category"] = norm_category
            if norm_trigger:
                entry["trigger"] = norm_trigger
            if forced:
                # The check that normally guards this event was skipped by hand. The
                # reason field says why.
                entry["forced"] = True
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    return entry


def _format_default_transition_message(tr: dict[str, Any]) -> str:
    parts = [f"[#{tr['issue']}]", str(tr["event"])]
    if tr.get("pr"):
        parts.append(f"PR #{tr['pr']}")
    if tr.get("head_oid"):
        parts.append(f"head={tr['head_oid']}")
    if tr.get("origin"):
        parts.append(f"ORIGIN:{tr['origin']}")
    msg = " ".join(parts)
    if tr.get("reason"):
        msg = f"{msg} — {tr['reason']}"
    return msg


GATE2_ORIGIN_BUCKETS = ("MOCK_DRIFT", "MISSING_AC", "WEAK_ASSERTION", "ASYMMETRY", "RACE_CLOCK")


def _compact_expired_runtime_records(repo_root: Path, cfg: dict[str, Any]) -> dict[str, int]:
    """Archive completed MERGED ticket rows older than merged_retention_hours into archive.jsonl."""
    raw_hours = cfg.get("merged_retention_hours", 24)
    try:
        retention_hours = float(raw_hours) if raw_hours is not None else 24.0
    except (TypeError, ValueError):
        retention_hours = 24.0
    if retention_hours <= 0:
        return {"archived_issues": 0, "archived_rows": 0}

    runtime_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    tr_path = runtime_dir / "transitions.jsonl"
    if not tr_path.is_file():
        return {"archived_issues": 0, "archived_rows": 0}

    now = cli_attr("_utc_now", _utc_now)()
    cutoff_seconds = retention_hours * 3600.0

    tr_rows: list[tuple[str, dict[str, Any] | None]] = []
    latest_by_issue: dict[int, tuple[str, datetime | None, int]] = {}
    for idx, ln in enumerate(tr_path.read_text(encoding="utf-8").splitlines()):
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            tr_rows.append((ln, None))
            continue
        tr_rows.append((ln, obj))
        iss = int(obj.get("issue") or 0)
        if iss <= 0:
            continue
        ev = str(obj.get("event") or "").upper()
        dt = parse_iso_timestamp(str(obj.get("ts") or ""))
        seq = int(obj.get("seq") or idx)
        prev = latest_by_issue.get(iss)
        if prev is None or seq >= prev[2]:
            latest_by_issue[iss] = (ev, dt, seq)

    expired_issues: set[int] = set()
    for iss, (ev, dt, _) in latest_by_issue.items():
        if ev == "MERGED" and dt is not None and (now - dt).total_seconds() > cutoff_seconds:
            expired_issues.add(iss)

    if not expired_issues:
        return {"archived_issues": 0, "archived_rows": 0}

    archive_path = runtime_dir / "archive.jsonl"
    bd_path = runtime_dir / "board.jsonl"
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    archived_entries: list[str] = []
    kept_tr_lines: list[str] = []

    tombstone_patch: dict[str, dict[str, Any]] = {}
    for raw_ln, obj in tr_rows:
        if obj is not None and int(obj.get("issue") or 0) in expired_issues:
            iss_num = int(obj["issue"])
            if str(obj.get("event") or "").upper() == "MERGED":
                tombstone_patch[str(iss_num)] = {
                    "terminal": True,
                    "merged_pr": obj.get("pr"),
                    "merged_at": obj.get("ts") or now_iso,
                    "seq": obj.get("seq"),
                }
            archived_entries.append(
                json.dumps({"archive_kind": "transition", "archived_at": now_iso, **obj})
            )
        else:
            kept_tr_lines.append(raw_ln)

    kept_bd_lines: list[str] = []
    has_bd = bd_path.is_file()
    if has_bd:
        for raw_ln in bd_path.read_text(encoding="utf-8").splitlines():
            if not raw_ln.strip():
                continue
            try:
                b_obj = json.loads(raw_ln)
            except json.JSONDecodeError:
                kept_bd_lines.append(raw_ln)
                continue
            b_iss = int(b_obj.get("issue") or 0)
            if b_iss in expired_issues:
                archived_entries.append(
                    json.dumps({"archive_kind": "board", "archived_at": now_iso, **b_obj})
                )
            else:
                kept_bd_lines.append(raw_ln)

    runtime_dir.mkdir(parents=True, exist_ok=True)
    with archive_path.open("a+", encoding="utf-8") as arch_fh:
        fcntl.flock(arch_fh.fileno(), fcntl.LOCK_EX)
        try:
            if archived_entries:
                arch_fh.seek(0, os.SEEK_END)
                arch_fh.write("\n".join(archived_entries) + "\n")
                arch_fh.flush()
            tr_tmp = runtime_dir / ".transitions.jsonl.tmp"
            tr_tmp.write_text(
                ("\n".join(kept_tr_lines) + "\n") if kept_tr_lines else "",
                encoding="utf-8",
            )
            tr_tmp.replace(tr_path)
            if has_bd:
                bd_tmp = runtime_dir / ".board.jsonl.tmp"
                bd_tmp.write_text(
                    ("\n".join(kept_bd_lines) + "\n") if kept_bd_lines else "",
                    encoding="utf-8",
                )
                bd_tmp.replace(bd_path)
        finally:
            fcntl.flock(arch_fh.fileno(), fcntl.LOCK_UN)

    if tombstone_patch:
        cli_attr("update_gh_meta_cache", update_gh_meta_cache)(
            repo_root, tombstones=tombstone_patch
        )

    return {"archived_issues": len(expired_issues), "archived_rows": len(archived_entries)}
