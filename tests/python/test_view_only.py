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

"""A project the board is only looking at gets nothing saved in its folder.

The board sets `COORD_VIEW_ONLY=1` when it refreshes a project that has no swarm selected
or is not set up. The command-line tool then writes no cache file, makes no runtime
folder, records no CI failure and fetches nothing.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import load_cli


def _files(root: Path) -> list[str]:
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


class ViewOnlyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "project"
        self.root.mkdir()

    def test_the_setting_is_off_unless_it_is_exactly_one(self) -> None:
        for value, want in (("1", True), (" 1 ", True), ("", False), ("0", False), ("true", False)):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": value}):
                self.assertEqual(self.cli._view_only(), want)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("COORD_VIEW_ONLY", None)
            self.assertFalse(self.cli._view_only())

    def test_no_cache_file_and_no_folder_when_view_only(self) -> None:
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            out = self.cli.update_gh_meta_cache(
                self.root, issues={"5": {"number": 5, "title": "Add a thing"}}, sync_warning="boom"
            )
            self.assertEqual(out["issues"], {})
            runtime = self.cli._runtime_dir_path(self.root)
        self.assertEqual(_files(self.root), [])
        self.assertFalse((self.root / ".agents").exists())
        self.assertEqual(runtime, self.root / self.cli.DEFAULT_RUNTIME_REL)

    def test_a_cache_file_that_is_there_is_read_and_left_alone(self) -> None:
        self.cli.update_gh_meta_cache(
            self.root, issues={"5": {"number": 5, "title": "Add a thing"}}
        )
        cache = self.root / self.cli.DEFAULT_RUNTIME_REL / "gh_meta_cache.json"
        before = cache.read_bytes()
        os.utime(cache, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            out = self.cli.update_gh_meta_cache(
                self.root, issues={"6": {"number": 6, "title": "Another"}}, sync_warning="boom"
            )
        self.assertIn("5", out["issues"])
        self.assertNotIn("6", out["issues"])
        self.assertEqual(cache.read_bytes(), before)
        self.assertEqual(cache.stat().st_mtime_ns, 1_700_000_000_000_000_000)

    def test_without_the_setting_the_cache_is_written_as_before(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("COORD_VIEW_ONLY", None)
            self.cli.update_gh_meta_cache(
                self.root, issues={"5": {"number": 5, "title": "Add a thing"}}
            )
        self.assertIn(".agents/coordinator/runtime/gh_meta_cache.json", _files(self.root))

    def test_nothing_is_fetched_when_view_only(self) -> None:
        (self.root / ".git").mkdir()
        with mock.patch.object(subprocess, "run") as run:
            with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
                self.cli._git_fetch_origin(self.root)
            run.assert_not_called()
            with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": ""}):
                self.cli._git_fetch_origin(self.root)
            run.assert_called_once()


class ViewOnlyWorktreesTests(unittest.TestCase):
    """`worktrees` is what the board runs to list a project's worktrees.

    For a project the board is only looking at it must not install the push guard in a
    linked worktree or change the project's git settings.
    """

    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "project"
        self.side = base / "project-feat"
        self.root.mkdir()
        env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}

        def git(*args: str) -> None:
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(self.root),
                    "-c",
                    "user.name=T",
                    "-c",
                    "user.email=t@example.test",
                    *args,
                ],
                check=True,
                capture_output=True,
                env=env,
            )

        git("init", "-q", "-b", "main")
        git("commit", "-q", "--allow-empty", "-m", "first")
        git("worktree", "add", "-q", "-b", "feat/1-thing", str(self.side))

    def _list(self) -> None:
        import io
        from contextlib import redirect_stderr, redirect_stdout

        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = self.cli.main(
                ["--repo-dir", str(self.root), "worktrees", "--skip-sizes", "--json"]
            )
        self.assertEqual(code, 0)

    def _hook_dirs(self) -> list[str]:
        return sorted(
            p.relative_to(self.root).as_posix() for p in (self.root / ".git").rglob("coord-hooks")
        )

    def test_view_only_installs_no_hooks_and_changes_no_git_settings(self) -> None:
        config = (self.root / ".git" / "config").read_bytes()
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            self._list()
        self.assertEqual(self._hook_dirs(), [])
        self.assertEqual((self.root / ".git" / "config").read_bytes(), config)
        self.assertFalse((self.root / ".git" / "FETCH_HEAD").exists())
        self.assertFalse((self.root / ".agents").exists())

    def test_without_the_setting_listing_still_installs_no_hooks(self) -> None:
        config = (self.root / ".git" / "config").read_bytes()
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": ""}):
            self._list()
        self.assertEqual(self._hook_dirs(), [])
        self.assertEqual((self.root / ".git" / "config").read_bytes(), config)


if __name__ == "__main__":
    unittest.main()
