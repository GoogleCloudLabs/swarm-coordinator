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

"""Together-mode wave completion checks (#307)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import commit_file, git, load_cli, make_repo, run_cli

WAVE = ("--wave", "4", "--issue", "10", "--issue", "21")


class JointWaveTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo", remote_url="")
        self.cfg = self.repo.parent / "coordinator.json"
        self.head = commit_file(self.repo, "app.txt", "merged work\n", "integrate wave")
        self._config()

    def _config(self, **options: str) -> None:
        settings = {"delivery_mode": "local_branch", "overlapping_tickets": "together", **options}
        self.cfg.write_text(json.dumps(settings), encoding="utf-8")

    def _run(self, command: str, *args: str, expect: int = 0) -> dict:
        cli = load_cli()
        setup = ["--repo-dir", str(self.repo), "--config-file", str(self.cfg)]
        with mock.patch.object(cli, "_resolve_agentapi_bin", return_value=None):
            code, out, err = run_cli(cli, [*setup, command, *args, "--json"])
        self.assertEqual(code, expect, out or err)
        return json.loads(out)

    def _record(self, *, reviewer: str = "joint-rev-w4", expect: int = 0) -> dict:
        flags = ("--joint-clean", self.head, "--reviewer", reviewer)
        return self._run("verify-wave", *WAVE, *flags, expect=expect)

    def _held(self, *args: str) -> dict:
        result = self._run("wave-handoff", *args, expect=1)
        self.assertTrue(result["held"], result)
        return result

    def _seed_remote(self) -> Path:
        remote = self.repo.parent / "remote.git"
        git(self.repo, "init", "--bare", str(remote))
        git(self.repo, "remote", "add", "origin", str(remote))
        git(self.repo, "push", "origin", "main")
        return remote

    def test_missing_joint_review_holds_verification_and_handoff(self) -> None:
        result = self._run("verify-wave", *WAVE, expect=2)
        self.assertIn("joint review", result["error"].lower())
        hold = self._held("--write", *WAVE)["holds"][0]
        self.assertEqual(hold["condition"], "joint_review_pending")
        self.assertFalse((self.repo / ".agents/coordinator/runtime/wave_handoff.md").exists())

    def test_other_holds_do_not_suggest_skipping_joint_review(self) -> None:
        (self.repo / "unsaved.txt").write_text("unsaved\n", encoding="utf-8")
        self.assertIn("joint review", self._held("--write", *WAVE)["guidance"].lower())

    def test_plain_base_verification_is_not_a_together_closure(self) -> None:
        self.assertIn("--wave", self._run("verify-wave", expect=2)["error"])

    def test_current_review_allows_verification_and_handoff_without_a_test_command(self) -> None:
        self.assertTrue(self._record()["receipt_recorded"])
        reordered = ("--wave", "4", "--issue", "21", "--issue", "10")
        self.assertTrue(self._run("verify-wave", *reordered)["joint_review_clean"])
        self.assertTrue(self._run("wave-handoff", "--write", *reordered)["written"])
        self._run("wave-handoff", "--launch")

    def test_receipt_does_not_cover_a_different_wave_or_ticket_set(self) -> None:
        self._record()
        for args in (("--wave", "5", *WAVE[2:]), WAVE[:-2]):
            with self.subTest(args=args):
                self._run("verify-wave", *args, expect=2)
                self._held("--write", *args)

    def test_recording_refuses_the_wrong_reviewer(self) -> None:
        self.assertIn("joint-rev-w4", self._record(reviewer="joint-rev-w3", expect=2)["error"])

    def test_recording_refuses_an_old_review_after_the_base_moves(self) -> None:
        commit_file(self.repo, "app.txt", "new base\n", "base moved")
        self.assertIn("base", self._record(expect=2)["error"].lower())

    def test_launch_refuses_a_note_for_the_old_base_even_after_a_new_review(self) -> None:
        self._record()
        self._run("wave-handoff", "--write", *WAVE)
        self.head = commit_file(self.repo, "app.txt", "joint fixes\n", "fix interaction")
        self._run("verify-wave", *WAVE, expect=2)
        self._record()
        self.assertEqual(self._held("--launch")["holds"][0]["condition"], "joint_review_pending")

    def test_failed_wave_command_invalidates_the_earlier_clean_receipt(self) -> None:
        self._record()
        self._config(wave_gate_command="false")
        self.assertFalse(self._record(expect=1)["passed"])
        self._run("verify-wave", *WAVE, expect=2)

    def test_remote_base_advancing_blocks_verification_even_with_stale_tracking_ref(self) -> None:
        remote = self._seed_remote()
        self._config(delivery_mode="github_pr")
        self._record()
        other = make_repo(self.repo.parent / "other", remote_url="", with_origin_ref=False)
        git(other, "fetch", str(remote), "main")
        git(other, "reset", "--hard", "FETCH_HEAD")
        commit_file(other, "app.txt", "new remote base\n", "new remote commit")
        git(other, "push", str(remote), "main")
        self.assertEqual(git(self.repo, "rev-parse", "origin/main"), self.head)
        self._run("verify-wave", *WAVE, expect=2)
        self._held("--write", *WAVE)

    def test_pre_merge_preview_gate_is_not_joint_review(self) -> None:
        self._seed_remote()
        self._config(delivery_mode="wave_preview", wave_gate_command="true")
        git(self.repo, "checkout", "-b", "preview/wave-4")
        self.assertTrue(self._run("verify-wave", "--branch", "preview/wave-4")["passed"])
        self._record(expect=2)
        git(self.repo, "checkout", "main")
        self._held("--write", *WAVE)

    def test_wait_still_skips_unconfigured_verification_and_writes_handoff(self) -> None:
        self._config(overlapping_tickets="wait")
        self.assertTrue(self._run("verify-wave")["skipped"])
        self.assertTrue(self._run("wave-handoff", "--write", "--wave", "4")["written"])
