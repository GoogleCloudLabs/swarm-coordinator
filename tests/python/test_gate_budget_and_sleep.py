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

"""Issue #170: gate speed budgets, the test sleep preflight, and the gate-duration trend."""

from __future__ import annotations

import importlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli, write_config

REFS_DIR = REPO_ROOT / "skills" / "coordinator" / "references"
SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"


def _gate_settings_module():
    if str(SCRIPTS_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPTS_DIR))
    return importlib.import_module("coord_lib.gate_settings")


# Built from parts so this file never adds a wall-clock sleep call of its own.
TIME_SLEEP = "time" + ".sleep("
ASYNCIO_SLEEP = "asyncio" + ".sleep("
THREAD_SLEEP = "Thread" + ".sleep("
# A new-side diff header path, split so it reads as no link in this source.
FAKE_HEADER_PATH = "b" + "/tests/test_fake.py"

# A gate that takes a little over one second without being a Python sleep call.
SLOW_GATE = "sleep 1.3"


class _GateRepoCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo", remote_url="")
        # Track the settings file so later write_config() edits stay inside the
        # .agents/coordinator/ folder that the clean-tree check ignores.
        commit_file(self.repo, ".agents/coordinator/coordinator.json", "{}\n", "add settings")
        self.base = git(self.repo, "rev-parse", "HEAD")
        self.marker = self.tmp / "gate-ran.marker"
        self.touch_gate = f"touch '{self.marker}'"

    def _gate(self, *extra: str, as_json: bool = True) -> tuple[int, dict | str]:
        argv = ["--repo-dir", str(self.repo), "verify-gate", "--issue", "7", *extra]
        if as_json:
            argv.append("--json")
        code, out, err = run_cli(self.cli, argv)
        if not as_json:
            return code, out
        self.assertTrue(out.strip(), err)
        return code, json.loads(out)

    def _receipts(self) -> list[dict]:
        path = self.repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
        if not path.is_file():
            return []
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln]

    def _feature(self, files: dict[str, str]) -> str:
        """Commit `files` on a feature branch off main; returns the new head."""
        git(self.repo, "checkout", "-q", "-b", "feat/7-speed")
        head = ""
        for rel, content in files.items():
            head = commit_file(self.repo, rel, content, f"add {rel}")
        return head


class GateBudgetSettingsTests(_GateRepoCase):
    """AC1: settings are accepted and validated; null means no change at all."""

    def test_ac1_defaults_are_null_budget_and_warn_mode(self) -> None:
        self.assertIn("gate_budget_seconds", self.cli.DEFAULT_CONFIG)
        self.assertIsNone(self.cli.DEFAULT_CONFIG["gate_budget_seconds"])
        self.assertEqual(self.cli.DEFAULT_CONFIG["gate_budget_mode"], "warn")

    def test_ac1_info_reports_the_budget_settings(self) -> None:
        write_config(self.repo, gate_budget_seconds=600, gate_budget_mode="fail")
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        info = json.loads(out)
        self.assertEqual(info["gate_budget_seconds"], 600)
        self.assertEqual(info["gate_budget_mode"], "fail")
        self.assertFalse(
            [w for w in info["config_warnings"] if "gate_budget" in w], info["config_warnings"]
        )

    def test_ac1_info_warns_on_invalid_budget_settings(self) -> None:
        for bad in ({"gate_budget_seconds": "600"}, {"gate_budget_mode": "strict"}):
            with self.subTest(bad=bad):
                write_config(self.repo, **bad)
                code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
                self.assertEqual(code, 0, err)
                key = next(iter(bad))
                warnings = json.loads(out)["config_warnings"]
                self.assertTrue([w for w in warnings if key in w], warnings)

    def test_ac1_invalid_budget_refuses_the_gate_before_running_it(self) -> None:
        bad_settings = [
            {"gate_budget_seconds": "600"},
            {"gate_budget_seconds": 0},
            {"gate_budget_seconds": -5},
            {"gate_budget_seconds": True},
            {"gate_budget_seconds": 600, "gate_budget_mode": "strict"},
            {"gate_budget_seconds": 600, "gate_budget_mode": 3},
        ]
        for bad in bad_settings:
            with self.subTest(bad=bad):
                write_config(self.repo, gate_command=self.touch_gate, **bad)
                code, payload = self._gate()
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["passed"])
                self.assertTrue(payload["gate_budget_error"], payload)
                self.assertFalse(self.marker.exists(), "an invalid budget must stop the run")
                self.assertEqual(self._receipts(), [])

    def test_ac1_null_budget_changes_nothing(self) -> None:
        write_config(self.repo, gate_command="echo ok", gate_budget_seconds=None)
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertIsNone(payload["gate_budget_seconds"])
        self.assertIs(payload["budget_exceeded"], False)
        self.assertIsNone(payload["gate_budget_error"])
        self.assertNotIn("budget_exceeded", self._receipts()[0])

    def test_ac1_blank_mode_falls_back_to_warn_and_never_turns_the_check_off(self) -> None:
        write_config(
            self.repo, gate_command=SLOW_GATE, gate_budget_seconds=1, gate_budget_mode="   "
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["gate_budget_mode"], "warn")
        self.assertIs(payload["budget_exceeded"], True)

    def test_271_ac1_both_invalid_budget_fields_reported_in_error_and_warnings(self) -> None:
        gs = _gate_settings_module()
        cases = [
            ({"gate_budget_mode": "invalid", "gate_budget_seconds": -5}, "invalid"),
            ({"gate_budget_mode": 3, "gate_budget_seconds": "600"}, "warn"),
        ]
        for bad, expected_mode in cases:
            with self.subTest(bad=bad):
                resolved = gs.resolve_gate_budget(bad)
                self.assertIsInstance(resolved, tuple)
                self.assertEqual(len(resolved), 3)
                secs, mode, error = resolved
                self.assertIsNone(secs)
                self.assertEqual(mode, expected_mode)
                self.assertIsInstance(error, str)
                assert error is not None
                self.assertIn("gate_budget_mode", error)
                self.assertIn("gate_budget_seconds", error)

                direct_warnings = gs.gate_settings_warnings(bad)
                self.assertTrue(
                    any("gate_budget_mode" in w for w in direct_warnings), direct_warnings
                )
                self.assertTrue(
                    any("gate_budget_seconds" in w for w in direct_warnings), direct_warnings
                )

                write_config(self.repo, gate_command=self.touch_gate, **bad)
                code_i, out_i, err_i = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "info", "--json"]
                )
                self.assertEqual(code_i, 0, err_i)
                info_warnings = json.loads(out_i)["config_warnings"]
                self.assertTrue(any("gate_budget_mode" in w for w in info_warnings), info_warnings)
                self.assertTrue(
                    any("gate_budget_seconds" in w for w in info_warnings), info_warnings
                )

                code_g, payload = self._gate()
                self.assertEqual(code_g, 1, payload)
                self.assertFalse(payload["passed"])
                gate_err = payload["gate_budget_error"] or ""
                self.assertIn("gate_budget_mode", gate_err)
                self.assertIn("gate_budget_seconds", gate_err)
                self.assertFalse(self.marker.exists(), "invalid budget must stop the run")
                self.assertEqual(self._receipts(), [])

    def test_271_ac2_single_invalid_budget_field_keeps_exact_message_and_valid_unchanged(
        self,
    ) -> None:
        gs = _gate_settings_module()
        single_cases = [
            (
                {"gate_budget_mode": "invalid"},
                (None, "invalid", "gate_budget_mode 'invalid' is unknown; use one of warn, fail."),
                "gate_budget_seconds",
            ),
            (
                {"gate_budget_mode": 3},
                (None, "warn", "gate_budget_mode must be one of warn, fail."),
                "gate_budget_seconds",
            ),
            (
                {"gate_budget_seconds": -5},
                (None, "warn", "gate_budget_seconds must be null or a number >= 1 (got -5)."),
                "gate_budget_mode",
            ),
        ]
        for cfg, expected, absent_field in single_cases:
            with self.subTest(cfg=cfg):
                self.assertEqual(gs.resolve_gate_budget(cfg), expected)
                self.assertNotIn(absent_field, expected[2])
                write_config(self.repo, gate_command=self.touch_gate, **cfg)
                code_i, out_i, err_i = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "info", "--json"]
                )
                self.assertEqual(code_i, 0, err_i)
                info_warnings = json.loads(out_i)["config_warnings"]
                self.assertIn(expected[2], info_warnings)
                code_g, payload = self._gate()
                self.assertEqual(code_g, 1, payload)
                self.assertEqual(payload["gate_budget_error"], expected[2])

        valid_cases = [
            ({"gate_budget_seconds": 60, "gate_budget_mode": "fail"}, (60, "fail", None)),
            ({"gate_budget_seconds": 1.5, "gate_budget_mode": "  WARN  "}, (1.5, "warn", None)),
            ({"gate_budget_seconds": None, "gate_budget_mode": "   "}, (None, "warn", None)),
        ]
        for cfg, expected in valid_cases:
            with self.subTest(valid=cfg):
                self.assertEqual(gs.resolve_gate_budget(cfg), expected)
                write_config(self.repo, gate_command="true", **cfg)
                code_i, out_i, err_i = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "info", "--json"]
                )
                self.assertEqual(code_i, 0, err_i)
                self.assertFalse(
                    [w for w in json.loads(out_i)["config_warnings"] if "gate_budget" in w]
                )
                code_g, payload = self._gate()
                self.assertEqual(code_g, 0, payload)
                self.assertIsNone(payload["gate_budget_error"])


class GateBudgetEnforcementTests(_GateRepoCase):
    """AC2: an over-budget run is reported, and fails the gate only in fail mode."""

    def test_ac2_warn_mode_reports_but_still_passes(self) -> None:
        write_config(self.repo, gate_command=SLOW_GATE, gate_budget_seconds=1)
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["gate_budget_seconds"], 1)
        self.assertEqual(payload["gate_budget_mode"], "warn")
        self.assertIs(payload["budget_exceeded"], True)
        self.assertGreater(payload["duration_seconds"], 1)
        row = self._receipts()[0]
        self.assertIs(row["passed"], True)
        self.assertIs(row["budget_exceeded"], True)

    def test_ac2_warn_mode_prints_a_budget_warning_in_text_mode(self) -> None:
        write_config(self.repo, gate_command=SLOW_GATE, gate_budget_seconds=1)
        code, out = self._gate(as_json=False)
        self.assertEqual(code, 0, out)
        warn_lines = [ln for ln in str(out).splitlines() if "WARNING" in ln and "budget" in ln]
        self.assertTrue(warn_lines, out)

    def test_ac2_fail_mode_fails_the_gate_and_records_a_failed_receipt(self) -> None:
        write_config(
            self.repo, gate_command=SLOW_GATE, gate_budget_seconds=1, gate_budget_mode="fail"
        )
        head = git(self.repo, "rev-parse", "HEAD")
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["passed"])
        self.assertEqual(payload["command_exit_code"], 0)
        self.assertIs(payload["budget_exceeded"], True)
        rows = self._receipts()
        self.assertEqual(len(rows), 1)
        self.assertIs(rows[0]["passed"], False)
        self.assertIs(rows[0]["budget_exceeded"], True)
        self.assertEqual(rows[0]["failure"], "over budget")
        # A failed receipt never unlocks a push.
        self.assertNotIn(head, self.cli._read_gate_receipt_map(self.repo))

    def test_ac2_fail_mode_inside_the_budget_passes(self) -> None:
        write_config(
            self.repo, gate_command="true", gate_budget_seconds=30, gate_budget_mode="fail"
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertIs(payload["budget_exceeded"], False)

    def test_ac2_slow_gate_without_a_budget_is_not_flagged(self) -> None:
        write_config(self.repo, gate_command=SLOW_GATE)
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["budget_exceeded"], False)
        self.assertIsNone(payload["gate_budget_seconds"])


class TestSleepPreflightTests(_GateRepoCase):
    """AC3: added wall-clock sleeps in test files are flagged unless --allow-test-sleep."""

    def _flagged_branch(self) -> None:
        self._feature(
            {
                "tests/test_alpha.py": f"import time\n\n\ndef test_a():\n    {TIME_SLEEP}2)\n",
                "tests/test_beta.py": (
                    f"import asyncio\n\n\nasync def test_b():\n    await {ASYNCIO_SLEEP}1.5)\n"
                ),
                "tests/WaitTest.java": (
                    f"class WaitTest {{\n  void t() {{ {THREAD_SLEEP}250); }}\n}}\n"
                ),
                # Outside tests/: matched only through the default **/*_test.py glob.
                "pkg/worker_test.py": f"import time\n\n\ndef test_w():\n    {TIME_SLEEP}4)\n",
            }
        )

    def test_ac3_added_sleeps_in_test_files_are_flagged_and_fail_the_gate(self) -> None:
        self._flagged_branch()
        code, payload = self._gate("--base", self.base, "--gate-command", self.touch_gate)
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["passed"])
        self.assertFalse(self.marker.exists(), "a sleep finding stops the run like a secret")
        found = {(f["path"], f["line"], f["kind"]) for f in payload["test_speed_findings"]}
        self.assertEqual(
            found,
            {
                ("tests/test_alpha.py", 5, "test_sleep_call"),
                ("tests/test_beta.py", 5, "test_sleep_call"),
                ("tests/WaitTest.java", 2, "test_sleep_call"),
                ("pkg/worker_test.py", 5, "test_sleep_call"),
            },
        )
        for finding in payload["test_speed_findings"]:
            self.assertTrue(finding["detail"])

    def test_ac3_allow_test_sleep_skips_the_scan(self) -> None:
        self._flagged_branch()
        code, payload = self._gate(
            "--base", self.base, "--gate-command", self.touch_gate, "--allow-test-sleep"
        )
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["test_speed_findings"], [])
        self.assertTrue(self.marker.exists())

    def test_ac3_non_test_files_and_sleeps_already_on_the_base_are_not_flagged(self) -> None:
        old = f"import time\n\n\ndef test_old():\n    {TIME_SLEEP}3)\n"
        commit_file(self.repo, "tests/test_old.py", old, "old test with a sleep")
        base = git(self.repo, "rev-parse", "HEAD")
        self._feature(
            {
                "tests/test_old.py": old + "\n\ndef test_more():\n    assert True\n",
                "src/poller.py": f"import time\n\n\ndef wait():\n    {TIME_SLEEP}1)\n",
            }
        )
        code, payload = self._gate("--base", base, "--gate-command", "true")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["test_speed_findings"], [])

    def test_ac3_zero_sleeps_and_comment_lines_are_not_flagged(self) -> None:
        self._feature(
            {
                "tests/test_yield.py": (
                    "import asyncio\nimport time\n\n\n"
                    "async def test_yield():\n"
                    f"    await {ASYNCIO_SLEEP}0)\n"
                    f"    {TIME_SLEEP}0.0)\n"
                    f"    # never call {TIME_SLEEP}5) here\n"
                ),
                "tests/Note.test.js": f"// {THREAD_SLEEP}10) is what we avoid\n",
            }
        )
        code, payload = self._gate("--base", self.base, "--gate-command", "true")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["test_speed_findings"], [])

    def test_ac3_added_lines_starting_with_plus_plus_are_not_file_headers(self) -> None:
        # In a -U0 diff an added line that starts with "++" reads "+++ ...". It must stay
        # part of its hunk: not end the test file, not hide a sleep, not fake a path.
        self._feature(
            {
                "tests/test_banner.py": (
                    'BANNER = """\n++ not a header\n"""\n\n\n'
                    f"def test_banner():\n    {TIME_SLEEP}5)\n"
                ),
                "tests/Inc.java": f"class Inc {{\n++i; {THREAD_SLEEP}500);\n}}\n",
                "src/fixture_text.py": (
                    f'DIFF = """\n++ {FAKE_HEADER_PATH}\n"""\n\n\ndef wait():\n    {TIME_SLEEP}5)\n'
                ),
            }
        )
        code, payload = self._gate("--base", self.base, "--gate-command", self.touch_gate)
        self.assertEqual(code, 1, payload)
        found = {(f["path"], f["line"]) for f in payload["test_speed_findings"]}
        self.assertEqual(found, {("tests/test_banner.py", 7), ("tests/Inc.java", 2)})

    def test_ac3_unreadable_diff_refuses_the_gate_instead_of_passing(self) -> None:
        self._feature({"tests/test_clean.py": "def test_c():\n    assert True\n"})
        real_run = subprocess.run

        def content_diff_fails(cmd, *args, **kwargs):  # type: ignore[no-untyped-def]
            parts = [str(c) for c in cmd] if isinstance(cmd, (list, tuple)) else []
            listing = {"--name-status", "--name-only", "--quiet", "--stat"}
            if "git" in parts[:1] and "diff" in parts and not listing.intersection(parts):
                empty = "" if kwargs.get("text") else b""
                return subprocess.CompletedProcess(parts, 128, empty, empty)
            return real_run(cmd, *args, **kwargs)

        with mock.patch.object(subprocess, "run", side_effect=content_diff_fails):
            code, payload = self._gate("--base", self.base, "--gate-command", self.touch_gate)
        self.assertEqual(code, 1, payload)
        self.assertIs(payload["passed"], False)
        self.assertFalse(self.marker.exists(), "an unreadable diff must stop the run")
        self.assertEqual([f["kind"] for f in payload["test_speed_findings"]], ["diff_unreadable"])

    def test_ac3_test_reviewer_doc_has_speed_hygiene_checks(self) -> None:
        text = (REFS_DIR / "role-test-reviewer.md").read_text(encoding="utf-8")
        lowered = text.lower()
        self.assertIn("fake clock", lowered)
        self.assertIn("--allow-test-sleep", text)
        self.assertIn("fixture", lowered)
        self.assertLess(len(text.encode("utf-8")), 24000)


class GateDurationScorecardTests(unittest.TestCase):
    """AC4: `scorecard --json` and the text view report gate run-time figures."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        write_config(self.repo, gate_budget_seconds=250)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        (self.tmp / "home").mkdir()
        env = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.tmp / "home"),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(self.tmp / "board-data"),
            },
        )
        env.start()
        self.addCleanup(env.stop)

    def _write_receipts(self, rows: list[dict]) -> None:
        (self.runtime / "gate_receipts.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )

    def _scorecard(self, *extra: str) -> str:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = self.cli.main(["--repo-dir", str(self.repo), "scorecard", *extra])
        self.assertEqual(rc, 0, buf.getvalue())
        return buf.getvalue()

    def test_ac4_json_reports_summary_trend_and_budget_from_passing_receipts(self) -> None:
        def row(ts: str, issue: int, secs: float, passed: bool = True) -> dict:
            return {
                "ts": ts,
                "issue": issue,
                "head_oid": f"{issue:040d}",
                "passed": passed,
                "duration_seconds": secs,
            }

        self._write_receipts(
            [
                row("2026-11-03T09:00:00Z", 11, 137),
                row("2026-11-03T09:10:00Z", 11, 211),
                row("2026-11-03T09:20:00Z", 12, 59),
                row("2026-11-03T09:25:00Z", 12, 5003, passed=False),
                row("2026-11-03T09:30:00Z", 11, 913),
                row("2026-11-03T09:40:00Z", 13, 433),
            ]
        )
        card = json.loads(self._scorecard("--json"))
        gd = card["kpis"]["gateDurations"]
        self.assertEqual(gd["runs"], 5)
        self.assertEqual(gd["tickets"], 3)
        self.assertEqual(gd["minSeconds"], 59)
        self.assertEqual(gd["medianSeconds"], 211)
        self.assertEqual(gd["maxSeconds"], 913)
        self.assertEqual(gd["budgetSeconds"], 250)
        self.assertEqual(gd["overBudgetRuns"], 2)
        self.assertEqual(
            gd["byTicket"],
            [
                {"issue": 11, "runs": 3, "medianSeconds": 211},
                {"issue": 12, "runs": 1, "medianSeconds": 59},
                {"issue": 13, "runs": 1, "medianSeconds": 433},
            ],
        )
        self.assertEqual(
            gd["trend"], {"earlyMedianSeconds": 211, "recentMedianSeconds": 433, "ratio": 2.05}
        )
        text = self._scorecard()
        line = next((ln for ln in text.splitlines() if ln.startswith("Gate run time")), "")
        self.assertIn("median 211s", line, text)
        self.assertIn("min 59s", line)
        self.assertIn("max 913s", line)
        self.assertIn("n=5", line)

    def test_ac4_no_receipts_is_no_record_not_zero(self) -> None:
        card = json.loads(self._scorecard("--json"))
        gd = card["kpis"]["gateDurations"]
        self.assertEqual(gd["runs"], 0)
        self.assertIsNone(gd["medianSeconds"])
        self.assertIsNone(gd["minSeconds"])
        self.assertIsNone(gd["maxSeconds"])
        self.assertIsNone(gd["trend"])
        self.assertEqual(gd["byTicket"], [])
        text = self._scorecard()
        self.assertIn("Gate run time: no record", text)


if __name__ == "__main__":
    unittest.main()
