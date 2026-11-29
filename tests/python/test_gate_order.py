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

"""CLI tests for gate-order live warnings in `transition` and reporting in `scorecard` (#19)."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import (
    REPO_ROOT,
    load_cli,
    make_repo,
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    write_config,
)

LGTM_BODY = "### Adversarial Review — Round 1 (`{sha}`) — LGTM\n\nVerified all checks."

BOARD_MAIN = REPO_ROOT / "sidecars" / "board" / "main.mjs"
SLUG = "acme-org/widget-api"
T0 = 1_800_000_000_000


def _ledger_row(issue: int, *, pr: int | None = None, merged: bool = True) -> dict:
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
        "updatedAtMs": T0 + issue * 60_000,
    }


class GateOrderTransitionWarningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, delivery_mode="local_branch")
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.log = self.runtime / "transitions.jsonl"

    def _run_tr(self, *extra: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), "transition", *extra])

    def _rows(self) -> list[dict]:
        if not self.log.is_file():
            return []
        return [
            json.loads(ln) for ln in self.log.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]

    def test_rule_1_warns_when_event_precedes_plan_approved_but_records_and_exits_zero(
        self,
    ) -> None:
        code, out, err = self._run_tr(
            "--issue", "10", "--event", "DRAFT_PR_OPEN", "--pr", "1010", "--json"
        )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["event"], "DRAFT_PR_OPEN")
        self.assertTrue(payload.get("order_warnings"), f"expected order_warnings in {payload}")
        self.assertIn("PLAN_APPROVED", err)
        self.assertEqual([r["event"] for r in self._rows()], ["DRAFT_PR_OPEN"])
        self.assertNotIn("order_warnings", self._rows()[0])

        # Plain (non-JSON) transition call also warns on stderr, records, and exits 0.
        code_plain, out_plain, err_plain = self._run_tr(
            "--issue", "9", "--event", "DRAFT_PR_OPEN", "--pr", "1009"
        )
        self.assertEqual(code_plain, 0, err_plain)
        self.assertIn("PLAN_APPROVED", err_plain)
        self.assertIn("#9", out_plain)
        self.assertIn("DRAFT_PR_OPEN", out_plain)
        self.assertEqual([r["issue"] for r in self._rows()], [10, 9])

    def test_rule_2_warns_for_draft_pr_and_local_pre_pr_without_tests_approved_unless_fast_track(
        self,
    ) -> None:
        self.assertEqual(self._run_tr("--issue", "11", "--event", "PLAN_APPROVED")[0], 0)
        code, out, err = self._run_tr(
            "--issue", "11", "--event", "DRAFT_PR_OPEN", "--pr", "1011", "--json"
        )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertTrue(payload.get("order_warnings"))
        self.assertIn("TESTS_APPROVED", err)
        self.assertEqual([r["event"] for r in self._rows()], ["PLAN_APPROVED", "DRAFT_PR_OPEN"])

        # LOCAL_PRE_PR_READY without TESTS_APPROVED also warns.
        self.assertEqual(self._run_tr("--issue", "12", "--event", "PLAN_APPROVED")[0], 0)
        code2, out2, err2 = self._run_tr(
            "--issue", "12", "--event", "LOCAL_PRE_PR_READY", "--pr", "1012", "--json"
        )
        self.assertEqual(code2, 0, err2)
        self.assertTrue(json.loads(out2).get("order_warnings"))
        self.assertIn("TESTS_APPROVED", err2)

        # Fast-tracked ticket skips TESTS_APPROVED with zero warnings.
        self.assertEqual(self._run_tr("--issue", "13", "--event", "FAST_TRACK_APPROVED")[0], 0)
        code3, out3, err3 = self._run_tr(
            "--issue", "13", "--event", "DRAFT_PR_OPEN", "--pr", "1013", "--json"
        )
        self.assertEqual(code3, 0, err3)
        self.assertFalse(json.loads(out3).get("order_warnings"))
        self.assertEqual(err3.strip(), "")

    def test_rule_3_warns_on_non_forced_takeover_without_adv_clean_and_allows_forced_takeover(
        self,
    ) -> None:
        head = "a" * 40
        record_gate_pass(self.repo, head, issue=14)
        self.assertEqual(self._run_tr("--issue", "14", "--event", "PLAN_APPROVED")[0], 0)
        self.assertEqual(self._run_tr("--issue", "14", "--event", "TESTS_APPROVED")[0], 0)
        self.assertEqual(
            self._run_tr("--issue", "14", "--event", "DRAFT_PR_OPEN", "--pr", "1014")[0], 0
        )

        # Non-forced TAKEOVER without ADV_REVIEW_CLEAN (github_pr mock passes preflight).
        write_config(self.repo, delivery_mode="github_pr", settle_seconds=0, default_reviewers=[])
        node = pr_node(
            1014,
            head,
            comments=[review_comment(LGTM_BODY.format(sha=head[:7]), at="2026-11-07T11:06:00Z")],
        )
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
        ):
            code, out, err = self._run_tr(
                "--issue", "14", "--event", "TAKEOVER", "--pr", "1014", "--json"
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertTrue(payload.get("order_warnings"))
        self.assertIn("ADV_REVIEW_CLEAN", err)

        # Forced TAKEOVER on issue #15 without ADV_REVIEW_CLEAN suppresses Rule 3 warning.
        self.assertEqual(self._run_tr("--issue", "15", "--event", "PLAN_APPROVED")[0], 0)
        self.assertEqual(self._run_tr("--issue", "15", "--event", "TESTS_APPROVED")[0], 0)
        self.assertEqual(
            self._run_tr("--issue", "15", "--event", "DRAFT_PR_OPEN", "--pr", "1015")[0], 0
        )
        code2, out2, err2 = self._run_tr(
            "--issue",
            "15",
            "--event",
            "TAKEOVER",
            "--pr",
            "1015",
            "--force",
            "--reason",
            "manual check completed",
            "--json",
        )
        self.assertEqual(code2, 0, err2)
        self.assertFalse(json.loads(out2).get("order_warnings"))
        self.assertNotIn("ADV_REVIEW_CLEAN", err2)

    def test_rule_4_warns_after_merged_unless_reopened_and_bundle_lookup_uses_archive_and_pr(
        self,
    ) -> None:
        head = "b" * 40
        record_gate_pass(self.repo, head, issue=16)
        # Clean sequence for issue #16 -> no warnings.
        for ev, extra in (
            ("PLAN_APPROVED", ()),
            ("TESTS_APPROVED", ()),
            ("DRAFT_PR_OPEN", ("--pr", "1016")),
            ("ADV_REVIEW_CLEAN", ("--pr", "1016")),
            ("TAKEOVER", ("--head", head)),
            ("MERGED", ("--pr", "1016")),
        ):
            code, out, err = self._run_tr("--issue", "16", "--event", ev, *extra, "--json")
            self.assertEqual(code, 0, err)
            self.assertFalse(
                json.loads(out).get("order_warnings"), f"unexpected warning on {ev}: {err}"
            )
            self.assertEqual(err.strip(), "")

        # Post-MERGED event without REOPENED -> warns Rule 4.
        code_bad, out_bad, err_bad = self._run_tr(
            "--issue", "16", "--event", "ADV_REVIEW_CLEAN", "--pr", "1016", "--json"
        )
        self.assertEqual(code_bad, 0, err_bad)
        self.assertTrue(json.loads(out_bad).get("order_warnings"))
        self.assertIn("MERGED", err_bad)

        # REOPENED starts a clean new cycle on issue #17.
        for ev in (
            "PLAN_APPROVED",
            "TESTS_APPROVED",
            "DRAFT_PR_OPEN",
            "ADV_REVIEW_CLEAN",
            "MERGED",
        ):
            pr_flag = (
                ("--pr", "1017") if ev in ("DRAFT_PR_OPEN", "ADV_REVIEW_CLEAN", "MERGED") else ()
            )
            self.assertEqual(self._run_tr("--issue", "17", "--event", ev, *pr_flag)[0], 0)
        code_reopen, out_reopen, err_reopen = self._run_tr(
            "--issue", "17", "--event", "REOPENED", "--pr", "1017", "--json"
        )
        self.assertEqual(code_reopen, 0, err_reopen)
        self.assertFalse(json.loads(out_reopen).get("order_warnings"))
        code_c2, out_c2, err_c2 = self._run_tr(
            "--issue", "17", "--event", "PLAN_APPROVED", "--json"
        )
        self.assertEqual(code_c2, 0, err_c2)
        self.assertFalse(json.loads(out_c2).get("order_warnings"))

        # Bundled PR #2000: earlier gates archived on primary #20, secondary #21
        # records MERGED with --pr 2000 -> NO false warning.
        archived_rows = [
            {
                "archive_kind": "transition",
                "seq": 1,
                "ts": "2026-11-05T09:00:00Z",
                "issue": 20,
                "pr": None,
                "event": "PLAN_APPROVED",
            },
            {
                "archive_kind": "transition",
                "seq": 2,
                "ts": "2026-11-05T09:10:00Z",
                "issue": 20,
                "pr": None,
                "event": "TESTS_APPROVED",
            },
            {
                "archive_kind": "transition",
                "seq": 3,
                "ts": "2026-11-05T09:20:00Z",
                "issue": 20,
                "pr": 2000,
                "event": "DRAFT_PR_OPEN",
            },
            {
                "archive_kind": "transition",
                "seq": 4,
                "ts": "2026-11-05T09:30:00Z",
                "issue": 20,
                "pr": 2000,
                "event": "ADV_REVIEW_CLEAN",
            },
        ]
        (self.runtime / "archive.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in archived_rows), encoding="utf-8"
        )
        code_b, out_b, err_b = self._run_tr(
            "--issue", "21", "--pr", "2000", "--event", "MERGED", "--json"
        )
        self.assertEqual(code_b, 0, err_b)
        self.assertFalse(json.loads(out_b).get("order_warnings"), err_b)
        self.assertEqual(err_b.strip(), "")

        # Bot PR events are excluded from live order warnings.
        code_bot, out_bot, err_bot = self._run_tr(
            "--issue", "22", "--pr", "2022", "--event", "BOT_PR_APPROVED", "--json"
        )
        self.assertEqual(code_bot, 0, err_bot)
        self.assertFalse(json.loads(out_bot).get("order_warnings"))
        code_bot_m, out_bot_m, err_bot_m = self._run_tr(
            "--issue", "22", "--pr", "2022", "--event", "MERGED", "--json"
        )
        self.assertEqual(code_bot_m, 0, err_bot_m)
        self.assertFalse(json.loads(out_bot_m).get("order_warnings"))


class ScorecardGateOrderCliTests(unittest.TestCase):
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

    def test_scorecard_json_and_text_match_board_main_and_show_none_when_clean(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(1), _ledger_row(2), _ledger_row(3)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = [
                # #1: clean
                {
                    "seq": 1,
                    "ts": "2026-11-05T09:00:00Z",
                    "issue": 1,
                    "pr": None,
                    "event": "PLAN_APPROVED",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-05T09:10:00Z",
                    "issue": 1,
                    "pr": None,
                    "event": "TESTS_APPROVED",
                },
                {
                    "seq": 3,
                    "ts": "2026-11-05T09:20:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "DRAFT_PR_OPEN",
                },
                {
                    "seq": 4,
                    "ts": "2026-11-05T09:30:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "ADV_REVIEW_CLEAN",
                },
                {
                    "seq": 5,
                    "ts": "2026-11-05T09:35:00Z",
                    "issue": 1,
                    "pr": 1001,
                    "event": "TAKEOVER",
                },
                {"seq": 6, "ts": "2026-11-05T09:40:00Z", "issue": 1, "pr": 1001, "event": "MERGED"},
                # #2: out of order (missing PLAN_APPROVED & TESTS_APPROVED)
                {
                    "seq": 7,
                    "ts": "2026-11-05T10:00:00Z",
                    "issue": 2,
                    "pr": 1002,
                    "event": "DRAFT_PR_OPEN",
                },
                {
                    "seq": 8,
                    "ts": "2026-11-05T10:10:00Z",
                    "issue": 2,
                    "pr": 1002,
                    "event": "ADV_REVIEW_CLEAN",
                },
                {"seq": 9, "ts": "2026-11-05T10:20:00Z", "issue": 2, "pr": 1002, "event": "MERGED"},
                # #3: no transitions -> no record
            ]
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            code, out_json, err_json = run_cli(
                self.cli, ["--repo-dir", str(repo), "scorecard", "--json"]
            )
            self.assertEqual(code, 0, err_json)
            cli_card = json.loads(out_json)

            proc = subprocess.run(
                [
                    "node",
                    str(BOARD_MAIN),
                    "--scorecard",
                    "--repo-dir",
                    str(repo),
                    "--window",
                    "all",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            node_card = json.loads(proc.stdout)

            self.assertEqual(cli_card["kpis"]["gateOrder"], node_card["kpis"]["gateOrder"])
            self.assertEqual(cli_card["gateOrderViolations"], node_card["gateOrderViolations"])
            self.assertEqual(cli_card["kpis"]["gateOrder"]["checkedUnits"], 2)
            self.assertEqual(cli_card["kpis"]["gateOrder"]["violationUnits"], 1)
            self.assertEqual(cli_card["kpis"]["gateOrder"]["noRecordUnits"], 1)

            code_txt, out_txt, err_txt = run_cli(self.cli, ["--repo-dir", str(repo), "scorecard"])
            self.assertEqual(code_txt, 0, err_txt)
            gate_lines = [ln for ln in out_txt.splitlines() if ln.startswith("Gate event order:")]
            self.assertEqual(len(gate_lines), 1, out_txt)
            self.assertIn("1 of 2 merged units", gate_lines[0])
            self.assertIn("1 no record", gate_lines[0])
            idx = out_txt.splitlines().index(gate_lines[0])
            bullet_line = out_txt.splitlines()[idx + 1]
            self.assertIn("#2 ", bullet_line)
            self.assertIn("PR#1002", bullet_line)

            # Clean case: 0 violations -> human-readable says "none".
            (runtime / "board_ledger.jsonl").write_text(
                json.dumps(_ledger_row(1)) + "\n", encoding="utf-8"
            )
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions[:6]), encoding="utf-8"
            )
            code_clean, out_clean, err_clean = run_cli(
                self.cli, ["--repo-dir", str(repo), "scorecard"]
            )
            self.assertEqual(code_clean, 0, err_clean)
            clean_gate_lines = [
                ln for ln in out_clean.splitlines() if ln.startswith("Gate event order:")
            ]
            self.assertEqual(len(clean_gate_lines), 1, out_clean)
            self.assertRegex(clean_gate_lines[0], r"Gate event order:\s*none\b")
            self.assertIn("0 of 1 merged units", clean_gate_lines[0])

    def test_scorecard_sanitizes_control_characters_and_honors_full_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [_ledger_row(i) for i in range(1, 24)]
            (runtime / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
            )
            transitions = []
            seq = 0
            for i in range(1, 24):
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T09:50:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "NOTE\x1b[31m\x08_EVENT",
                    }
                )
                seq += 1
                transitions.append(
                    {
                        "seq": seq,
                        "ts": "2026-11-05T10:00:00Z",
                        "issue": i,
                        "pr": 1000 + i,
                        "event": "MERGED",
                    }
                )
            (runtime / "transitions.jsonl").write_text(
                "".join(json.dumps(tr) + "\n" for tr in transitions), encoding="utf-8"
            )

            code_sum, out_sum, err_sum = run_cli(self.cli, ["--repo-dir", str(repo), "scorecard"])
            self.assertEqual(code_sum, 0, err_sum)
            for ctrl in ("\x1b", "\x08"):
                self.assertNotIn(ctrl, out_sum)
            self.assertIn("NOTE?[31m?_EVENT", out_sum)
            self.assertIn("23 of 23 merged units", out_sum)
            self.assertIn("showing 20 of 23", out_sum)
            self.assertIn("--full", out_sum)

            code_full, out_full, err_full = run_cli(
                self.cli, ["--repo-dir", str(repo), "scorecard", "--full"]
            )
            self.assertEqual(code_full, 0, err_full)
            self.assertNotIn("showing 20 of 23", out_full)
            violation_bullets = [
                ln for ln in out_full.splitlines() if ln.strip().startswith("- #") and "PR#" in ln
            ]
            self.assertEqual(len(violation_bullets), 23, out_full)
