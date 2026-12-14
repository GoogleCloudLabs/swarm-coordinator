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

"""Issue #171: the wave-end integration gate (verify-wave) and the wave_preview mode."""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli, write_config

REFS_DIR = REPO_ROOT / "skills" / "coordinator" / "references"
RECEIPT_KEYS = {"ts", "branch", "head_oid", "passed", "exit_code", "duration_seconds", "timed_out"}


class _WaveRepoCase(unittest.TestCase):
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
        self.receipts_path = (
            self.repo / ".agents" / "coordinator" / "runtime" / "wave_receipts.jsonl"
        )

    def _wave(self, *extra: str) -> tuple[int, dict]:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "verify-wave", "--json", *extra]
        )
        self.assertTrue(out.strip(), f"no JSON answer (exit {code}): {err}")
        return code, json.loads(out)

    def _rows(self) -> list[dict]:
        if not self.receipts_path.is_file():
            return []
        return [
            json.loads(ln)
            for ln in self.receipts_path.read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]

    def _info(self) -> dict:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)


class WaveSettingsTests(_WaveRepoCase):
    """AC5: wave_gate_command and delivery_mode wave_preview are accepted and validated."""

    def test_ac5_wave_gate_command_defaults_to_null(self) -> None:
        self.assertIn("wave_gate_command", self.cli.DEFAULT_CONFIG)
        self.assertIsNone(self.cli.DEFAULT_CONFIG["wave_gate_command"])

    def test_ac5_info_accepts_wave_preview_and_a_wave_command(self) -> None:
        write_config(self.repo, delivery_mode="wave_preview", wave_gate_command="npm run e2e")
        info = self._info()
        self.assertEqual(info["delivery_mode"], "wave_preview")
        self.assertEqual(info["wave_gate_command"], "npm run e2e")
        self.assertFalse(
            [w for w in info["config_warnings"] if "delivery_mode" in w or "wave_gate" in w],
            info["config_warnings"],
        )

    def test_ac5_existing_delivery_modes_stay_warning_free(self) -> None:
        for mode in ("github_pr", "local_branch"):
            with self.subTest(mode=mode):
                write_config(self.repo, delivery_mode=mode)
                info = self._info()
                self.assertEqual(info["delivery_mode"], mode)
                self.assertIsNone(info["wave_gate_command"])
                self.assertFalse([w for w in info["config_warnings"] if "delivery_mode" in w])

    def test_ac5_unknown_mode_and_bad_wave_command_are_warned(self) -> None:
        cases = [
            ({"delivery_mode": "ftp_upload"}, "delivery_mode"),
            ({"wave_gate_command": 42}, "wave_gate_command"),
            ({"wave_gate_command": "   "}, "wave_gate_command"),
        ]
        for settings, key in cases:
            with self.subTest(settings=settings):
                write_config(self.repo, **settings)
                warnings = self._info()["config_warnings"]
                self.assertTrue([w for w in warnings if key in w], warnings)


class VerifyWaveTests(_WaveRepoCase):
    """AC6: verify-wave runs the wave command with a time limit and records receipts."""

    def test_ac6_unset_command_is_a_skipped_no_op(self) -> None:
        code, payload = self._wave()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["skipped"], True)
        self.assertFalse(self.receipts_path.exists())

    def test_ac6_passing_command_appends_a_sha_pinned_receipt(self) -> None:
        write_config(self.repo, wave_gate_command="echo wave-ok")
        head = git(self.repo, "rev-parse", "HEAD")
        code, payload = self._wave()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["passed"], True)
        self.assertIs(payload.get("skipped", False), False)
        self.assertEqual(payload["head_oid"], head)
        self.assertEqual(payload["branch"], "main")
        self.assertIn("wave-ok", payload["output_tail"])
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(set(rows[0]), RECEIPT_KEYS)
        self.assertEqual(rows[0]["head_oid"], head)
        self.assertEqual(rows[0]["branch"], "main")
        self.assertIs(rows[0]["passed"], True)
        self.assertEqual(rows[0]["exit_code"], 0)
        self.assertIs(rows[0]["timed_out"], False)
        self.assertRegex(rows[0]["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

    def test_ac6_failing_command_exits_non_zero_and_records_a_failed_receipt(self) -> None:
        write_config(self.repo, wave_gate_command="echo broken-wiring; exit 3")
        code, payload = self._wave()
        self.assertEqual(code, 1, payload)
        self.assertIs(payload["passed"], False)
        self.assertEqual(payload["exit_code"], 3)
        self.assertIn("broken-wiring", payload["output_tail"])
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertIs(rows[0]["passed"], False)
        self.assertEqual(rows[0]["exit_code"], 3)

    def test_ac6_each_run_appends_rather_than_overwrites(self) -> None:
        write_config(self.repo, wave_gate_command="true")
        self.assertEqual(self._wave()[0], 0)
        write_config(self.repo, wave_gate_command="false")
        self.assertEqual(self._wave()[0], 1)
        self.assertEqual([r["passed"] for r in self._rows()], [True, False])

    def test_ac6_timeout_flag_stops_the_command_and_records_timed_out(self) -> None:
        write_config(self.repo, wave_gate_command="sleep 20")
        started = time.monotonic()
        code, payload = self._wave("--timeout-seconds", "1")
        self.assertLess(time.monotonic() - started, 12)
        self.assertEqual(code, 1, payload)
        self.assertIs(payload["timed_out"], True)
        self.assertIs(self._rows()[0]["timed_out"], True)
        self.assertIs(self._rows()[0]["passed"], False)

    def test_ac6_time_limit_comes_from_gate_timeout_seconds(self) -> None:
        write_config(self.repo, wave_gate_command="sleep 20", gate_timeout_seconds=1)
        started = time.monotonic()
        code, payload = self._wave()
        self.assertLess(time.monotonic() - started, 12)
        self.assertEqual(code, 1, payload)
        self.assertIs(payload["timed_out"], True)

    def test_ac6_branch_mismatch_refuses_without_a_receipt(self) -> None:
        write_config(self.repo, wave_gate_command="true")
        code, payload = self._wave("--branch", "preview/wave-1")
        self.assertEqual(code, 2, payload)
        self.assertTrue(payload["error"])
        self.assertFalse(self.receipts_path.exists())

    def test_ac6_matching_branch_is_recorded(self) -> None:
        write_config(self.repo, wave_gate_command="true")
        git(self.repo, "checkout", "-q", "-b", "preview/wave-1")
        code, payload = self._wave("--branch", "preview/wave-1")
        self.assertEqual(code, 0, payload)
        self.assertEqual(self._rows()[0]["branch"], "preview/wave-1")

    def test_ac6_dirty_worktree_refuses_without_running(self) -> None:
        marker = self.tmp / "wave-ran.marker"
        write_config(self.repo, wave_gate_command=f"touch '{marker}'")
        (self.repo / "README.md").write_text("# edited, not committed\n", encoding="utf-8")
        code, payload = self._wave()
        self.assertEqual(code, 2, payload)
        self.assertTrue(payload["error"])
        self.assertFalse(marker.exists())
        self.assertFalse(self.receipts_path.exists())

    def test_ac6_invalid_wave_command_refuses_without_a_receipt(self) -> None:
        for bad in ("   ", 42, ["npm", "test"]):
            with self.subTest(bad=bad):
                write_config(self.repo, wave_gate_command=bad)
                code, payload = self._wave()
                self.assertEqual(code, 2, payload)
                self.assertTrue(payload["error"])
                self.assertIs(payload.get("skipped", False), False)
                self.assertFalse(self.receipts_path.exists())

    def test_ac6_runs_in_the_worktree_and_records_in_the_main_checkout(self) -> None:
        write_config(self.repo, wave_gate_command="test -f only-on-preview.txt")
        wt = self.tmp / "preview-wt"
        git(self.repo, "worktree", "add", "-q", "-b", "preview/wave-2", str(wt))
        wt_head = commit_file(wt, "only-on-preview.txt", "x\n", "preview only file")
        code, payload = self._wave("--worktree", str(wt), "--branch", "preview/wave-2")
        self.assertEqual(code, 0, payload)
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["head_oid"], wt_head)
        self.assertEqual(rows[0]["branch"], "preview/wave-2")
        self.assertFalse(
            (wt / ".agents" / "coordinator" / "runtime" / "wave_receipts.jsonl").exists()
        )

    def test_ac6_torn_last_line_does_not_swallow_the_new_receipt(self) -> None:
        write_config(self.repo, wave_gate_command="true")
        self.receipts_path.parent.mkdir(parents=True, exist_ok=True)
        self.receipts_path.write_text('{"ts": "2026-11-03T09:00', encoding="utf-8")
        code, payload = self._wave()
        self.assertEqual(code, 0, payload)
        last = self.receipts_path.read_text(encoding="utf-8").splitlines()[-1]
        self.assertEqual(json.loads(last)["head_oid"], git(self.repo, "rev-parse", "HEAD"))


class WavePreviewDocsTests(unittest.TestCase):
    """AC8: the references give the exact wave_preview handoff and batch-PR flow."""

    def _doc(self, name: str) -> str:
        text = (REFS_DIR / name).read_text(encoding="utf-8")
        self.assertLess(len(text.encode("utf-8")), 24000, name)
        return text

    def test_ac8_gate5_describes_preview_branch_verify_wave_and_batch_pr(self) -> None:
        text = self._doc("gate-5-ready-and-merge.md")
        for needle in ("wave_preview", "preview/wave-", "verify-wave", "wave_receipts.jsonl"):
            self.assertIn(needle, text)
        self.assertRegex(text, r"(?i)batch (draft )?(pull request|PR)")

    def test_ac8_gate6_describes_batch_merge_completion(self) -> None:
        text = self._doc("gate-6-after-merge.md")
        for needle in ("wave_preview", "preview/wave-", "MERGED"):
            self.assertIn(needle, text)

    def test_ac8_developer_and_setup_docs_name_the_new_mode(self) -> None:
        dev = self._doc("role-developer.md")
        self.assertIn("wave_preview", dev)
        self.assertIn("--allow-test-sleep", dev)
        self.assertIn("budget_exceeded", dev)
        self.assertIn("wave_preview", self._doc("setup-and-backends.md"))


if __name__ == "__main__":
    unittest.main()
