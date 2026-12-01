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

"""Monotonic sequence counters across archival and cross-process runtime locking (#80)."""

from __future__ import annotations

import json
import multiprocessing
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"
UTC = timezone.utc


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for ln in path.read_text(encoding="utf-8").splitlines():
        if ln.strip():
            rows.append(json.loads(ln))
    return rows


def _mp_writer_worker(
    repo_str: str,
    worker_id: int,
    count: int,
    mark_merged: bool,
    err_queue: Any,
) -> None:
    try:
        if str(SCRIPTS_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPTS_DIR))
        from coord_lib.transitions import _append_board_entry, _append_transition_entry

        repo = Path(repo_str)
        rt = repo / ".agents" / "coordinator" / "runtime"
        bd_path = rt / "board.jsonl"
        tr_path = rt / "transitions.jsonl"
        for idx in range(count):
            iss = 200 + worker_id * 100 + idx
            _append_board_entry(
                bd_path,
                author=f"dev-{iss}",
                message=f"mp-worker-{worker_id}-msg-{idx}",
                issue_num=iss,
            )
            _append_transition_entry(
                tr_path,
                issue=iss,
                event="PLAN_APPROVED",
                agent="coordinator",
            )
            if mark_merged:
                time.sleep(0.005)
                _append_transition_entry(
                    tr_path,
                    issue=iss,
                    event="MERGED",
                    agent="pr-mgr",
                )
    except BaseException as exc:  # pragma: no cover - surfaced via queue assertion
        err_queue.put(f"writer-{worker_id}: {type(exc).__name__}: {exc}")


def _mp_compactor_worker(
    repo_str: str,
    stop_event: Any,
    err_queue: Any,
) -> None:
    try:
        if str(SCRIPTS_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPTS_DIR))
        from coord_lib.transitions import _compact_expired_runtime_records

        repo = Path(repo_str)
        cfg = {"merged_retention_hours": 1e-6}
        while not stop_event.is_set():
            _compact_expired_runtime_records(repo, cfg)
            time.sleep(0.002)
    except BaseException as exc:  # pragma: no cover - surfaced via queue assertion
        err_queue.put(f"compactor: {type(exc).__name__}: {exc}")


class ArchivalSequenceAndLockTests(unittest.TestCase):
    """AC1..AC5 behavioral tests for archival sequence persistence and locking."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, merged_retention_hours=24)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)

    def _run(self, *args: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def test_ac1_board_seq_advances_past_archived_rows_and_read_since_resumes(self) -> None:
        """AC1: Post-archival board message gets higher seq and board --read --since returns it."""
        t0 = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
        with mock.patch.object(self.cli, "_utc_now", return_value=t0):
            for idx in (1, 2):
                code, _out, err = self._run(
                    "board",
                    "--post",
                    "--author",
                    "dev-10",
                    "--issue",
                    "10",
                    "--message",
                    f"handoff {idx}",
                    "--json",
                )
                self.assertEqual(code, 0, err)
            code, _out, err = self._run(
                "transition",
                "--issue",
                "10",
                "--event",
                "MERGED",
                "--agent",
                "pr-mgr",
                "--json",
            )
            self.assertEqual(code, 0, err)

        t1 = t0 + timedelta(hours=30)
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            compact = self.cli._compact_expired_runtime_records(
                self.repo, {"merged_retention_hours": 24}
            )
            self.assertEqual(compact["archived_issues"], 1)
            self.assertEqual(_read_jsonl(self.runtime / "board.jsonl"), [])
            archived_board = [
                row
                for row in _read_jsonl(self.runtime / "archive.jsonl")
                if row.get("archive_kind") == "board"
            ]
            self.assertEqual([row["seq"] for row in archived_board], [1, 2])

            code, out, err = self._run(
                "board",
                "--post",
                "--author",
                "coordinator",
                "--issue",
                "11",
                "--message",
                "@dev-11 PLAN_APPROVED",
                "--json",
            )
            self.assertEqual(code, 0, err)
            posted = json.loads(out)
            self.assertGreater(posted["seq"], 2)
            self.assertEqual(posted["seq"], 3)

            code, read_out, err = self._run("board", "--read", "--since", "2", "--json")
            self.assertEqual(code, 0, err)
            rows = json.loads(read_out)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["seq"], posted["seq"])
            self.assertIn("PLAN_APPROVED", rows[0]["text"])

    def test_ac2_transition_seq_advances_past_archived_rows(self) -> None:
        """AC2: Post-archival transition gets seq higher than highest archived transition seq."""
        t0 = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
        with mock.patch.object(self.cli, "_utc_now", return_value=t0):
            # Active issue 12 gets seq 1, then merged issue 10 gets seq 2 and 3.
            # After issue 10 is archived, only seq 1 remains in transitions.jsonl;
            # the next transition must get seq 4 (> archived max 3), never colliding with 2 or 3.
            code, _out, err = self._run(
                "transition", "--issue", "12", "--event", "PLAN_APPROVED", "--json"
            )
            self.assertEqual(code, 0, err)
            for ev in ("PLAN_APPROVED", "MERGED"):
                code, _out, err = self._run("transition", "--issue", "10", "--event", ev, "--json")
                self.assertEqual(code, 0, err)

        t1 = t0 + timedelta(hours=30)
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            compact = self.cli._compact_expired_runtime_records(
                self.repo, {"merged_retention_hours": 24}
            )
            self.assertEqual(compact["archived_issues"], 1)
            remaining = _read_jsonl(self.runtime / "transitions.jsonl")
            self.assertEqual([r["seq"] for r in remaining], [1])
            archived_tr = [
                row
                for row in _read_jsonl(self.runtime / "archive.jsonl")
                if row.get("archive_kind") == "transition"
            ]
            self.assertEqual([row["seq"] for row in archived_tr], [2, 3])

            code, out, err = self._run(
                "transition", "--issue", "12", "--event", "RED_TESTS_READY", "--json"
            )
            self.assertEqual(code, 0, err)
            nxt = json.loads(out)
            self.assertGreater(nxt["seq"], 3)
            self.assertEqual(nxt["seq"], 4)

    def test_ac3_legacy_archive_and_stale_seq_state_initialize_above_max(self) -> None:
        """AC3: Missing or stale seq_state.json initializes above max across active and archive."""
        # Case A: archive.jsonl exists with no seq_state.json and empty active logs.
        (self.runtime / "archive.jsonl").write_text(
            "\n".join(
                [
                    json.dumps(
                        {
                            "archive_kind": "board",
                            "archived_at": "2026-11-01T12:00:00Z",
                            "seq": 9,
                            "issue": 5,
                            "agent": "dev-5",
                            "text": "[#5] old post",
                        }
                    ),
                    json.dumps(
                        {
                            "archive_kind": "transition",
                            "archived_at": "2026-11-01T12:00:00Z",
                            "seq": 15,
                            "ts": "2026-11-01T10:00:00Z",
                            "issue": 5,
                            "event": "MERGED",
                            "agent": "pr-mgr",
                        }
                    ),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        seq_state_path = self.runtime / "seq_state.json"
        self.assertFalse(seq_state_path.exists())

        code, bd_out, err = self._run(
            "board",
            "--post",
            "--author",
            "dev-6",
            "--issue",
            "6",
            "--message",
            "after legacy archive",
            "--json",
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(bd_out)["seq"], 10)

        code, tr_out, err = self._run(
            "transition", "--issue", "6", "--event", "PLAN_APPROVED", "--json"
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(tr_out)["seq"], 16)

        # Case B: stale seq_state.json behind active/archive rows must advance above max.
        (self.runtime / "archive.jsonl").write_text(
            (self.runtime / "archive.jsonl").read_text(encoding="utf-8")
            + json.dumps(
                {
                    "archive_kind": "board",
                    "archived_at": "2026-11-02T12:00:00Z",
                    "seq": 24,
                    "issue": 7,
                    "agent": "dev-7",
                    "text": "[#7] newer archived post",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (self.runtime / "transitions.jsonl").write_text(
            (self.runtime / "transitions.jsonl").read_text(encoding="utf-8")
            + json.dumps(
                {
                    "seq": 30,
                    "ts": "2026-11-02T10:00:00Z",
                    "issue": 7,
                    "event": "RED_TESTS_READY",
                    "agent": "dev-7",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        seq_state_path.write_text(json.dumps({"board": 2, "transitions": 3}), encoding="utf-8")

        code, bd_out_2, err = self._run(
            "board",
            "--post",
            "--author",
            "dev-8",
            "--issue",
            "8",
            "--message",
            "above stale state",
            "--json",
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(bd_out_2)["seq"], 25)

        code, tr_out_2, err = self._run(
            "transition", "--issue", "8", "--event", "PLAN_APPROVED", "--json"
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(tr_out_2)["seq"], 31)

    def test_ac4_concurrent_appends_and_compaction_under_threads(self) -> None:
        """AC4: Threaded appends + compaction lose zero rows and emit unique increasing seqs."""
        bd_path = self.runtime / "board.jsonl"
        tr_path = self.runtime / "transitions.jsonl"

        num_writers = 4
        writes_per_writer = 20
        errors: list[str] = []
        stop_event = threading.Event()
        barrier = threading.Barrier(num_writers + 2)

        def writer(wid: int) -> None:
            try:
                barrier.wait(timeout=10)
                for idx in range(writes_per_writer):
                    iss = 100 + wid * 100 + idx
                    self.cli._append_board_entry(
                        bd_path,
                        author=f"dev-{iss}",
                        message=f"thread-{wid}-msg-{idx}",
                        issue_num=iss,
                    )
                    self.cli._append_transition_entry(
                        tr_path,
                        issue=iss,
                        event="PLAN_APPROVED",
                        agent="coordinator",
                    )
                    if wid == 0:
                        time.sleep(0.003)
                        self.cli._append_transition_entry(
                            tr_path,
                            issue=iss,
                            event="MERGED",
                            agent="pr-mgr",
                        )
            except BaseException as exc:  # pragma: no cover
                errors.append(f"writer-{wid}: {type(exc).__name__}: {exc}")

        def compactor(cid: int) -> None:
            try:
                barrier.wait(timeout=10)
                while not stop_event.is_set():
                    self.cli._compact_expired_runtime_records(
                        self.repo, {"merged_retention_hours": 1e-6}
                    )
                    time.sleep(0.001)
            except BaseException as exc:  # pragma: no cover
                errors.append(f"compactor-{cid}: {type(exc).__name__}: {exc}")

        writers = [
            threading.Thread(target=writer, args=(w,), daemon=True) for w in range(num_writers)
        ]
        compactors = [threading.Thread(target=compactor, args=(c,), daemon=True) for c in range(2)]
        try:
            for t in [*writers, *compactors]:
                t.start()
            for t in writers:
                t.join(timeout=30)
                self.assertFalse(t.is_alive(), "writer thread deadlocked")
        finally:
            stop_event.set()
            for t in compactors:
                t.join(timeout=10)
        for t in compactors:
            self.assertFalse(t.is_alive(), "compactor thread deadlocked")

        self.assertEqual(errors, [])

        active_bd = _read_jsonl(bd_path)
        active_tr = _read_jsonl(tr_path)
        archived = _read_jsonl(self.runtime / "archive.jsonl")
        archived_bd = [r for r in archived if r.get("archive_kind") == "board"]
        archived_tr = [r for r in archived if r.get("archive_kind") == "transition"]

        all_bd = active_bd + archived_bd
        all_tr = active_tr + archived_tr

        expected_bd_count = num_writers * writes_per_writer
        # Writer 0 records PLAN_APPROVED + MERGED (2 transitions per iter); others record 1.
        expected_tr_count = expected_bd_count + writes_per_writer

        self.assertEqual(len(all_bd), expected_bd_count)
        self.assertEqual(len(all_tr), expected_tr_count)

        active_bd_seqs = [int(r["seq"]) for r in active_bd]
        active_tr_seqs = [int(r["seq"]) for r in active_tr]
        self.assertTrue(
            all(active_bd_seqs[i] < active_bd_seqs[i + 1] for i in range(len(active_bd_seqs) - 1))
        )
        self.assertTrue(
            all(active_tr_seqs[i] < active_tr_seqs[i + 1] for i in range(len(active_tr_seqs) - 1))
        )

        bd_seqs = sorted(int(r["seq"]) for r in all_bd)
        tr_seqs = sorted(int(r["seq"]) for r in all_tr)
        self.assertEqual(bd_seqs, list(range(1, expected_bd_count + 1)))
        self.assertEqual(tr_seqs, list(range(1, expected_tr_count + 1)))

        # Verify at least some rows were actually archived during the concurrent run.
        self.assertGreater(len(archived_bd), 0)
        self.assertGreater(len(archived_tr), 0)

    def test_ac4_concurrent_appends_and_compaction_under_multiprocessing(self) -> None:
        """AC4: Multiprocessing appends + compaction lose zero rows with unique increasing seqs."""
        ctx = multiprocessing.get_context("spawn")
        err_queue = ctx.Queue()
        stop_event = ctx.Event()

        num_writers = 3
        writes_per_writer = 12
        writers = [
            ctx.Process(
                target=_mp_writer_worker,
                args=(str(self.repo), w, writes_per_writer, w == 0, err_queue),
            )
            for w in range(num_writers)
        ]
        compactors = [
            ctx.Process(
                target=_mp_compactor_worker,
                args=(str(self.repo), stop_event, err_queue),
            )
            for _ in range(2)
        ]

        try:
            for p in [*compactors, *writers]:
                p.start()
            for p in writers:
                p.join(timeout=30)
                self.assertFalse(p.is_alive(), "writer process deadlocked")
                self.assertEqual(p.exitcode, 0)
        finally:
            stop_event.set()
            for p in compactors:
                p.join(timeout=10)
            for p in [*writers, *compactors]:
                if p.is_alive():
                    p.terminate()
                    p.join(timeout=2)
                if p.is_alive():
                    p.kill()
                    p.join(timeout=2)
        for p in compactors:
            self.assertFalse(p.is_alive(), "compactor process deadlocked")
            self.assertEqual(p.exitcode, 0)

        errs: list[str] = []
        while not err_queue.empty():
            errs.append(err_queue.get_nowait())
        self.assertEqual(errs, [])

        active_bd = _read_jsonl(self.runtime / "board.jsonl")
        active_tr = _read_jsonl(self.runtime / "transitions.jsonl")
        archived = _read_jsonl(self.runtime / "archive.jsonl")
        archived_bd = [r for r in archived if r.get("archive_kind") == "board"]
        archived_tr = [r for r in archived if r.get("archive_kind") == "transition"]

        all_bd = active_bd + archived_bd
        all_tr = active_tr + archived_tr

        expected_bd_count = num_writers * writes_per_writer
        expected_tr_count = expected_bd_count + writes_per_writer

        self.assertEqual(len(all_bd), expected_bd_count)
        self.assertEqual(len(all_tr), expected_tr_count)

        active_bd_seqs = [int(r["seq"]) for r in active_bd]
        active_tr_seqs = [int(r["seq"]) for r in active_tr]
        self.assertTrue(
            all(active_bd_seqs[i] < active_bd_seqs[i + 1] for i in range(len(active_bd_seqs) - 1))
        )
        self.assertTrue(
            all(active_tr_seqs[i] < active_tr_seqs[i + 1] for i in range(len(active_tr_seqs) - 1))
        )

        self.assertEqual(
            sorted(int(r["seq"]) for r in all_bd), list(range(1, expected_bd_count + 1))
        )
        self.assertEqual(
            sorted(int(r["seq"]) for r in all_tr), list(range(1, expected_tr_count + 1))
        )
        self.assertGreater(len(archived_bd), 0)
        self.assertGreater(len(archived_tr), 0)


if __name__ == "__main__":
    unittest.main()
