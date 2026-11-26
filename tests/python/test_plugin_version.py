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

"""The version line: `Swarm Coordinator <number> (<commit id>)`.

The number comes from plugin.json. The commit id is the short id of the plugin's own
checkout, left out when the plugin is not a git checkout or git fails, and followed by
"modified" when the checkout has uncommitted changes. The board shows the same line.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli


def _write_manifest(root: Path, version: str = "9.8.7", title: str = "Swarm Coordinator") -> None:
    root.mkdir(parents=True, exist_ok=True)
    (root / "plugin.json").write_text(
        json.dumps({"name": "swarm-coordinator", "displayName": title, "version": version}),
        encoding="utf-8",
    )


class PluginVersionTests(unittest.TestCase):
    cli: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()

    def _checkout(self, version: str = "9.8.7") -> tuple[Path, str]:
        repo = make_repo(self.tmp / "plugin", remote_url="")
        _write_manifest(repo, version)
        git(repo, "add", "plugin.json")
        git(repo, "commit", "-q", "-m", "add manifest")
        return repo, git(repo, "rev-parse", "--short", "HEAD").strip()

    def test_a_folder_with_no_git_shows_the_number_alone(self) -> None:
        root = self.tmp / "unpacked"
        _write_manifest(root)
        info = self.cli.plugin_version_info(root)
        self.assertEqual(
            info,
            {
                "version": "9.8.7",
                "commit": "",
                "modified": False,
                "label": "Swarm Coordinator 9.8.7",
            },
        )

    def test_the_number_is_read_from_plugin_json(self) -> None:
        root = self.tmp / "unpacked"
        for version in ("1.2.3", "10.0.0-rc.1"):
            _write_manifest(root, version)
            self.assertEqual(
                self.cli.plugin_version_info(root)["label"], f"Swarm Coordinator {version}"
            )

    def test_a_git_checkout_shows_its_short_commit_id(self) -> None:
        repo, short = self._checkout()
        info = self.cli.plugin_version_info(repo)
        self.assertEqual(info["commit"], short)
        self.assertFalse(info["modified"])
        self.assertEqual(info["label"], f"Swarm Coordinator 9.8.7 ({short})")

    def test_uncommitted_changes_add_the_word_modified(self) -> None:
        repo, short = self._checkout()
        (repo / "notes.txt").write_text("not tracked\n", encoding="utf-8")
        self.assertEqual(
            self.cli.plugin_version_info(repo)["label"], f"Swarm Coordinator 9.8.7 ({short})"
        )
        (repo / "README.md").write_text("# changed\n", encoding="utf-8")
        info = self.cli.plugin_version_info(repo)
        self.assertTrue(info["modified"])
        self.assertEqual(info["label"], f"Swarm Coordinator 9.8.7 ({short} modified)")

    def test_a_stamped_folder_with_no_git_shows_the_stamped_commit(self) -> None:
        root = self.tmp / "installed"
        _write_manifest(root)
        (root / "BUILD_COMMIT").write_text("abc1234\n", encoding="utf-8")
        self.assertEqual(
            self.cli.plugin_version_info(root),
            {
                "version": "9.8.7",
                "commit": "abc1234",
                "modified": False,
                "label": "Swarm Coordinator 9.8.7 (abc1234)",
            },
        )

    def test_a_git_checkout_ignores_the_stamp(self) -> None:
        repo, short = self._checkout()
        (repo / "BUILD_COMMIT").write_text("abc1234\n", encoding="utf-8")
        info = self.cli.plugin_version_info(repo)
        self.assertEqual(info["commit"], short)
        self.assertNotEqual(short, "abc1234")
        self.assertEqual(info["label"], f"Swarm Coordinator 9.8.7 ({short})")
        # Git stays the source even when git cannot be run.
        with mock.patch.object(self.cli.subprocess, "run", side_effect=FileNotFoundError("git")):
            self.assertEqual(self.cli.plugin_version_info(repo)["label"], "Swarm Coordinator 9.8.7")

    def test_a_stamp_that_is_not_a_commit_id_is_ignored(self) -> None:
        root = self.tmp / "installed"
        _write_manifest(root)
        for text in ("", "main\n", "abc1234 modified\n", "<b>abc1234</b>\n", "g" * 7, "ab\n"):
            with self.subTest(text=text):
                (root / "BUILD_COMMIT").write_text(text, encoding="utf-8")
                self.assertEqual(
                    self.cli.plugin_version_info(root)["label"], "Swarm Coordinator 9.8.7"
                )
        (root / "BUILD_COMMIT").unlink()
        (root / "BUILD_COMMIT").mkdir()
        self.assertEqual(self.cli.plugin_version_info(root)["label"], "Swarm Coordinator 9.8.7")

    def test_a_stamped_folder_inside_someone_elses_checkout_uses_the_stamp(self) -> None:
        outer = make_repo(self.tmp / "outer", remote_url="")
        inner = outer / "vendor" / "plugin"
        _write_manifest(inner)
        (inner / "BUILD_COMMIT").write_text("abc1234\n", encoding="utf-8")
        self.assertEqual(
            self.cli.plugin_version_info(inner)["label"], "Swarm Coordinator 9.8.7 (abc1234)"
        )

    def test_a_folder_inside_someone_elses_checkout_shows_the_number_alone(self) -> None:
        outer = make_repo(self.tmp / "outer", remote_url="")
        inner = outer / "vendor" / "plugin"
        _write_manifest(inner)
        commit_file(outer, "vendor/plugin/keep.txt", "x\n", "vendor the plugin")
        info = self.cli.plugin_version_info(inner)
        self.assertEqual(info["commit"], "")
        self.assertEqual(info["label"], "Swarm Coordinator 9.8.7")

    def test_a_linked_worktree_is_its_own_checkout(self) -> None:
        repo, _ = self._checkout()
        linked = self.tmp / "linked"
        git(repo, "worktree", "add", "-q", "-b", "side", str(linked))
        commit_file(linked, "side.txt", "x\n", "side commit")
        short = git(linked, "rev-parse", "--short", "HEAD").strip()
        self.assertEqual(
            self.cli.plugin_version_info(linked)["label"], f"Swarm Coordinator 9.8.7 ({short})"
        )

    def test_a_git_failure_shows_the_number_alone(self) -> None:
        repo, _ = self._checkout()
        for failure in (FileNotFoundError("git"), subprocess.TimeoutExpired("git", 5)):
            with (
                self.subTest(failure=type(failure).__name__),
                mock.patch.object(self.cli.subprocess, "run", side_effect=failure),
            ):
                self.assertEqual(
                    self.cli.plugin_version_info(repo)["label"], "Swarm Coordinator 9.8.7"
                )

    def test_git_settings_left_by_a_hook_do_not_change_the_answer(self) -> None:
        repo, short = self._checkout()
        other = make_repo(self.tmp / "other", remote_url="")
        hook_env = {"GIT_DIR": str(other / ".git"), "GIT_WORK_TREE": str(other)}
        with mock.patch.dict(os.environ, hook_env):
            self.assertEqual(self.cli.plugin_version_info(repo)["commit"], short)

    def test_a_missing_or_broken_manifest_says_so(self) -> None:
        root = self.tmp / "empty"
        root.mkdir()
        self.assertEqual(
            self.cli.plugin_version_info(root)["label"], "Swarm Coordinator (version unknown)"
        )
        (root / "plugin.json").write_text("{not json", encoding="utf-8")
        info = self.cli.plugin_version_info(root)
        self.assertEqual(info["version"], "")
        self.assertEqual(info["label"], "Swarm Coordinator (version unknown)")

    def test_only_a_text_version_counts(self) -> None:
        # The board reads the same file with a stricter JSON reader. Both must agree.
        root = self.tmp / "odd"
        root.mkdir()
        for text in (
            '{"version": 1.0}',
            '{"version": 4}',
            '{"version": null}',
            '{"version": ["0.4.0"]}',
            '{"version": "0.4.0", "weight": NaN}',
            '["0.4.0"]',
            "[" * 100_000 + "]" * 100_000,
        ):
            with self.subTest(text=text):
                (root / "plugin.json").write_text(text, encoding="utf-8")
                info = self.cli.plugin_version_info(root)
                self.assertEqual(info["version"], "")
                self.assertEqual(info["label"], "Swarm Coordinator (version unknown)")

    def test_a_staged_change_counts_as_modified(self) -> None:
        repo, short = self._checkout()
        (repo / "added.txt").write_text("new\n", encoding="utf-8")
        git(repo, "add", "added.txt")
        self.assertEqual(
            self.cli.plugin_version_info(repo)["label"],
            f"Swarm Coordinator 9.8.7 ({short} modified)",
        )

    def test_the_version_flag_prints_the_line_for_this_plugin(self) -> None:
        code, out, err = run_cli(self.cli, ["--version"])
        self.assertEqual(code, 0, err)
        manifest = json.loads((REPO_ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(out, self.cli.plugin_version_info()["label"] + "\n")
        self.assertTrue(out.startswith(f"Swarm Coordinator {manifest['version']}"), out)
        self.assertEqual(len(out.splitlines()), 1)

    def test_the_version_flag_needs_no_subcommand_and_no_repository(self) -> None:
        with mock.patch.object(self.cli, "plugin_version_info") as info:
            info.return_value = {"label": "Swarm Coordinator 9.8.7 (abc1234)"}
            code, out, _ = run_cli(self.cli, ["--version"])
        self.assertEqual((code, out), (0, "Swarm Coordinator 9.8.7 (abc1234)\n"))

    def test_other_commands_do_not_ask_git_for_the_version(self) -> None:
        with mock.patch.object(self.cli, "plugin_version_info") as info:
            code, _, _ = run_cli(self.cli, ["--help"])
        self.assertEqual(code, 0)
        info.assert_not_called()


if __name__ == "__main__":
    unittest.main()
