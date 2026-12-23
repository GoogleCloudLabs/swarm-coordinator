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

"""Crash-safe idempotent archival compaction tests (#104 Part 1)."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

UTC = timezone.utc


class _SimulatedCrash(RuntimeError):
    """Raised at a targeted write boundary to simulate crash mid-compaction."""


def _read_lines(path: Path) -> list[str]:
    if not path.is_file():
        return []
    return [ln for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


def _read_parsed_jsonl(path: Path) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for ln in _read_lines(path):
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            out.append(obj)
    return out


class CompactionCrashSafetyTests(unittest.TestCase):
    """AC1/AC2/AC5 behavioral tests for crash-safe archival compaction in transitions.py."""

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

    def _seed_compaction_fixture(self) -> tuple[datetime, datetime]:
        """Seed active issue #12 (seq 1) and expired MERGED issue #10 owning newest seqs (2, 3)."""
        t0 = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
        with mock.patch.object(self.cli, "_utc_now", return_value=t0):
            # Active issue #12 gets seq 1 in both streams.
            self.assertEqual(
                self._run(
                    "board", "--post", "--author", "dev-12", "--issue", "12", "--message", "active"
                )[0],
                0,
            )
            self.assertEqual(
                self._run("transition", "--issue", "12", "--event", "PLAN_APPROVED")[0], 0
            )
            # Expired issue #10 owns the NEWEST pre-compaction sequences (2 and 3) per Pitfall #53.
            self.assertEqual(
                self._run(
                    "board", "--post", "--author", "dev-10", "--issue", "10", "--message", "work 1"
                )[0],
                0,
            )
            self.assertEqual(
                self._run(
                    "board", "--post", "--author", "dev-10", "--issue", "10", "--message", "work 2"
                )[0],
                0,
            )
            self.assertEqual(
                self._run("transition", "--issue", "10", "--event", "PLAN_APPROVED")[0], 0
            )
            self.assertEqual(
                self._run("transition", "--issue", "10", "--event", "MERGED", "--pr", "110")[0], 0
            )
        # Include malformed lines to prove they are preserved cleanly across compaction & replay.
        for fname, bad_line in (
            ("archive.jsonl", "{malformed-archive-line"),
            ("transitions.jsonl", "{malformed-transition-line"),
            ("board.jsonl", "{malformed-board-line"),
        ):
            p = self.runtime / fname
            existing = p.read_text(encoding="utf-8") if p.is_file() else ""
            p.write_text(existing + bad_line + "\n", encoding="utf-8")

        t1 = t0 + timedelta(hours=30)
        return t0, t1

    def _crash_on_replace_target(self, target_filename: str):
        orig_replace = os.replace

        def wrapped(src: Any, dst: Any) -> None:
            if Path(dst).name == target_filename:
                raise _SimulatedCrash(f"simulated crash replacing {target_filename}")
            orig_replace(src, dst)

        return mock.patch("os.replace", side_effect=wrapped)

    def _assert_clean_runtime_files(self, rt_dir: Path) -> None:
        required = {
            "archive.jsonl",
            "board.jsonl",
            "runtime.lock",
            "seq_state.json",
            "transitions.jsonl",
        }
        allowed_side_files = {
            ".gitignore",
            "gh_meta_cache.json",
            "gh_meta_cache.lock",
            "telemetry.jsonl",
            "telemetry.jsonl.lock",
            "telemetry_state.json",
        }
        actual = {p.name for p in rt_dir.iterdir()}
        self.assertTrue(required.issubset(actual), f"Missing runtime files: {required - actual}")
        extra = sorted(actual - required - allowed_side_files)
        self.assertEqual(extra, [], f"Unexpected leftover journal/temp runtime files: {extra}")

    def _assert_converged_state(self, t1: datetime) -> None:
        tr_rows = _read_parsed_jsonl(self.runtime / "transitions.jsonl")
        bd_rows = _read_parsed_jsonl(self.runtime / "board.jsonl")
        arch_rows = _read_parsed_jsonl(self.runtime / "archive.jsonl")

        # Expired issue #10 completely gone from active files.
        self.assertEqual([r["seq"] for r in tr_rows], [1])
        self.assertEqual([r["issue"] for r in tr_rows], [12])
        self.assertEqual([r["seq"] for r in bd_rows], [1])
        self.assertEqual([r["issue"] for r in bd_rows], [12])

        # Malformed lines preserved in all 3 files.
        self.assertIn("{malformed-archive-line", _read_lines(self.runtime / "archive.jsonl"))
        self.assertIn("{malformed-transition-line", _read_lines(self.runtime / "transitions.jsonl"))
        self.assertIn("{malformed-board-line", _read_lines(self.runtime / "board.jsonl"))

        # Zero duplicate (archive_kind, seq) rows in archive.jsonl.
        keys = [(r.get("archive_kind"), r.get("seq")) for r in arch_rows]
        self.assertEqual(len(keys), len(set(keys)), f"Duplicate archived rows found: {keys}")
        self.assertEqual(
            sorted(keys),
            [("board", 2), ("board", 3), ("transition", 2), ("transition", 3)],
        )

        # seq_state.json is consistent and runtime dir has only expected files (no journal/tmp).
        seq_state = json.loads((self.runtime / "seq_state.json").read_text(encoding="utf-8"))
        self.assertEqual(seq_state, {"board": 3, "transitions": 3})
        self._assert_clean_runtime_files(self.runtime)

        # Pitfall #53: new writes advance strictly past archived newest seqs (3 -> 4),
        # and board --read --since 3 returns only the post-compaction message.
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            code, out_bd, err = self._run(
                "board",
                "--post",
                "--author",
                "coordinator",
                "--issue",
                "12",
                "--message",
                "post-compaction",
                "--json",
            )
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out_bd)["seq"], 4)

            code, out_read, err = self._run("board", "--read", "--since", "3", "--json")
            self.assertEqual(code, 0, err)
            read_rows = json.loads(out_read)
            self.assertEqual([r["seq"] for r in read_rows], [4])

            code, out_tr, err = self._run(
                "transition", "--issue", "12", "--event", "RED_TESTS_READY", "--json"
            )
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out_tr)["seq"], 4)

    def test_ac1_interrupt_after_archive_append_then_retry_has_zero_duplicates(self) -> None:
        """AC1: Crashing after archive.jsonl append and retrying leaves zero duplicates."""
        _, t1 = self._seed_compaction_fixture()

        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            with self._crash_on_replace_target("transitions.jsonl"):
                with self.assertRaises(_SimulatedCrash):
                    self.cli._compact_expired_runtime_records(
                        self.repo, {"merged_retention_hours": 24}
                    )

            # Archive already received the 4 rows during the crashed attempt.
            self.assertEqual(len(_read_parsed_jsonl(self.runtime / "archive.jsonl")), 4)

            # Retry converges cleanly without duplicating archived rows.
            self.cli._compact_expired_runtime_records(self.repo, {"merged_retention_hours": 24})

        self._assert_converged_state(t1)

    def test_ac2_interrupt_after_transitions_replace_before_board_replace_then_retry(self) -> None:
        """AC2: Crashing after transitions.jsonl replace removes orphaned board rows on retry."""
        _, t1 = self._seed_compaction_fixture()

        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            with self._crash_on_replace_target("board.jsonl"):
                with self.assertRaises(_SimulatedCrash):
                    self.cli._compact_expired_runtime_records(
                        self.repo, {"merged_retention_hours": 24}
                    )

            # transitions.jsonl lost #10, while board.jsonl still holds #10's orphaned rows.
            self.assertEqual(
                [r["issue"] for r in _read_parsed_jsonl(self.runtime / "transitions.jsonl")],
                [12],
            )
            self.assertEqual(
                [r["issue"] for r in _read_parsed_jsonl(self.runtime / "board.jsonl")],
                [12, 10, 10],
            )

            # Retry converges cleanly and finishes removing #10 from board.jsonl.
            self.cli._compact_expired_runtime_records(self.repo, {"merged_retention_hours": 24})

        self._assert_converged_state(t1)

    def test_ac2_pending_journal_replays_on_next_board_or_transition_append(self) -> None:
        """AC2: Next runtime mutator (_append_board_entry / _append_transition_entry) replays."""
        # Case A: crash before board.jsonl replace, then _append_board_entry runs next.
        _, t1 = self._seed_compaction_fixture()
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            with self._crash_on_replace_target("board.jsonl"):
                with self.assertRaises(_SimulatedCrash):
                    self.cli._compact_expired_runtime_records(
                        self.repo, {"merged_retention_hours": 24}
                    )

            code, out_bd, err = self._run(
                "board",
                "--post",
                "--author",
                "coordinator",
                "--issue",
                "12",
                "--message",
                "next post after crash",
                "--json",
            )
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out_bd)["seq"], 4)

        bd_rows = _read_parsed_jsonl(self.runtime / "board.jsonl")
        self.assertEqual([(r["seq"], r["issue"]) for r in bd_rows], [(1, 12), (4, 12)])
        arch_rows = _read_parsed_jsonl(self.runtime / "archive.jsonl")
        self.assertEqual(len(arch_rows), 4)
        self.assertEqual(
            json.loads((self.runtime / "seq_state.json").read_text(encoding="utf-8")),
            {"board": 4, "transitions": 3},
        )
        self._assert_clean_runtime_files(self.runtime)

        # Case B: crash before board.jsonl replace in a fresh repo, then _append_transition_entry
        # runs next and replays the pending journal before assigning transition seq 4.
        with tempfile.TemporaryDirectory() as tmp_b:
            repo_b = make_repo(Path(tmp_b) / "repo-b")
            write_config(repo_b, merged_retention_hours=24)
            rt_b = repo_b / ".agents" / "coordinator" / "runtime"
            rt_b.mkdir(parents=True, exist_ok=True)
            t0_b = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
            with mock.patch.object(self.cli, "_utc_now", return_value=t0_b):
                for argv in (
                    [
                        "--repo-dir",
                        str(repo_b),
                        "board",
                        "--post",
                        "--author",
                        "dev-12",
                        "--issue",
                        "12",
                        "--message",
                        "active",
                    ],
                    [
                        "--repo-dir",
                        str(repo_b),
                        "transition",
                        "--issue",
                        "12",
                        "--event",
                        "PLAN_APPROVED",
                    ],
                    [
                        "--repo-dir",
                        str(repo_b),
                        "board",
                        "--post",
                        "--author",
                        "dev-10",
                        "--issue",
                        "10",
                        "--message",
                        "work 1",
                    ],
                    [
                        "--repo-dir",
                        str(repo_b),
                        "board",
                        "--post",
                        "--author",
                        "dev-10",
                        "--issue",
                        "10",
                        "--message",
                        "work 2",
                    ],
                    [
                        "--repo-dir",
                        str(repo_b),
                        "transition",
                        "--issue",
                        "10",
                        "--event",
                        "PLAN_APPROVED",
                    ],
                    [
                        "--repo-dir",
                        str(repo_b),
                        "transition",
                        "--issue",
                        "10",
                        "--event",
                        "MERGED",
                        "--pr",
                        "110",
                    ],
                ):
                    self.assertEqual(run_cli(self.cli, argv)[0], 0)
            t1_b = t0_b + timedelta(hours=30)
            with mock.patch.object(self.cli, "_utc_now", return_value=t1_b):
                with self._crash_on_replace_target("board.jsonl"):
                    with self.assertRaises(_SimulatedCrash):
                        self.cli._compact_expired_runtime_records(
                            repo_b, {"merged_retention_hours": 24}
                        )
                code_b, out_tr_b, err_b = run_cli(
                    self.cli,
                    [
                        "--repo-dir",
                        str(repo_b),
                        "transition",
                        "--issue",
                        "12",
                        "--event",
                        "RED_TESTS_READY",
                        "--json",
                    ],
                )
                self.assertEqual(code_b, 0, err_b)
                self.assertEqual(json.loads(out_tr_b)["seq"], 4)
            self.assertEqual(
                [(r["seq"], r["issue"]) for r in _read_parsed_jsonl(rt_b / "board.jsonl")],
                [(1, 12)],
            )
            self.assertEqual(
                [(r["seq"], r["issue"]) for r in _read_parsed_jsonl(rt_b / "transitions.jsonl")],
                [(1, 12), (4, 12)],
            )
            self.assertEqual(len(_read_parsed_jsonl(rt_b / "archive.jsonl")), 4)
            self.assertEqual(
                json.loads((rt_b / "seq_state.json").read_text(encoding="utf-8")),
                {"board": 3, "transitions": 4},
            )
            self._assert_clean_runtime_files(rt_b)

    def test_ac1_ac2_multi_boundary_interrupts_before_seq_state_converge_cleanly(self) -> None:
        """AC1/AC2: Repeated crashes across transitions/board/seq_state converge cleanly."""
        _, t1 = self._seed_compaction_fixture()
        # Simulate stale seq_state.json before crash before seq_state replace.
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            for boundary in ("transitions.jsonl", "board.jsonl", "seq_state.json"):
                if boundary == "seq_state.json":
                    # Reset seq_state lower to verify journal replay restores exact watermarks.
                    (self.runtime / "seq_state.json").write_text(
                        json.dumps({"board": 1, "transitions": 1}) + "\n",
                        encoding="utf-8",
                    )
                with self._crash_on_replace_target(boundary):
                    with self.assertRaises(_SimulatedCrash):
                        self.cli._compact_expired_runtime_records(
                            self.repo, {"merged_retention_hours": 24}
                        )
            # Final retry succeeds.
            self.cli._compact_expired_runtime_records(self.repo, {"merged_retention_hours": 24})

        self._assert_converged_state(t1)

    def test_b1_b2_legacy_seq_reuse_dup_seq_batch_and_torn_archive_tail_recovery(self) -> None:
        """B1/B2: Legacy/duplicate seqs are never dropped and torn archive tail adds newline."""
        from coord_lib import transitions as tr_mod

        # B1a + B1b: legacy archive row (no archive_kind) sharing seq 1 with a new expired issue,
        # plus two distinct board rows for the expired issue sharing seq 5.
        t0 = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
        t1 = t0 + timedelta(hours=30)
        (self.runtime / "archive.jsonl").write_text(
            json.dumps({"seq": 1, "issue": 3, "text": "[#3] old era"}) + "\n",
            encoding="utf-8",
        )
        (self.runtime / "transitions.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in (
                    {
                        "seq": 1,
                        "ts": "2026-11-01T10:00:00Z",
                        "issue": 7,
                        "event": "PLAN_APPROVED",
                    },
                    {
                        "seq": 2,
                        "ts": "2026-11-01T10:05:00Z",
                        "issue": 7,
                        "event": "MERGED",
                        "pr": 70,
                    },
                    {
                        "seq": 3,
                        "ts": "2026-11-02T16:00:00Z",
                        "issue": 8,
                        "event": "PLAN_APPROVED",
                    },
                )
            ),
            encoding="utf-8",
        )
        (self.runtime / "board.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in (
                    {"seq": 1, "issue": 7, "text": "[#7] new era"},
                    {"seq": 5, "issue": 7, "text": "[#7] dup-seq first"},
                    {"seq": 5, "issue": 7, "text": "[#7] dup-seq second"},
                    {"seq": 2, "issue": 8, "text": "[#8] active"},
                )
            ),
            encoding="utf-8",
        )
        with mock.patch.object(self.cli, "_utc_now", return_value=t1):
            res = self.cli._compact_expired_runtime_records(
                self.repo, {"merged_retention_hours": 24}
            )
        self.assertEqual(res, {"archived_issues": 1, "archived_rows": 5})
        arch = _read_parsed_jsonl(self.runtime / "archive.jsonl")
        arch_board_texts = [r["text"] for r in arch if "text" in r]
        self.assertEqual(
            arch_board_texts,
            [
                "[#3] old era",
                "[#7] new era",
                "[#7] dup-seq first",
                "[#7] dup-seq second",
            ],
        )
        self.assertEqual(
            _read_parsed_jsonl(self.runtime / "board.jsonl"),
            [{"seq": 2, "issue": 8, "text": "[#8] active"}],
        )

        # B2: Torn archive.jsonl tail (partial line with no trailing '\n') followed by replay.
        with tempfile.TemporaryDirectory() as tmp_torn:
            repo_torn = make_repo(Path(tmp_torn) / "repo-torn")
            write_config(repo_torn, merged_retention_hours=24)
            rt_torn = repo_torn / ".agents" / "coordinator" / "runtime"
            rt_torn.mkdir(parents=True, exist_ok=True)
            (rt_torn / "transitions.jsonl").write_text(
                "".join(
                    json.dumps(r) + "\n"
                    for r in (
                        {
                            "seq": 1,
                            "ts": "2026-11-01T10:00:00Z",
                            "issue": 7,
                            "event": "PLAN_APPROVED",
                        },
                        {
                            "seq": 2,
                            "ts": "2026-11-01T10:05:00Z",
                            "issue": 7,
                            "event": "MERGED",
                            "pr": 70,
                        },
                        {
                            "seq": 3,
                            "ts": "2026-11-02T16:00:00Z",
                            "issue": 8,
                            "event": "PLAN_APPROVED",
                        },
                    )
                ),
                encoding="utf-8",
            )
            (rt_torn / "board.jsonl").write_text(
                json.dumps({"seq": 1, "issue": 7, "text": "[#7] torn"}) + "\n",
                encoding="utf-8",
            )
            with (
                mock.patch.object(self.cli, "_utc_now", return_value=t1),
                mock.patch.object(
                    tr_mod,
                    "_apply_compaction_journal",
                    side_effect=_SimulatedCrash("crash right after journal write"),
                ),
            ):
                with self.assertRaises(_SimulatedCrash):
                    self.cli._compact_expired_runtime_records(
                        repo_torn, {"merged_retention_hours": 24}
                    )
            journal = json.loads((rt_torn / "compaction_journal.json").read_text(encoding="utf-8"))
            first_line = json.dumps(journal["archived_rows"][0])
            (rt_torn / "archive.jsonl").write_text(
                first_line[: len(first_line) // 2], encoding="utf-8"
            )
            with mock.patch.object(self.cli, "_utc_now", return_value=t1):
                self.cli._compact_expired_runtime_records(repo_torn, {"merged_retention_hours": 24})
            arch_torn = _read_parsed_jsonl(rt_torn / "archive.jsonl")
            self.assertEqual(len(arch_torn), len(journal["archived_rows"]))
            self.assertEqual(
                sorted((r.get("archive_kind"), r.get("seq")) for r in arch_torn),
                [("board", 1), ("transition", 1), ("transition", 2)],
            )
            self.assertEqual(
                [r["issue"] for r in _read_parsed_jsonl(rt_torn / "transitions.jsonl")],
                [8],
            )
            self.assertEqual(_read_parsed_jsonl(rt_torn / "board.jsonl"), [])
            self.assertFalse((rt_torn / "compaction_journal.json").exists())


if __name__ == "__main__":
    unittest.main()
