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

"""When an earlier review still stands: pure merges of main, and archived bot history."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

from _support import commit_file, git, load_cli, make_repo, set_origin_main

APP_V1 = "def total(items):\n    return sum(items)\n\n\ndef label():\n    return 'widget'\n"
APP_PR = APP_V1.replace("return sum(items)", "return sum(i for i in items if i)")


class PureMainMergeTests(unittest.TestCase):
    """A merge of main keeps the earlier approval only when it adds nothing of its own."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        commit_file(self.repo, "src/app.py", APP_V1, "feat: app")
        commit_file(self.repo, "docs/guide.md", "# Guide\n", "docs: guide")
        set_origin_main(self.repo)
        git(self.repo, "checkout", "-q", "-b", "feat/7-change")
        self.reviewed = commit_file(self.repo, "src/app.py", APP_PR, "feat: skip empty items")
        self.pr_files = ["src/app.py"]

    def _advance_main(self, rel_path: str, content: str) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(self.repo, rel_path, content, f"main: change {rel_path}")
        set_origin_main(self.repo)
        git(self.repo, "checkout", "-q", "feat/7-change")

    def _is_pure(self) -> bool:
        head = git(self.repo, "rev-parse", "HEAD")
        return self.cli.is_pure_main_merge_since_adv_lgtm(
            self.repo, self.reviewed[:7], head, self.pr_files, base_branch="main"
        )

    def test_clean_merge_of_main_is_pure(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-edit", "origin/main")
        self.assertTrue(self._is_pure())

    def test_clean_merge_where_both_sides_changed_the_same_file_is_pure(self) -> None:
        self._advance_main("src/app.py", APP_V1.replace("'widget'", "'gadget'"))
        git(self.repo, "merge", "-q", "--no-edit", "origin/main")
        self.assertTrue(self._is_pure())

    def test_merge_with_a_hand_edit_to_a_file_already_in_the_pull_request_is_not_pure(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-commit", "--no-ff", "origin/main")
        (self.repo / "src" / "app.py").write_text(
            APP_PR + "\n\ndef slipped_in():\n    return 'not reviewed'\n", encoding="utf-8"
        )
        git(self.repo, "add", "src/app.py")
        git(self.repo, "commit", "-q", "--no-edit")
        self.assertFalse(self._is_pure())

    def test_merge_with_a_hand_edit_to_another_file_is_not_pure(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-commit", "--no-ff", "origin/main")
        (self.repo / "docs" / "guide.md").write_text("# Guide\n\nRewritten.\n", encoding="utf-8")
        git(self.repo, "add", "docs/guide.md")
        git(self.repo, "commit", "-q", "--no-edit")
        self.assertFalse(self._is_pure())

    def _conflicting_merge(self) -> None:
        self._advance_main(
            "src/app.py", APP_V1.replace("return sum(items)", "return sum(items, 0)")
        )
        git(self.repo, "merge", "-q", "--no-edit", "origin/main", check=False)
        self.assertIn("UU", git(self.repo, "status", "--porcelain"))

    def test_conflict_settled_by_taking_one_side_whole_is_not_pure(self) -> None:
        # Taking "ours" drops the change main made. Nobody reviewed that choice, and a
        # squash merge of the pull request would then undo main's change.
        self._conflicting_merge()
        git(self.repo, "checkout", "--ours", "--", "src/app.py")
        git(self.repo, "add", "src/app.py")
        git(self.repo, "commit", "-q", "--no-edit")
        self.assertFalse(self._is_pure())

    def test_merge_that_discards_main_with_the_ours_strategy_is_not_pure(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-edit", "-s", "ours", "origin/main")
        self.assertFalse(self._is_pure())

    def test_merge_that_prefers_ours_on_conflict_is_not_pure(self) -> None:
        self._advance_main(
            "src/app.py", APP_V1.replace("return sum(items)", "return sum(items, 0)")
        )
        git(self.repo, "merge", "-q", "--no-edit", "-X", "ours", "origin/main")
        self.assertFalse(self._is_pure())

    def test_conflict_settled_with_new_content_is_not_pure(self) -> None:
        self._conflicting_merge()
        (self.repo / "src" / "app.py").write_text(
            APP_V1.replace("return sum(items)", "return sum((i for i in items if i), 0)"),
            encoding="utf-8",
        )
        git(self.repo, "add", "src/app.py")
        git(self.repo, "commit", "-q", "--no-edit")
        self.assertFalse(self._is_pure())

    def test_git_too_old_for_the_merge_check_gets_one_warning_and_no_carry_over(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-edit", "origin/main")
        self.cli._OLD_GIT_NOTICE_SHOWN.clear()
        err = io.StringIO()
        with (
            mock.patch.object(self.cli, "_git_version", return_value=(2, 30, 1)),
            redirect_stderr(err),
        ):
            self.assertFalse(self._is_pure())
            self.assertFalse(self._is_pure())
        lines = [ln for ln in err.getvalue().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1)
        self.assertIn("2.38", lines[0])
        self.assertIn("2.30.1", lines[0])

    def test_a_new_enough_git_gets_no_warning(self) -> None:
        self._advance_main("docs/guide.md", "# Guide\n\nMore words.\n")
        git(self.repo, "merge", "-q", "--no-edit", "origin/main")
        self.cli._OLD_GIT_NOTICE_SHOWN.clear()
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertTrue(self._is_pure())
        self.assertEqual(err.getvalue(), "")

    def test_an_ordinary_commit_after_the_review_is_not_pure(self) -> None:
        commit_file(self.repo, "src/app.py", APP_PR + "\nX = 1\n", "feat: more")
        self.assertFalse(self._is_pure())


class BotPullRequestHistoryTests(unittest.TestCase):
    """Bot pull request state must survive the move from the live log to the archive."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True)

    def _write_transitions(self, rows: list[dict]) -> None:
        (self.runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )

    def test_archived_bot_state_is_read_back(self) -> None:
        self._write_transitions(
            [
                {
                    "seq": 1,
                    "ts": "2026-11-01T10:00:00Z",
                    "issue": 31,
                    "pr": 31,
                    "event": "BOT_PR_APPROVED",
                    "head_oid": "abc1234",
                    "agent": "coordinator",
                    "reason": "patch bump, gate passed",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-01T10:30:00Z",
                    "issue": 31,
                    "pr": 31,
                    "event": "MERGED",
                    "agent": "pr-mgr",
                },
            ]
        )
        before = self.cli._read_bot_pr_transition_map(self.repo)
        self.assertEqual(before[31]["event"], "BOT_PR_APPROVED")

        result = self.cli._compact_expired_runtime_records(self.repo, {"merged_retention_hours": 1})
        self.assertEqual(result["archived_issues"], 1)
        self.assertEqual((self.runtime / "transitions.jsonl").read_text(encoding="utf-8"), "")
        archived = [
            json.loads(ln)
            for ln in (self.runtime / "archive.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        self.assertTrue(all(row["archive_kind"] == "transition" for row in archived))

        after = self.cli._read_bot_pr_transition_map(self.repo)
        self.assertEqual(after[31]["event"], "BOT_PR_APPROVED")
        self.assertEqual(after[31]["head_oid"], "abc1234")
        self.assertEqual(after[31]["reason"], "patch bump, gate passed")

    def test_archived_board_messages_are_not_read_as_transitions(self) -> None:
        (self.runtime / "archive.jsonl").write_text(
            json.dumps(
                {
                    "archive_kind": "board",
                    "issue": 31,
                    "pr": 31,
                    "event": "BOT_PR_CONCERNS",
                    "text": "a board message that happens to carry an event field",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        self.assertEqual(self.cli._read_bot_pr_transition_map(self.repo), {})


if __name__ == "__main__":
    unittest.main()
