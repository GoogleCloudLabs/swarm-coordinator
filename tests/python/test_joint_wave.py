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
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import commit_file, git, load_cli, make_repo, record_gate_pass, run_cli

WAVE = ("--wave", "4", "--issue", "10", "--issue", "21")


class JointWaveTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo", remote_url="")
        (self.repo / ".git/info/exclude").write_text(
            ".agents/coordinator/runtime/\n", encoding="utf-8"
        )
        self.cfg = self.repo.parent / "coordinator.json"
        self.start = git(self.repo, "rev-parse", "HEAD")
        self._land(10, "app.txt")
        self.head = self._land(21, "other.txt")
        self._config()

    def _land(self, issue: int, path: str) -> str:
        target = git(self.repo, "branch", "--show-current")
        branch = f"feat/{issue}-change"
        git(self.repo, "checkout", "-b", branch)
        head = commit_file(self.repo, path, f"ticket {issue}\n", f"Implement #{issue}")
        record_gate_pass(self.repo, head, issue=issue)
        git(self.repo, "checkout", target)
        git(self.repo, "merge", "--no-ff", "-m", f"Merge #{issue}", branch)
        return git(self.repo, "rev-parse", "HEAD")

    def _config(self, **options: str | bool) -> None:
        settings = {
            "delivery_mode": "local_branch",
            "overlapping_tickets": "together",
            "auto_merge": True,
            "dry_run": False,
            **options,
        }
        self.cfg.write_text(json.dumps(settings), encoding="utf-8")

    def _run(self, command: str, *args: str, expect: int = 0) -> dict:
        cli = load_cli()
        setup = ["--repo-dir", str(self.repo), "--config-file", str(self.cfg)]
        from coord_lib import wave_handoff

        with (
            mock.patch.object(cli, "_resolve_agentapi_bin", return_value=None),
            mock.patch.object(wave_handoff, "_launch_next_wave", return_value={"launched": False}),
        ):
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
        for args in (("--wave", "5", *WAVE[2:]), (*WAVE[:-2], "--issue", "30")):
            with self.subTest(args=args):
                self._run("verify-wave", *args, expect=2)
                self._held("--write", *args)

    def test_recording_refuses_the_wrong_reviewer(self) -> None:
        self.assertIn("joint-rev-w4", self._record(reviewer="joint-rev-w3", expect=2)["error"])

    def test_replacement_reviewer_can_record_and_reuse_receipt(self) -> None:
        for name in ("joint-rev-w4-2", "joint-rev-w4-0"):
            with self.subTest(name=name):
                self.assertTrue(self._record(reviewer=name)["receipt_recorded"])
                self.assertTrue(self._run("wave-handoff", "--write", *WAVE)["written"])
        for invalid in ("joint-rev-w4-b", "joint-rev-w4-", "joint-rev-w4-2-3"):
            self._record(reviewer=invalid, expect=2)

    def test_joint_receipt_refuses_an_unlanded_ticket(self) -> None:
        git(self.repo, "reset", "--hard", "HEAD^1")
        self.head = git(self.repo, "rev-parse", "HEAD")
        result = self._record(expect=2)
        self.assertIn("21", result["error"])
        self.assertFalse(result["receipt_recorded"])
        self._held("--write", *WAVE)

    def test_joint_receipt_refuses_an_empty_branch_even_with_a_gate(self) -> None:
        git(self.repo, "reset", "--hard", "HEAD^1")
        self.head = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "branch", "-f", "feat/21-change", self.head)
        for has_receipt in (False, True):
            with self.subTest(has_receipt=has_receipt):
                if has_receipt:
                    record_gate_pass(self.repo, self.head, issue=21)
                self.assertIn("#21", self._record(expect=2)["error"])

    def test_joint_receipt_refuses_an_abandoned_ref_to_another_tickets_head(self) -> None:
        git(self.repo, "reset", "--hard", "HEAD^1")
        self.head = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "branch", "feat/21-abandoned", "feat/10-change")
        self.assertIn("#21", self._record(expect=2)["error"])

    def test_one_distinct_ticket_needs_no_joint_receipt(self) -> None:
        single = ("--wave", "4", "--issue", "21", "--issue", "21")
        self.assertFalse(self._run("verify-wave", *single)["receipt_recorded"])
        self.assertTrue(self._run("wave-handoff", "--write", *single)["written"])
        self._run("wave-handoff", "--launch")
        self._held("--launch", *WAVE)

    def test_unrelated_changes_do_not_invalidate_a_review_or_handoff(self) -> None:
        commit_file(self.repo, "unrelated.txt", "extra\n", "Unrelated before recording")
        self.assertTrue(self._record()["receipt_recorded"])
        self.assertTrue(self._run("wave-handoff", "--write", *WAVE)["written"])
        commit_file(self.repo, "different.txt", "more\n", "Unrelated after writing")
        self.assertTrue(self._run("verify-wave", *WAVE)["joint_review_clean"])
        self.assertFalse(self._run("wave-handoff", "--launch")["held"])

    def test_fast_forward_lane_covers_every_path_from_its_branch(self) -> None:
        git(self.repo, "reset", "--hard", "HEAD^1")
        git(self.repo, "branch", "-D", "feat/21-change")
        git(self.repo, "checkout", "-b", "feat/21-change")
        commit_file(self.repo, "first.txt", "first\n", "First ticket commit")
        head = commit_file(self.repo, "second.txt", "second\n", "Second ticket commit")
        record_gate_pass(self.repo, head, issue=21)
        git(self.repo, "checkout", "main")
        git(self.repo, "merge", "--ff-only", "feat/21-change")
        self.head = git(self.repo, "rev-parse", "HEAD")
        self._record()
        commit_file(self.repo, "README.md", "new docs\n", "Unrelated change")
        self.assertTrue(self._run("verify-wave", *WAVE)["joint_review_clean"])
        commit_file(self.repo, "first.txt", "overwritten\n", "Changed wave file")
        self._run("verify-wave", *WAVE, expect=2)

    def test_a_reverted_wave_file_touch_still_invalidates_the_review(self) -> None:
        self._record()
        change = commit_file(self.repo, "other.txt", "updated\n", "Edit wave file")
        git(self.repo, "revert", "--no-edit", change)
        self._run("verify-wave", *WAVE, expect=2)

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

    def test_preview_review_runs_before_the_batch_reaches_main(self) -> None:
        git(self.repo, "branch", "preview/wave-4")
        git(self.repo, "reset", "--hard", self.start)
        self._seed_remote()
        self._config(delivery_mode="wave_preview", wave_gate_command="true")
        git(self.repo, "checkout", "preview/wave-4")
        self.assertTrue(self._run("verify-wave", "--branch", "preview/wave-4")["passed"])
        self._run("verify-wave", *WAVE, expect=2)
        self.assertEqual(self._record()["branch"], "preview/wave-4")
        git(self.repo, "checkout", "main")
        self.assertEqual(git(self.repo, "rev-parse", "main"), self.start)
        self.assertTrue(self._run("wave-handoff", "--write", *WAVE)["written"])

    def test_github_merged_pr_can_prove_a_squash_but_unrelated_merge_cannot(self) -> None:
        ticket_head = git(self.repo, "rev-parse", "feat/21-change")
        git(self.repo, "reset", "--hard", "HEAD^1")
        git(self.repo, "merge", "--squash", "feat/21-change")
        git(self.repo, "commit", "-m", "Squash #21")
        self.head = git(self.repo, "rev-parse", "HEAD")
        self._seed_remote()
        self._config(delivery_mode="github_pr", gh_cli="gh-wave-test")
        pr = {
            "headRefName": "feat/21-change",
            "headRefOid": ticket_head,
            "mergeCommit": {"oid": self.head},
            "isCrossRepository": False,
        }
        run = subprocess.run

        def mock_gh(argv, **kwargs):
            if argv[0] != "gh-wave-test":
                return run(argv, **kwargs)
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps([pr]), stderr="")

        with mock.patch.object(subprocess, "run", side_effect=mock_gh):
            pr["headRefName"] = "feat/99-unrelated"
            self._record(expect=2)
            pr["headRefName"] = "feat/21-change"
            self.assertTrue(self._record()["receipt_recorded"])

    def test_effective_wait_does_not_require_a_joint_review(self) -> None:
        for settings in ({"auto_merge": False}, {"dry_run": True}):
            with self.subTest(settings=settings):
                self._config(**settings)
                self.assertTrue(self._run("verify-wave")["skipped"])
                self.assertTrue(self._run("wave-handoff", "--write")["written"])

    def test_wait_still_skips_unconfigured_verification_and_writes_handoff(self) -> None:
        self._config(overlapping_tickets="wait")
        self.assertTrue(self._run("verify-wave")["skipped"])
        self.assertTrue(self._run("wave-handoff", "--write", "--wave", "4")["written"])
