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

"""The human wave review ledger behind `coord_cli.py wave-review`.

Each comment, approval and fix request on a wave preview branch (`preview/wave-<N>`) is
one JSON line in `.agents/coordinator/runtime/wave_reviews.jsonl`, pinned to the commit
the reviewer saw. Rows are appended under an exclusive file lock, the same way
`transitions.jsonl` and `wave_receipts.jsonl` are. The current state of a wave is worked
out from those rows: an approval stops counting as soon as the preview branch moves past
the commit it named.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import subprocess
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import IO, Any

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows has no fcntl.
    fcntl = None  # type: ignore[assignment]
try:
    import msvcrt
except ImportError:
    msvcrt = None  # type: ignore[assignment]

from coord_lib import cli_attr
from coord_lib.config import DEFAULT_RUNTIME_REL, _strip_dot_slash, _utc_now, _view_only
from coord_lib.pr_enrichment import cmd_append_nits
from coord_lib.transitions import _runtime_dir_path

WAVE_REVIEWS_NAME = "wave_reviews.jsonl"
COMMENT_KINDS = ("fix", "nit", "question")
DECISION_ACTIONS = ("approve", "request_fixes")
LEDGER_ACTIONS = ("comment", *DECISION_ACTIONS)
REVIEW_STATES = ("AWAITING_WAVE_REVIEW", "FIXES_REQUESTED", "APPROVED", "STALE_HEAD")
ACTION_FLAGS = (
    ("--comment", "comment"),
    ("--approve", "approve"),
    ("--request-fixes", "request_fixes"),
    ("--status", "status"),
)
_PREVIEW_BRANCH_RE = re.compile(r"(?:^|/)preview/wave-(\d+)$")
# Used only where fcntl is missing: it keeps two threads of one process apart.
_PROCESS_LOCK = threading.Lock()


class LedgerError(Exception):
    """A request the ledger refuses. The message is shown to the caller as is."""


def preview_branch(wave: int) -> str:
    return f"preview/wave-{wave}"


def wave_from_ref(ref: str) -> int | None:
    """The wave number named by a `preview/wave-<N>` ref, or None."""
    match = _PREVIEW_BRANCH_RE.search(str(ref or "").strip())
    return int(match.group(1)) if match else None


def wave_reviews_path(repo_root: Path, *, ensure_dir: bool = True) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / WAVE_REVIEWS_NAME
    return repo_root / DEFAULT_RUNTIME_REL / WAVE_REVIEWS_NAME


def normalize_rel_path(raw: Any) -> str:
    """A repo-relative POSIX path as git prints it (`./src\\a.py` -> `src/a.py`)."""
    text = str(raw or "").strip().replace("\\", "/")
    return _strip_dot_slash(text, strip_leading_slash=True)


def _live_preview(git_dir: Path, wave: int) -> tuple[str, str | None]:
    """(ref, commit) of `preview/wave-<N>`, falling back to its origin copy."""
    ref = preview_branch(wave)
    sha = resolve_commit(git_dir, ref)
    if sha is None:
        origin_sha = resolve_commit(git_dir, f"origin/{ref}")
        if origin_sha:
            return f"origin/{ref}", origin_sha
    return ref, sha


def resolve_commit(git_dir: Path, ref: str) -> str | None:
    """The full commit id `ref` names in `git_dir`, or None."""
    text = str(ref or "").strip()
    if not text or text.startswith("-"):
        return None
    proc = subprocess.run(
        ["git", "-C", str(git_dir), "rev-parse", "--verify", "--quiet", f"{text}^{{commit}}"],
        capture_output=True,
        text=True,
        check=False,
    )
    sha = proc.stdout.strip()
    return sha if proc.returncode == 0 and sha else None


def _parse_rows(raw: bytes) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in raw.decode("utf-8", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def read_wave_review_rows(repo_root: Path) -> list[dict[str, Any]]:
    """Every whole row of the ledger, in the order they were written."""
    path = wave_reviews_path(repo_root, ensure_dir=False)
    try:
        return _parse_rows(path.read_bytes())
    except OSError:
        return []


@contextlib.contextmanager
def _exclusive(fh: IO[bytes]) -> Iterator[None]:
    """Hold an exclusive lock on an open file.

    POSIX uses `fcntl.flock`, like the other runtime files. Without fcntl, Windows locks
    the first byte with `msvcrt.locking`, and a process-wide lock keeps threads apart.
    """
    lock_mod = fcntl
    if lock_mod is not None:
        lock_mod.flock(fh.fileno(), lock_mod.LOCK_EX)
        try:
            yield
        finally:
            lock_mod.flock(fh.fileno(), lock_mod.LOCK_UN)
        return
    with _PROCESS_LOCK:
        win = msvcrt
        if win is None:
            yield
            return
        fh.seek(0)
        win.locking(fh.fileno(), win.LK_LOCK, 1)
        try:
            yield
        finally:
            fh.seek(0)
            win.locking(fh.fileno(), win.LK_UNLCK, 1)


def append_wave_review_row(
    path: Path, build: Callable[[list[dict[str, Any]]], dict[str, Any]]
) -> dict[str, Any]:
    """Append the row `build(existing_rows)` returns, all under one exclusive lock.

    A torn last line (a writer that died mid-line) is ended with a newline first, so the
    new row always starts on a line of its own.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as fh, _exclusive(fh):
        fh.seek(0)
        raw = fh.read()
        row = build(_parse_rows(raw))
        prefix = b"\n" if raw and not raw.endswith(b"\n") else b""
        fh.seek(0, os.SEEK_END)
        fh.write(prefix + (json.dumps(row) + "\n").encode("utf-8"))
        fh.flush()
    return row


def _row_wave(row: dict[str, Any]) -> int | None:
    raw = row.get("wave")
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    return int(raw) if isinstance(raw, str) and raw.isdigit() else None


def compute_wave_review_status(
    rows: list[dict[str, Any]],
    wave: int,
    *,
    head_ref: str,
    current_head_sha: str | None,
) -> dict[str, Any]:
    """The review state of one wave from its ledger rows.

    No decision yet is AWAITING_WAVE_REVIEW. A fix request holds until a later approval.
    An approval counts only while the preview branch still points at the commit it named;
    once the branch moves it is STALE_HEAD.
    """
    mine = [r for r in rows if _row_wave(r) == wave and r.get("action") in LEDGER_ACTIONS]
    comments = [r for r in mine if r.get("action") == "comment"]
    decisions = [r for r in mine if r.get("action") in DECISION_ACTIONS]
    last = decisions[-1] if decisions else None
    if last is None:
        state = "AWAITING_WAVE_REVIEW"
    elif last.get("action") == "request_fixes":
        state = "FIXES_REQUESTED"
    elif current_head_sha and str(last.get("head_sha") or "") == current_head_sha:
        state = "APPROVED"
    else:
        state = "STALE_HEAD"
    return {
        "ok": True,
        "wave": wave,
        "state": state,
        "reviewer": (last.get("reviewer") or None) if last else None,
        "last_reviewed_head_sha": (last.get("head_sha") or None) if last else None,
        "current_head_sha": current_head_sha,
        "head_ref": head_ref,
        "summary": last.get("summary") if last and last.get("action") == "request_fixes" else None,
        "decided_at": last.get("ts") if last else None,
        "open_blocking_comments": sum(1 for c in comments if c.get("blocking") is True),
        "comments": comments,
        "decisions": decisions,
    }


def wave_review_status(
    repo_root: Path, wave: int, *, head_ref: str, current_head_sha: str | None
) -> dict[str, Any]:
    return compute_wave_review_status(
        read_wave_review_rows(repo_root),
        wave,
        head_ref=head_ref,
        current_head_sha=current_head_sha,
    )


def _forward_nit(
    args: argparse.Namespace, repo_root: Path, text: str, ticket: int | None
) -> dict[str, Any]:
    """Hand one nit to the `append-nits` helper. A failure is reported, never raised."""
    nit_args = argparse.Namespace(
        repo_dir=str(repo_root),
        sub_repo_dir=None,
        repo=getattr(args, "repo", None),
        sub_repo=None,
        config_file=getattr(args, "config_file", None),
        sub_config_file=getattr(args, "sub_config_file", None),
        project_id=None,
        gh_cli=getattr(args, "gh_cli", None),
        issue=ticket,
        epic=None,
        collector_issue=None,
        pr=None,
        nit=[text],
        local_only=False,
        json=True,
    )
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            code = cli_attr("cmd_append_nits", cmd_append_nits)(nit_args)
    except SystemExit as exc:
        detail = exc.code if exc.code not in (None, 0) else "append-nits stopped"
        return {"forwarded": False, "target": None, "error": str(detail)}
    except Exception as exc:  # noqa: BLE001 - a nit must never block the wave.
        return {"forwarded": False, "target": None, "error": f"{type(exc).__name__}: {exc}"}
    if int(code or 0) != 0:
        return {"forwarded": False, "target": None, "error": f"append-nits exited {code}"}
    target: str | None = None
    try:
        reply = json.loads(out.getvalue())
        if isinstance(reply, dict) and reply.get("target"):
            target = str(reply["target"])
    except json.JSONDecodeError:
        target = None
    return {"forwarded": True, "target": target, "error": None}


def _text_arg(args: argparse.Namespace, name: str) -> str:
    return " ".join(str(getattr(args, name, None) or "").split())


def run_ledger_action(args: argparse.Namespace, repo_root: Path, git_dir: Path) -> dict[str, Any]:
    """Carry out --comment, --approve, --request-fixes or --status. Raises LedgerError."""
    chosen = [flag for flag, attr in ACTION_FLAGS if getattr(args, attr, False)]
    if len(chosen) > 1:
        raise LedgerError(f"Use one action at a time, not {' and '.join(chosen)}.")
    action = (
        "comment"
        if getattr(args, "comment", False)
        else "approve"
        if getattr(args, "approve", False)
        else "request_fixes"
        if getattr(args, "request_fixes", False)
        else "status"
    )
    flag = "--" + action.replace("_", "-")
    wave = getattr(args, "wave", None)
    if wave is None or wave < 1:
        raise LedgerError(f"{flag} needs --wave <N> (a positive wave number).")
    head_ref = str(getattr(args, "head", None) or "").strip()
    if head_ref:
        head_sha = resolve_commit(git_dir, head_ref)
    else:
        head_ref, head_sha = _live_preview(git_dir, wave)
    if head_sha is None:
        raise LedgerError(f"Cannot resolve {head_ref} to a commit for wave {wave}.")
    if action == "status":
        return wave_review_status(repo_root, wave, head_ref=head_ref, current_head_sha=head_sha)

    if _view_only():
        raise LedgerError("View-only mode (COORD_VIEW_ONLY=1): the review ledger is not written.")
    fields: dict[str, Any] = {}
    nit_text = ""
    if action == "comment":
        body = _text_arg(args, "body")
        kind = str(getattr(args, "kind", None) or "").strip().lower()
        if not body:
            raise LedgerError("--comment needs --body with the comment text.")
        if kind not in COMMENT_KINDS:
            raise LedgerError(f"--comment needs --kind, one of {', '.join(COMMENT_KINDS)}.")
        if getattr(args, "defer_nit", False) and kind != "nit":
            raise LedgerError("--defer-nit is for --kind nit only.")
        file_arg = normalize_rel_path(getattr(args, "file", None)) or None
        line = getattr(args, "line", None)
        ticket = getattr(args, "ticket", None)
        if line is not None and line < 1:
            raise LedgerError("--line must be a positive line number.")
        if ticket is not None and ticket < 1:
            raise LedgerError("--ticket must be a positive ticket number.")
        fields = {
            "comment_kind": kind,
            "file": file_arg,
            "line": line,
            "ticket": ticket,
            "body": body,
            "blocking": kind == "fix",
            "deferred_nit": None,
        }
        if getattr(args, "defer_nit", False):
            where = f"{file_arg}:{line}" if file_arg and line else (file_arg or "")
            nit_text = f"{where} {body}".strip()
            fields["deferred_nit"] = _forward_nit(args, repo_root, nit_text, ticket)
    elif action == "approve":
        reviewer = _text_arg(args, "reviewer")
        if not reviewer:
            raise LedgerError("--approve needs --reviewer with the reviewer's name.")
        fields = {"reviewer": reviewer}
    else:
        summary = _text_arg(args, "summary")
        if not summary:
            raise LedgerError("--request-fixes needs --summary saying what must change.")
        fields = {"reviewer": _text_arg(args, "reviewer") or None, "summary": summary}

    ts = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")

    def build(existing: list[dict[str, Any]]) -> dict[str, Any]:
        seqs = [
            r["seq"]
            for r in existing
            if isinstance(r.get("seq"), int) and not isinstance(r.get("seq"), bool)
        ]
        return {
            "seq": (max(seqs) if seqs else 0) + 1,
            "ts": ts,
            "wave": wave,
            "action": action,
            "head_ref": head_ref,
            "head_sha": head_sha,
            **fields,
        }

    record = append_wave_review_row(wave_reviews_path(repo_root), build)
    # Report the state against the wave's live preview branch, not the --head just
    # recorded: approving an older commit must read STALE_HEAD straight away.
    live_ref, live_sha = _live_preview(git_dir, wave)
    if live_sha is None:
        live_ref, live_sha = head_ref, head_sha
    status = wave_review_status(repo_root, wave, head_ref=live_ref, current_head_sha=live_sha)
    return {"ok": True, "action": action, "record": record, "status": status}
