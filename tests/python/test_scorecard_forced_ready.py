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

"""CLI tests for forced Ready check reporting in `coord_cli.py scorecard`."""

from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from _support import REPO_ROOT, load_cli, make_repo, write_config

BOARD_MAIN = REPO_ROOT / "sidecars" / "board" / "main.mjs"
SLUG = "acme-org/widget-api"
T0 = 1_800_000_000_000


def _ledger_row(
    issue: int,
    *,
    pr: int | None = None,
    merged: bool = True,
    updated_at_ms: int | None = None,
) -> dict:
    return {
        "key": f"{SLUG}#{issue}",
        "repoSlug": SLUG,
        "issue": issue,
        "prNumber": pr if pr is not None else 1000 + issue,
        "title": f"Ticket {issue}",
        "area": "area:api",
        "gate": 6 if merged else 5,
        "merged": merged,
        "advRounds": 1,
        "updatedAtMs": updated_at_ms if updated_at_ms is not None else T0 + issue * 60_000,
    }


def _escape_row(pr: int, classification: str = "escape") -> dict:
    return {
        "ts": "2026-11-05T14:00:00Z",
        "repo_slug": SLUG,
        "pr": pr,
        "issue": pr - 1000,
        "title": f"Ticket {pr - 1000}",
        "area": "area:api",
        "human_reviewers": ["reviewer1"],
        "reviewer_comments": [
            {"author": "reviewer1", "path": "src/api.py", "line": 4, "body": "Fix boundary."}
        ],
        "distilled": False,
        "classification": classification,
        "rule": f"rule:{classification}",
        "classifier": 1,
    }


class ScorecardForcedReadyCliTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _setup_repo(self, tmp: str) -> tuple[Path, Path]:
        repo = make_repo(Path(tmp) / "repo")
        write_config(repo)
        runtime = repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        (runtime / "escape_sweep.json").write_text(
            json.dumps({"swept_at": "2026-11-05T15:00:00Z", "repo_slug": SLUG}) + "\n",
            encoding="utf-8",
        )
        (Path(tmp) / "home").mkdir(exist_ok=True)
        child_env = mock.patch.dict(
            os.environ,
            {
                "HOME": str(Path(tmp) / "home"),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
            },
        )
        child_env.start()
        self.addCleanup(child_env.stop)
        return repo, runtime

    def _run_scorecard(self, repo: Path, *extra: str) -> str:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = self.cli.main(["--repo-dir", str(repo), "scorecard", *extra])
        self.assertEqual(rc, 0, buf.getvalue())
        return buf.getvalue()

    def _run_board_scorecard(self, repo: Path, window: str = "all") -> dict:
        proc = subprocess.run(
            ["node", str(BOARD_MAIN), "--scorecard", "--repo-dir", str(repo), "--window", window],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_json_and_text_report_forced_counts_window_and_multiline_reason(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(i, merged=(i != 22)) for i in range(1, 23)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = [
                # Issue 1 is outside last20.
                {
                    "seq": 1,
                    "ts": "2026-11-05T09:00:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "TAKEOVER",
                    "forced": True,
                    "reason": "old window override",
                },
                {"seq": 2, "ts": "2026-11-05T09:10:00Z", "issue": 1, "pr": 1001, "event": "MERGED"},
                # Issue 21 is inside last20 with an embedded newline in the human reason.
                {
                    "seq": 3,
                    "ts": "2026-11-05T11:30:00Z",
                    "issue": 21,
                    "pr": 1021,
                    "event": "TAKEOVER",
                    "forced": True,
                    "reason": "line one\nline two\r\nline three",
                },
                {
                    "seq": 4,
                    "ts": "2026-11-05T11:45:00Z",
                    "issue": 21,
                    "pr": 1021,
                    "event": "MERGED",
                },
                # Issue 22 is unmerged, inside last20, checked.
                {
                    "seq": 5,
                    "ts": "2026-11-05T12:00:00Z",
                    "issue": 22,
                    "pr": 1022,
                    "event": "TAKEOVER",
                },
            ]
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            all_card = json.loads(self._run_scorecard(repo, "--json"))
            board_all = self._run_board_scorecard(repo, "all")
            self.assertIn("forcedReady", all_card["kpis"])
            self.assertEqual(all_card["kpis"]["forcedReady"], board_all["kpis"]["forcedReady"])
            self.assertEqual(all_card["forcedReadyEvents"], board_all["forcedReadyEvents"])
            self.assertEqual(all_card["kpis"]["forcedReady"]["forcedPrs"], 2)
            self.assertEqual(all_card["kpis"]["forcedReady"]["checkedPrs"], 1)
            self.assertEqual(all_card["kpis"]["forcedReady"]["readyPrs"], 3)
            self.assertEqual(all_card["kpis"]["forcedReady"]["forcedEvents"], 2)
            self.assertEqual(all_card["kpis"]["forcedReady"]["minMergedPrs"], 5)
            self.assertEqual(len(all_card["forcedReadyEvents"]), 2)

            last20_card = json.loads(self._run_scorecard(repo, "--window", "last20", "--json"))
            board_last20 = self._run_board_scorecard(repo, "last20")
            self.assertEqual(
                last20_card["kpis"]["forcedReady"], board_last20["kpis"]["forcedReady"]
            )
            self.assertEqual(last20_card["forcedReadyEvents"], board_last20["forcedReadyEvents"])
            self.assertEqual(last20_card["kpis"]["forcedReady"]["forcedPrs"], 1)
            self.assertEqual(last20_card["kpis"]["forcedReady"]["checkedPrs"], 1)
            self.assertEqual(last20_card["kpis"]["forcedReady"]["readyPrs"], 2)
            self.assertEqual(last20_card["kpis"]["forcedReady"]["forcedEvents"], 1)
            self.assertEqual(
                [(e["pr"], e["ts"], e["reason"]) for e in last20_card["forcedReadyEvents"]],
                [(1021, "2026-11-05T11:30:00Z", "line one\nline two\r\nline three")],
            )

            plain = self._run_scorecard(repo, "--window", "last20")
            self.assertIn("1 of 2 PRs marked Ready", plain)
            event_lines = [ln for ln in plain.splitlines() if "PR #1021" in ln]
            self.assertEqual(len(event_lines), 1, plain)
            self.assertIn("2026-11-05T11:30:00Z", event_lines[0])
            self.assertIn("line one line two line three", event_lines[0])

    def test_escape_rate_split_respects_threshold_of_five(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            # 5 forced merged PRs (2 escapes -> 40%), 4 checked merged PRs (1 escape -> omitted).
            rows = [_ledger_row(i) for i in range(1, 10)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = []
            seq = 0
            for i in range(1, 6):
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T10:00:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "TAKEOVER",
                        "forced": True,
                        "reason": f"override {i}",
                    }
                )
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T10:15:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "MERGED",
                    }
                )
            for i in range(6, 10):
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T10:00:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "TAKEOVER",
                    }
                )
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T10:15:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "MERGED",
                    }
                )
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )
            (runtime / "human_escapes.jsonl").write_text(
                "".join(json.dumps(_escape_row(pr)) + "\n" for pr in (1001, 1002, 1006)),
                encoding="utf-8",
            )

            card = json.loads(self._run_scorecard(repo, "--json"))
            self.assertIn("forcedReady", card["kpis"])
            fr = card["kpis"]["forcedReady"]
            self.assertEqual(fr["forcedEscapes"], {"escapes": 2, "mergedPrs": 5, "ratePct": 40})
            self.assertEqual(fr["checkedEscapes"], {"escapes": 1, "mergedPrs": 4, "ratePct": None})

            plain = self._run_scorecard(repo)
            self.assertIn("40% (2 of 5 merged PRs)", plain)
            self.assertIn("1 of 4 merged PRs", plain)
            self.assertNotIn("25%", plain)

    def test_zero_forced_and_legacy_records_say_none_and_count_as_checked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(i) for i in range(1, 5)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = [
                {
                    "seq": 1,
                    "ts": "2026-11-05T10:00:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "TAKEOVER",
                },
                {"seq": 2, "ts": "2026-11-05T10:10:00Z", "issue": 1, "pr": 1001, "event": "MERGED"},
                {
                    "seq": 3,
                    "ts": "2026-11-05T10:20:00Z",
                    "issue": 2,
                    "pr": 1002,
                    "event": "TAKEOVER",
                    "forced": "true",
                },
                {"seq": 4, "ts": "2026-11-05T10:30:00Z", "issue": 2, "pr": 1002, "event": "MERGED"},
                {
                    "seq": 5,
                    "ts": "2026-11-05T10:40:00Z",
                    "issue": 3,
                    "pr": 1003,
                    "event": "TAKEOVER",
                    "forced": None,
                },
                {"seq": 6, "ts": "2026-11-05T10:50:00Z", "issue": 3, "pr": 1003, "event": "MERGED"},
                {
                    "seq": 7,
                    "ts": "2026-11-05T11:00:00Z",
                    "issue": 4,
                    "pr": 1004,
                    "event": "TAKEOVER",
                    "forced": 1,
                },
                {"seq": 8, "ts": "2026-11-05T11:10:00Z", "issue": 4, "pr": 1004, "event": "MERGED"},
            ]
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            card = json.loads(self._run_scorecard(repo, "--json"))
            self.assertIn("forcedReady", card["kpis"])
            fr = card["kpis"]["forcedReady"]
            self.assertEqual(fr["forcedPrs"], 0)
            self.assertEqual(fr["checkedPrs"], 4)
            self.assertEqual(fr["readyPrs"], 4)
            self.assertEqual(card["forcedReadyEvents"], [])

            plain = self._run_scorecard(repo)
            self.assertRegex(plain, r"Forced Ready.*none")

    def test_ansi_and_control_characters_in_reason_are_neutralized(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            (runtime / "board_ledger.jsonl").write_text(
                json.dumps(_ledger_row(1)) + "\n", encoding="utf-8"
            )
            transitions = [
                {
                    "seq": 1,
                    "ts": "2026-11-05T10:00:00Z\x1b[31m",
                    "issue": 1,
                    "pr": 1001,
                    "event": "TAKEOVER",
                    "forced": True,
                    "reason": (
                        "ok\x1b[1A\x1b[2K\x08\x07\x00\u2028"
                        "  - PR #999 (2026-01-01T00:00:00Z): fake line"
                    ),
                },
                {"seq": 2, "ts": "2026-11-05T10:15:00Z", "issue": 1, "pr": 1001, "event": "MERGED"},
            ]
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            plain = self._run_scorecard(repo)
            for ctrl in ("\x1b", "\x08", "\x07", "\x00", "\u2028"):
                self.assertNotIn(ctrl, plain)
            event_lines = [ln for ln in plain.splitlines() if ln.strip().startswith("- PR #")]
            self.assertEqual(len(event_lines), 1, plain)
            self.assertIn("PR #1001", event_lines[0])
            self.assertIn("ok?[1A?[2K????", event_lines[0])
            self.assertIn("fake line", event_lines[0])
            raw_json = json.loads(self._run_scorecard(repo, "--json"))
            self.assertIn("\x1b", raw_json["forcedReadyEvents"][0]["reason"])

    def test_omitted_forced_events_prints_note_without_full_and_lists_all_with_full(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(i) for i in range(1, 26)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = []
            seq = 0
            for i in range(1, 26):
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": f"2026-11-05T10:{i:02d}:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "TAKEOVER",
                        "forced": True,
                        "reason": f"override {i}",
                    }
                )
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": f"2026-11-05T11:{i:02d}:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "MERGED",
                    }
                )
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            summary_plain = self._run_scorecard(repo)
            self.assertIn("25 of 25 PRs marked Ready (25 event(s))", summary_plain)
            self.assertEqual(
                len([ln for ln in summary_plain.splitlines() if ln.strip().startswith("- PR #")]),
                20,
            )
            self.assertIn("showing 20 of 25", summary_plain)
            self.assertIn("--full", summary_plain)

            full_plain = self._run_scorecard(repo, "--full")
            self.assertEqual(
                len([ln for ln in full_plain.splitlines() if ln.strip().startswith("- PR #")]),
                25,
            )
            self.assertNotIn("showing 20 of 25", full_plain)

    def test_no_ready_record_remainder_is_shown_in_plain_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(i) for i in range(1, 4)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = [
                {
                    "seq": 1,
                    "ts": "2026-11-05T10:00:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "TAKEOVER",
                    "forced": True,
                    "reason": "f1",
                },
                {"seq": 2, "ts": "2026-11-05T10:05:00Z", "issue": 1, "pr": 1001, "event": "MERGED"},
                {
                    "seq": 3,
                    "ts": "2026-11-05T10:10:00Z",
                    "issue": 2,
                    "pr": 1002,
                    "event": "TAKEOVER",
                },
                {"seq": 4, "ts": "2026-11-05T10:15:00Z", "issue": 2, "pr": 1002, "event": "MERGED"},
                {"seq": 5, "ts": "2026-11-05T10:20:00Z", "issue": 3, "pr": 1003, "event": "MERGED"},
            ]
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )
            (runtime / "human_escapes.jsonl").write_text(
                json.dumps(_escape_row(1003)) + "\n", encoding="utf-8"
            )
            plain = self._run_scorecard(repo)
            self.assertIn("no Ready record: 1 of 1 merged PRs", plain)
