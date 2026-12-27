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

import contextlib
import errno
import fcntl
import json
import os
import re
import stat
import tempfile
import unicodedata
from collections import Counter
from collections.abc import Iterator, Sequence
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


RUNTIME_LOCK_NAME = "runtime.lock"
SEQ_STATE_NAME = "seq_state.json"
COMPACTION_JOURNAL_NAME = "compaction_journal.json"


@contextlib.contextmanager
def _dedicated_file_lock(target_path: Path) -> Iterator[None]:
    """Hold an exclusive flock on a stable, never-unlinked `<name>.lock` beside target_path."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = target_path.with_name(f"{target_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


@contextlib.contextmanager
def _runtime_lock(runtime_dir: Path) -> Iterator[None]:
    """Hold an exclusive flock on a stable, never-unlinked lockfile in runtime_dir."""
    runtime_dir.mkdir(parents=True, exist_ok=True)
    lock_path = runtime_dir / RUNTIME_LOCK_NAME
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def _safe_seq_int(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    try:
        parsed = int(val)
    except (TypeError, ValueError):
        return 0
    return parsed if parsed > 0 else 0


def _archive_row_matches_stream(obj: dict[str, Any], stream: str) -> bool:
    kind = obj.get("archive_kind")
    if kind is not None:
        return str(kind) == ("board" if stream == "board" else "transition")
    if stream == "transitions":
        return "event" in obj
    return "text" in obj and "event" not in obj


def _max_seq_in_jsonl(path: Path, *, stream: str | None = None) -> int:
    if not path.is_file():
        return 0
    max_seq = 0
    with path.open("r", encoding="utf-8") as fh:
        for ln in fh:
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except (ValueError, json.JSONDecodeError):
                continue
            if not isinstance(obj, dict):
                continue
            if stream is not None and not _archive_row_matches_stream(obj, stream):
                continue
            max_seq = max(max_seq, _safe_seq_int(obj.get("seq")))
    return max_seq


def _read_seq_state(seq_state_path: Path) -> dict[str, int]:
    state = {"board": 0, "transitions": 0}
    if not seq_state_path.is_file():
        return state
    try:
        raw = json.loads(seq_state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return state
    if not isinstance(raw, dict):
        return state
    return {
        "board": _safe_seq_int(raw.get("board")),
        "transitions": _safe_seq_int(raw.get("transitions")),
    }


_DIR_FSYNC_UNSUPPORTED_ERRNOS: frozenset[int] = frozenset(
    getattr(errno, name)
    for name in (
        "EINVAL",
        "EACCES",
        "EPERM",
        "ENOTSUP",
        "EOPNOTSUPP",
        "EBADF",
        "EISDIR",
        "ENOSYS",
    )
    if hasattr(errno, name)
)


def _fsync_parent_dir(dir_path: Path) -> None:
    """Best-effort fsync of a parent directory after os.replace."""
    try:
        dir_fd = os.open(dir_path, getattr(os, "O_RDONLY", 0))
    except OSError as exc:
        if exc.errno in _DIR_FSYNC_UNSUPPORTED_ERRNOS or os.name != "posix":
            return
        raise
    try:
        os.fsync(dir_fd)
    except OSError as exc:
        if exc.errno in _DIR_FSYNC_UNSUPPORTED_ERRNOS or os.name != "posix":
            return
        raise
    finally:
        os.close(dir_fd)


def _atomic_write_text(target_path: Path, content: str) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    target_mode: int | None = None
    if target_path.exists():
        try:
            target_mode = stat.S_IMODE(target_path.stat().st_mode)
        except OSError:
            target_mode = None
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=target_path.parent,
            prefix=f".{target_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_fh:
            tmp_path = Path(tmp_fh.name)
            tmp_fh.write(content)
            tmp_fh.flush()
            os.fsync(tmp_fh.fileno())
        if target_mode is not None:
            os.chmod(tmp_path, target_mode)
        os.replace(tmp_path, target_path)
        tmp_path = None
        _fsync_parent_dir(target_path.parent)
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def _compute_next_seq_and_state(
    runtime_dir: Path, *, stream: str, active_path: Path
) -> tuple[int, dict[str, int]]:
    state = _read_seq_state(runtime_dir / SEQ_STATE_NAME)
    archive_path = runtime_dir / "archive.jsonl"
    current_max = max(
        state[stream],
        _max_seq_in_jsonl(active_path),
        _max_seq_in_jsonl(archive_path, stream=stream),
    )
    next_seq = current_max + 1
    next_state = dict(state)
    next_state[stream] = next_seq
    return next_seq, next_state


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

    runtime_dir = board_path.parent
    with _runtime_lock(runtime_dir):
        _finish_pending_compaction_journal(runtime_dir)
        next_seq, next_state = _compute_next_seq_and_state(
            runtime_dir, stream="board", active_path=board_path
        )
        entry: dict[str, Any] = {
            "seq": next_seq,
            "time": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%d %H:%M:%S UTC"),
            "agent": author.strip(),
            "kind": kind or "post",
            "channel": channel or "main",
            "issue": issue_num,
            "mentions": mentions,
            "text": formatted_text,
        }
        with board_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        _atomic_write_text(runtime_dir / SEQ_STATE_NAME, json.dumps(next_state, indent=2) + "\n")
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
FOCUS_EVENTS: tuple[str, ...] = ("ADV_REVIEW_CLEAN", "ADV_CHANGES_NEEDED")
MAX_FOCUS_ITEMS = 3
MAX_FOCUS_NOTE_LEN = 200
MAX_FOCUS_REASON_TOTAL_LEN = 240
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_URI_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def _same_commit_oid(a: str, b: str) -> bool:
    la = str(a or "").strip().lower()
    lb = str(b or "").strip().lower()
    return len(la) >= 7 and len(lb) >= 7 and (la.startswith(lb) or lb.startswith(la))


def _truncate_focus_text(text: str, max_len: int) -> str:
    if max_len <= 0 or len(text) <= max_len:
        return text
    if max_len <= 3:
        return text[:max_len]
    cut = text[: max_len - 3]
    last_space = cut.rfind(" ")
    if last_space > (max_len - 3) // 2:
        cut = cut[:last_space]
    return cut.rstrip(" ,;:") + "..."


def clean_focus_note(raw: Any, *, max_len: int = MAX_FOCUS_NOTE_LEN) -> str:
    """Strip control characters, collapse whitespace, and cap length at a word boundary."""
    stripped = _CONTROL_CHARS_RE.sub(" ", str(raw or ""))
    collapsed = " ".join(stripped.split())
    return _truncate_focus_text(collapsed, max_len)


def format_focus_reason(
    note: str,
    *,
    line: int | None = None,
    prior_commit: str | None = None,
    sanitizer: Any = None,
) -> str:
    """Clean, length-cap, and format one reviewer focus sentence."""
    cleaned = clean_focus_note(note, max_len=MAX_FOCUS_NOTE_LEN)
    sanitized = str(sanitizer(cleaned) or "") if sanitizer is not None else cleaned
    body = clean_focus_note(sanitized or cleaned, max_len=MAX_FOCUS_NOTE_LEN)
    if not body:
        return ""
    is_pos_line = isinstance(line, int) and not isinstance(line, bool) and line > 0
    prefix = f"Line {line}: " if is_pos_line else ""
    short_commit = str(prior_commit or "").strip()
    suffix = f" (written for {short_commit[:7]})" if short_commit else ""
    budget = MAX_FOCUS_REASON_TOTAL_LEN - len(prefix) - len(suffix)
    if budget > 0 and len(body) > budget:
        body = clean_focus_note(body, max_len=budget)
    return f"{prefix}{body}{suffix}"


def extract_stored_focus_items(raw_focus: Any) -> list[dict[str, Any]]:
    """Read validated focus items from a stored transition row."""
    if not isinstance(raw_focus, list):
        return []
    items: list[dict[str, Any]] = []
    for raw in raw_focus:
        if len(items) >= MAX_FOCUS_ITEMS:
            break
        if not isinstance(raw, dict):
            continue
        path = normalize_focus_path(raw.get("path") or raw.get("file"))
        raw_line = raw.get("line")
        if not path or isinstance(raw_line, bool) or not isinstance(raw_line, int) or raw_line <= 0:
            continue
        note = clean_focus_note(raw.get("note") or raw.get("why") or raw.get("text"))
        if not note:
            continue
        items.append({"path": path, "line": raw_line, "note": note})
    return items


def index_reviewer_focus(
    focus_items: Sequence[dict[str, Any]] | None,
    prior_commit: str | None = None,
    *,
    sanitizer: Any = None,
) -> dict[str, tuple[int, list[str]]]:
    """Map normalized repo path -> (first_rank_idx, [formatted_focus_reasons])."""
    indexed: dict[str, tuple[int, list[str]]] = {}
    if not focus_items:
        return indexed
    rank_idx = 0
    for item in focus_items[:MAX_FOCUS_ITEMS]:
        if not isinstance(item, dict):
            continue
        path = normalize_focus_path(item.get("path") or item.get("file"))
        if not path:
            continue
        raw_line = item.get("line")
        is_pos = isinstance(raw_line, int) and not isinstance(raw_line, bool) and raw_line > 0
        line_val = raw_line if is_pos else None
        reason = format_focus_reason(
            str(item.get("note") or item.get("why") or item.get("text") or ""),
            line=line_val,
            prior_commit=prior_commit,
            sanitizer=sanitizer,
        )
        if not reason:
            continue
        if path not in indexed:
            indexed[path] = (rank_idx, [reason])
            rank_idx += 1
        elif reason not in indexed[path][1]:
            indexed[path][1].append(reason)
    return indexed


def normalize_focus_path(raw: Any) -> str:
    """Validate and normalize a repo-relative POSIX path for reviewer focus items."""
    if not isinstance(raw, str):
        return ""
    if _CONTROL_CHARS_RE.search(raw):
        return ""
    text = raw.strip()
    if not text:
        return ""
    if (
        text.startswith(("/", "\\", "~"))
        or _WINDOWS_DRIVE_RE.match(text)
        or _URI_SCHEME_RE.match(text)
        or ":" in text
    ):
        return ""
    text = text.replace("\\", "/")
    while text.startswith("./"):
        text = text.removeprefix("./")
    if not text or text.startswith("/"):
        return ""
    parts = [seg for seg in text.split("/") if seg]
    if not parts or any(seg in {".", ".."} for seg in parts):
        return ""
    return "/".join(parts)


def parse_focus_arg(raw: str) -> dict[str, Any]:
    """Parse one `--focus "path:line: what to check"` value or raise SystemExit."""
    if not isinstance(raw, str) or not raw.strip():
        raise SystemExit('--focus requires "path:line: what to check".')
    lead = raw.lstrip()
    if (
        lead.startswith(("/", "\\", "~"))
        or _WINDOWS_DRIVE_RE.match(lead)
        or _URI_SCHEME_RE.match(lead)
    ):
        raise SystemExit(
            f"Invalid --focus path in {raw!r}: path must be repo-relative "
            "(no leading '/', '\\\\', '~', drive letter, or URI scheme)."
        )
    parts = raw.split(":", 2)
    if len(parts) != 3:
        raise SystemExit(f"Invalid --focus value {raw!r}; expected 'path:line: what to check'.")
    raw_path, raw_line, raw_note = parts
    norm_path = normalize_focus_path(raw_path)
    if not norm_path:
        raise SystemExit(
            f"Invalid --focus path {raw_path!r}: "
            "path must be repo-relative and stay inside the repo."
        )
    line_str = raw_line.strip()
    if not re.fullmatch(r"\d+", line_str) or int(line_str) <= 0:
        raise SystemExit(
            f"Invalid --focus line number {raw_line!r} in {raw!r}; expected a positive integer."
        )
    note = clean_focus_note(raw_note, max_len=MAX_FOCUS_NOTE_LEN)
    if not note:
        raise SystemExit(f"Invalid --focus value {raw!r}: note text must not be empty.")
    return {"path": norm_path, "line": int(line_str), "note": note}


def parse_focus_args(raw_items: Sequence[str] | None, *, event: str) -> list[dict[str, Any]]:
    """Validate repeatable `--focus` values for an adversarial transition event."""
    if not raw_items:
        return []
    if event not in FOCUS_EVENTS:
        raise SystemExit(
            f"--focus is for {', '.join(FOCUS_EVENTS)} only; leave it out for {event}."
        )
    if len(raw_items) > MAX_FOCUS_ITEMS:
        raise SystemExit(f"--focus accepts at most {MAX_FOCUS_ITEMS} items; got {len(raw_items)}.")
    return [parse_focus_arg(item) for item in raw_items]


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
    focus: Sequence[str] | None = None,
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
    parsed_focus = parse_focus_args(focus, event=norm_event)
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

    runtime_dir = transitions_path.parent
    with _runtime_lock(runtime_dir):
        _finish_pending_compaction_journal(runtime_dir)
        next_seq, next_state = _compute_next_seq_and_state(
            runtime_dir, stream="transitions", active_path=transitions_path
        )
        entry: dict[str, Any] = {
            "seq": next_seq,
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
        if parsed_focus:
            entry["focus"] = parsed_focus
        if forced:
            # The check that normally guards this event was skipped by hand. The
            # reason field says why.
            entry["forced"] = True
        with transitions_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        _atomic_write_text(runtime_dir / SEQ_STATE_NAME, json.dumps(next_state, indent=2) + "\n")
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


def _archive_row_identity(obj: dict[str, Any]) -> tuple[str, int, str] | None:
    kind = obj.get("archive_kind")
    if kind is not None:
        norm_kind = str(kind)
    elif "event" in obj:
        norm_kind = "transition"
    elif "text" in obj:
        norm_kind = "board"
    else:
        return None
    seq = _safe_seq_int(obj.get("seq"))
    payload = {k: v for k, v in obj.items() if k not in ("archive_kind", "archived_at")}
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return (norm_kind, seq, canonical)


def _file_needs_leading_newline(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size == 0:
        return False
    with path.open("rb") as fh:
        fh.seek(-1, os.SEEK_END)
        return fh.read(1) != b"\n"


def _filter_expired_jsonl_lines(path: Path, expired_issues: set[int]) -> tuple[list[str], bool]:
    if not path.is_file():
        return [], False
    kept_lines: list[str] = []
    changed = False
    for raw_ln in path.read_text(encoding="utf-8").splitlines():
        if not raw_ln.strip():
            continue
        try:
            obj = json.loads(raw_ln)
        except json.JSONDecodeError:
            kept_lines.append(raw_ln)
            continue
        if isinstance(obj, dict) and int(obj.get("issue") or 0) in expired_issues:
            changed = True
        else:
            kept_lines.append(raw_ln)
    return kept_lines, changed


def _apply_compaction_journal(
    runtime_dir: Path, journal: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    """Idempotently replay or finish a compaction journal inside _runtime_lock."""
    archive_path = runtime_dir / "archive.jsonl"
    tr_path = runtime_dir / "transitions.jsonl"
    bd_path = runtime_dir / "board.jsonl"
    seq_state_path = runtime_dir / SEQ_STATE_NAME
    journal_path = runtime_dir / COMPACTION_JOURNAL_NAME

    expired_issues = {int(i) for i in (journal.get("expired_issues") or []) if int(i) > 0}
    archived_rows = [r for r in (journal.get("archived_rows") or []) if isinstance(r, dict)]
    raw_target_seq = journal.get("target_seq")
    target_seq = raw_target_seq if isinstance(raw_target_seq, dict) else {}
    raw_tombstones = journal.get("tombstones")
    tombstones: dict[str, dict[str, Any]] = (
        dict(raw_tombstones) if isinstance(raw_tombstones, dict) else {}
    )

    existing_archive_counts: Counter[tuple[str, int, str]] = Counter()
    if archive_path.is_file():
        for ln in archive_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                existing_obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(existing_obj, dict):
                continue
            ident = _archive_row_identity(existing_obj)
            if ident is not None:
                existing_archive_counts[ident] += 1

    seen_journal_counts: Counter[tuple[str, int, str]] = Counter()
    missing_archive_lines: list[str] = []
    for row in archived_rows:
        ident = _archive_row_identity(row)
        if ident is not None:
            seen_journal_counts[ident] += 1
            if seen_journal_counts[ident] <= existing_archive_counts[ident]:
                continue
        missing_archive_lines.append(json.dumps(row))

    if missing_archive_lines:
        needs_nl = _file_needs_leading_newline(archive_path)
        with archive_path.open("a", encoding="utf-8") as arch_fh:
            if needs_nl:
                arch_fh.write("\n")
            arch_fh.write("\n".join(missing_archive_lines) + "\n")
            arch_fh.flush()
            os.fsync(arch_fh.fileno())

    kept_tr_lines, tr_changed = _filter_expired_jsonl_lines(tr_path, expired_issues)
    if tr_changed:
        _atomic_write_text(
            tr_path,
            ("\n".join(kept_tr_lines) + "\n") if kept_tr_lines else "",
        )

    if bd_path.is_file():
        kept_bd_lines, bd_changed = _filter_expired_jsonl_lines(bd_path, expired_issues)
        if bd_changed:
            _atomic_write_text(
                bd_path,
                ("\n".join(kept_bd_lines) + "\n") if kept_bd_lines else "",
            )

    prev_state = _read_seq_state(seq_state_path)
    desired_state = {
        "board": max(
            prev_state["board"],
            _safe_seq_int(target_seq.get("board")),
            _max_seq_in_jsonl(bd_path),
            _max_seq_in_jsonl(archive_path, stream="board"),
        ),
        "transitions": max(
            prev_state["transitions"],
            _safe_seq_int(target_seq.get("transitions")),
            _max_seq_in_jsonl(tr_path),
            _max_seq_in_jsonl(archive_path, stream="transitions"),
        ),
    }
    if not seq_state_path.is_file() or prev_state != desired_state:
        _atomic_write_text(seq_state_path, json.dumps(desired_state, indent=2) + "\n")

    journal_path.unlink(missing_ok=True)
    return tombstones


def _finish_pending_compaction_journal(runtime_dir: Path) -> dict[str, dict[str, Any]]:
    journal_path = runtime_dir / COMPACTION_JOURNAL_NAME
    if not journal_path.is_file():
        return {}
    try:
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError(
            f"Refusing runtime mutation: unreadable compaction journal {journal_path}: {exc}"
        ) from exc
    if not isinstance(journal, dict):
        raise RuntimeError(
            f"Refusing runtime mutation: invalid compaction journal object in {journal_path}"
        )
    return _apply_compaction_journal(runtime_dir, journal)


def _compact_expired_runtime_records(repo_root: Path, cfg: dict[str, Any]) -> dict[str, int]:
    """Archive completed MERGED ticket rows older than merged_retention_hours into archive.jsonl."""
    if _view_only():
        return {"archived_issues": 0, "archived_rows": 0}
    raw_hours = cfg.get("merged_retention_hours", 24)
    try:
        retention_hours = float(raw_hours) if raw_hours is not None else 24.0
    except (TypeError, ValueError):
        retention_hours = 24.0
    if retention_hours <= 0:
        return {"archived_issues": 0, "archived_rows": 0}

    runtime_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    tr_path = runtime_dir / "transitions.jsonl"
    journal_path = runtime_dir / COMPACTION_JOURNAL_NAME
    if not tr_path.is_file() and not journal_path.is_file():
        return {"archived_issues": 0, "archived_rows": 0}

    now = cli_attr("_utc_now", _utc_now)()
    cutoff_seconds = retention_hours * 3600.0
    tombstone_patch: dict[str, dict[str, Any]] = {}
    archived_issues_count = 0
    archived_rows_count = 0

    with _runtime_lock(runtime_dir):
        replayed_tombstones = _finish_pending_compaction_journal(runtime_dir)
        if replayed_tombstones:
            tombstone_patch.update(replayed_tombstones)

        if tr_path.is_file():
            tr_rows: list[dict[str, Any]] = []
            latest_by_issue: dict[int, tuple[str, datetime | None, int]] = {}
            max_tr_seq = 0
            for idx, ln in enumerate(tr_path.read_text(encoding="utf-8").splitlines()):
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    continue
                if not isinstance(obj, dict):
                    continue
                tr_rows.append(obj)
                row_seq = _safe_seq_int(obj.get("seq"))
                max_tr_seq = max(max_tr_seq, row_seq)
                iss = int(obj.get("issue") or 0)
                if iss <= 0:
                    continue
                ev = str(obj.get("event") or "").upper()
                dt = parse_iso_timestamp(str(obj.get("ts") or ""))
                seq = row_seq or idx
                prev = latest_by_issue.get(iss)
                if prev is None or seq >= prev[2]:
                    latest_by_issue[iss] = (ev, dt, seq)

            expired_issues: set[int] = set()
            for iss, (ev, dt, _) in latest_by_issue.items():
                if (
                    ev == "MERGED"
                    and dt is not None
                    and (now - dt).total_seconds() > cutoff_seconds
                ):
                    expired_issues.add(iss)

            if expired_issues:
                archive_path = runtime_dir / "archive.jsonl"
                bd_path = runtime_dir / "board.jsonl"
                now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
                archived_objs: list[dict[str, Any]] = []
                new_tombstones: dict[str, dict[str, Any]] = {}

                for obj in tr_rows:
                    if int(obj.get("issue") or 0) in expired_issues:
                        iss_num = int(obj["issue"])
                        if str(obj.get("event") or "").upper() == "MERGED":
                            new_tombstones[str(iss_num)] = {
                                "terminal": True,
                                "merged_pr": obj.get("pr"),
                                "merged_at": obj.get("ts") or now_iso,
                                "seq": obj.get("seq"),
                            }
                        archived_objs.append(
                            {"archive_kind": "transition", "archived_at": now_iso, **obj}
                        )

                max_bd_seq = 0
                if bd_path.is_file():
                    for raw_ln in bd_path.read_text(encoding="utf-8").splitlines():
                        if not raw_ln.strip():
                            continue
                        try:
                            b_obj = json.loads(raw_ln)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(b_obj, dict):
                            continue
                        max_bd_seq = max(max_bd_seq, _safe_seq_int(b_obj.get("seq")))
                        if int(b_obj.get("issue") or 0) in expired_issues:
                            archived_objs.append(
                                {"archive_kind": "board", "archived_at": now_iso, **b_obj}
                            )

                prev_state = _read_seq_state(runtime_dir / SEQ_STATE_NAME)
                target_seq = {
                    "board": max(
                        prev_state["board"],
                        max_bd_seq,
                        _max_seq_in_jsonl(archive_path, stream="board"),
                    ),
                    "transitions": max(
                        prev_state["transitions"],
                        max_tr_seq,
                        _max_seq_in_jsonl(archive_path, stream="transitions"),
                    ),
                }
                journal_doc = {
                    "version": 1,
                    "expired_issues": sorted(expired_issues),
                    "archived_rows": archived_objs,
                    "target_seq": target_seq,
                    "tombstones": new_tombstones,
                }
                _atomic_write_text(journal_path, json.dumps(journal_doc) + "\n")
                tombstone_patch.update(_apply_compaction_journal(runtime_dir, journal_doc))
                archived_issues_count = len(expired_issues)
                archived_rows_count = len(archived_objs)

    if tombstone_patch:
        cli_attr("update_gh_meta_cache", update_gh_meta_cache)(
            repo_root, tombstones=tombstone_patch
        )

    return {"archived_issues": archived_issues_count, "archived_rows": archived_rows_count}
