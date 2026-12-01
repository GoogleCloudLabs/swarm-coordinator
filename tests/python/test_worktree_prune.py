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

"""Worktree pruning must never delete a worktree that may still hold or await work."""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import commit_file, git, load_cli, run_cli, write_config


class WorktreePruneSafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.bare = self.tmp / "origin.git"
        self.work = self.tmp / "widget-api"
        subprocess.run(
            ["git", "init", "-q", "--bare", "-b", "main", str(self.bare)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "init", "-q", "-b", "main", str(self.work)], check=True, capture_output=True
        )
        git(self.work, "config", "user.email", "dev@example.com")
        git(self.work, "config", "user.name", "Dev User")
        git(self.work, "config", "commit.gpgsign", "false")
        git(self.work, "remote", "add", "origin", str(self.bare))
        commit_file(self.work, "app.py", "X = 1\n", "initial")
        git(self.work, "push", "-q", "-u", "origin", "main")

    # -- helpers -------------------------------------------------------------------------

    def _create(self, issue: int, slug: str) -> Path:
        code, out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.work), "worktrees", "--create", str(issue), slug, "--json"],
        )
        self.assertEqual(code, 0, err)
        return Path(json.loads(out)["path"])

    def _squash_merge_into_main(self, wt: Path) -> None:
        """Land the worktree's change on main as a new commit, the way a squash merge does."""
        tip = git(wt, "rev-parse", "HEAD")
        git(self.work, "cherry-pick", "-n", tip)
        git(self.work, "commit", "-q", "-m", "squash: landed change")
        git(self.work, "push", "-q", "origin", "main")

    def _age(self, wt: Path, minutes: float) -> None:
        """Make a worktree look as if it was created `minutes` ago."""
        stamp = time.time() - minutes * 60
        gitfile = wt / ".git"
        admin = Path(gitfile.read_text(encoding="utf-8").split("gitdir:", 1)[1].strip())
        for target in (gitfile, admin / "commondir", admin / "gitdir"):
            if target.exists():
                os.utime(target, (stamp, stamp))

    def _prune(self, *extra: str) -> tuple[int, dict[str, dict[str, Any]], str]:
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.work),
                "worktrees",
                "--skip-sizes",
                "--offline",
                "--prune-merged",
                "--json",
                *extra,
            ],
        )
        rows = json.loads(out) if out.strip() else []
        return code, {str(r["branch"]): r for r in rows}, err

    def _code_host_down(self) -> Any:
        """The repo has a code-host remote, and listing its pull requests fails."""
        remote = self.cli.RemoteRepoInfo(host="github.com", owner="acme-org", name="widget-api")
        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(self.cli, "_try_git_origin", return_value=remote))
        stack.enter_context(
            mock.patch.object(
                self.cli,
                "_fetch_pr_commit_sets",
                side_effect=RuntimeError("code host unreachable"),
            )
        )
        return stack

    def _merged_worktree(self, issue: int = 42) -> Path:
        wt = self._create(issue, "auth-guard")
        commit_file(wt, "guard.py", "G = 1\n", "feat: guard")
        self._squash_merge_into_main(wt)
        return wt

    # -- tests ---------------------------------------------------------------------------

    def test_worktree_with_no_commits_is_never_pruned(self) -> None:
        wt = self._create(42, "auth-guard")
        self._age(wt, 600)
        code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(code, 0)
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "KEEP_NO_COMMITS")
        self.assertTrue(wt.is_dir())
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))

    def test_worktree_with_no_commits_is_kept_after_main_moves_on(self) -> None:
        wt = self._create(42, "auth-guard")
        commit_file(self.work, "other.py", "O = 1\n", "feat: unrelated change on main")
        git(self.work, "push", "-q", "origin", "main")
        self._age(wt, 600)
        _code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "KEEP_NO_COMMITS")
        self.assertTrue(wt.is_dir())

    def test_merged_worktree_old_enough_is_pruned(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        code, rows, _err = self._prune()
        self.assertEqual(code, 0)
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "SAFE_TO_REMOVE")
        self.assertFalse(wt.exists())

    def test_merged_worktree_younger_than_the_minimum_age_is_kept(self) -> None:
        wt = self._merged_worktree()
        _code, rows, _err = self._prune()
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "KEEP_TOO_NEW")
        self.assertTrue(wt.is_dir())

    def test_minimum_age_comes_from_the_flag_or_the_config(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 10)
        _code, rows, _err = self._prune()
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "KEEP_TOO_NEW")
        self.assertTrue(wt.is_dir())

        write_config(self.work, worktree_prune_min_age_minutes=5)
        _code, rows, _err = self._prune()
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "SAFE_TO_REMOVE")
        self.assertFalse(wt.exists())

    def test_flag_overrides_the_configured_minimum_age(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 10)
        write_config(self.work, worktree_prune_min_age_minutes=5)
        _code, rows, _err = self._prune("--min-age-minutes", "60")
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "KEEP_TOO_NEW")
        self.assertTrue(wt.is_dir())

    def test_worktree_with_uncommitted_files_is_kept(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        (wt / "notes.txt").write_text("not committed yet\n", encoding="utf-8")
        _code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "HOLD_DIRTY")
        self.assertTrue(wt.is_dir())

    def test_pruning_is_aborted_when_open_pull_requests_cannot_be_listed(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        with self._code_host_down():
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.work),
                    "worktrees",
                    "--skip-sizes",
                    "--prune-merged",
                    "--min-age-minutes",
                    "0",
                    "--json",
                ],
            )
        self.assertNotEqual(code, 0)
        self.assertTrue(wt.is_dir())
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))
        self.assertIn("could not be listed", err)
        rows = {str(r["branch"]): r for r in json.loads(out)}
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "HOLD_PR_LIST_UNKNOWN")

    def test_listing_without_pruning_still_works_when_pull_requests_cannot_be_listed(self) -> None:
        self._merged_worktree()
        with self._code_host_down():
            code, out, _err = run_cli(
                self.cli,
                ["--repo-dir", str(self.work), "worktrees", "--skip-sizes", "--json"],
            )
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out))

    def test_broken_git_pointer_gets_hold_git_error_and_is_kept(self) -> None:
        wt = self._merged_worktree()
        (wt / "uncommitted.txt").write_text("keep me\n", encoding="utf-8")
        (wt / ".git").write_text(
            f"gitdir: {self.tmp / 'moved-away' / '.git' / 'worktrees' / 'broken'}\n",
            encoding="utf-8",
        )
        old_stamp = time.time() - 600 * 60
        os.utime(wt / ".git", (old_stamp, old_stamp))

        broken_status = subprocess.run(
            ["git", "-C", str(wt), "status", "--porcelain"],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(broken_status.returncode, 0)
        stderr_first_line = broken_status.stderr.strip().splitlines()[0]

        code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(code, 0)
        row = rows["feat/42-auth-guard"]
        self.assertEqual(row["verdict"], "HOLD_GIT_ERROR")
        self.assertEqual(row["classification"], "HOLD_GIT_ERROR")
        self.assertIn(stderr_first_line, row["reason"])
        self.assertTrue(wt.is_dir())
        self.assertEqual((wt / "uncommitted.txt").read_text(encoding="utf-8"), "keep me\n")
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))

        list_code, list_out, _list_err = run_cli(
            self.cli,
            ["--repo-dir", str(self.work), "worktrees", "--skip-sizes", "--offline"],
        )
        self.assertEqual(list_code, 0)
        self.assertIn("HOLD_GIT_ERROR", list_out)

    def test_git_status_oserror_fails_closed_as_hold_git_error(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        real_run = subprocess.run

        def fail_status_oserror(cmd: Any, *args: Any, **kwargs: Any) -> Any:
            if isinstance(cmd, (list, tuple)) and "status" in cmd and "--porcelain" in cmd:
                raise OSError("simulated permission denied")
            return real_run(cmd, *args, **kwargs)

        with mock.patch("subprocess.run", side_effect=fail_status_oserror):
            code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(code, 0)
        row = rows["feat/42-auth-guard"]
        self.assertEqual(row["verdict"], "HOLD_GIT_ERROR")
        self.assertIn("simulated permission denied", row["reason"])
        self.assertTrue(wt.is_dir())
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))

    def test_locked_worktree_without_reason_is_held_as_hold_locked(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        git(self.work, "worktree", "lock", str(wt))

        code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(code, 0)
        row = rows["feat/42-auth-guard"]
        self.assertEqual(row["verdict"], "HOLD_LOCKED")
        self.assertEqual(row["classification"], "HOLD_LOCKED")
        self.assertTrue(wt.is_dir())
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))

        gc_code, gc_out, gc_err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.work),
                "worktrees",
                "--skip-sizes",
                "--offline",
                "--gc-apply",
                "--min-age-minutes",
                "0",
            ],
        )
        self.assertEqual(gc_code, 0, gc_err)
        self.assertIn("HOLD_LOCKED", gc_out)
        self.assertTrue(wt.is_dir())

    def test_locked_worktree_with_reason_preserves_reason_and_missing_dir(self) -> None:
        wt1 = self._merged_worktree(42)
        self._age(wt1, 600)
        git(self.work, "worktree", "lock", "--reason", "pinned on external disk", str(wt1))

        wt2 = self._create(43, "unmounted")
        commit_file(wt2, "u.py", "U = 1\n", "feat: unmounted")
        self._squash_merge_into_main(wt2)
        self._age(wt2, 600)
        git(self.work, "worktree", "lock", "--reason", "unmounted volume", str(wt2))
        shutil.rmtree(wt2)

        code, rows, _err = self._prune("--min-age-minutes", "0")
        self.assertEqual(code, 0)
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "HOLD_LOCKED")
        self.assertIn("pinned on external disk", rows["feat/42-auth-guard"]["reason"])
        self.assertEqual(rows["feat/43-unmounted"]["verdict"], "HOLD_LOCKED")
        self.assertIn("unmounted volume", rows["feat/43-unmounted"]["reason"])
        self.assertTrue(wt1.is_dir())
        wt_list = git(self.work, "worktree", "list", "--porcelain")
        self.assertIn(str(wt1.resolve()), wt_list)
        self.assertIn(str(wt2.resolve()), wt_list)
        branches = git(self.work, "branch", "--list")
        self.assertIn("feat/42-auth-guard", branches)
        self.assertIn("feat/43-unmounted", branches)

    def test_prune_merged_removes_healthy_worktree_via_git_worktree_remove_not_rmtree(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        real_run = subprocess.run
        recorded_cmds: list[list[str]] = []

        def spy_run(cmd: Any, *args: Any, **kwargs: Any) -> Any:
            if isinstance(cmd, (list, tuple)):
                recorded_cmds.append([str(c) for c in cmd])
            return real_run(cmd, *args, **kwargs)

        with (
            mock.patch(
                "shutil.rmtree", side_effect=AssertionError("shutil.rmtree must not be used")
            ),
            mock.patch("subprocess.run", side_effect=spy_run),
        ):
            code, rows, err = self._prune("--min-age-minutes", "0")

        self.assertEqual(code, 0, err)
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "SAFE_TO_REMOVE")
        self.assertFalse(wt.exists())
        self.assertNotIn("feat/42-auth-guard", git(self.work, "branch", "--list"))
        self.assertNotIn(str(wt.resolve()), git(self.work, "worktree", "list", "--porcelain"))
        remove_cmds = [c for c in recorded_cmds if "worktree" in c and "remove" in c]
        self.assertTrue(remove_cmds, f"Expected git worktree remove call, got: {recorded_cmds}")
        self.assertNotIn("--force", remove_cmds[0])
        self.assertNotIn("-f", remove_cmds[0])
        self.assertEqual(Path(remove_cmds[0][-1]).resolve(), wt.resolve())

    def test_prune_merged_aborts_without_rmtree_fallback_when_worktree_remove_fails(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        real_run = subprocess.run

        def race_dirty_before_remove(cmd: Any, *args: Any, **kwargs: Any) -> Any:
            if isinstance(cmd, (list, tuple)) and "worktree" in cmd and "remove" in cmd:
                (wt / "raced_dirty.txt").write_text("unsaved\n", encoding="utf-8")
            return real_run(cmd, *args, **kwargs)

        with (
            mock.patch(
                "shutil.rmtree",
                side_effect=AssertionError("must not fall back to shutil.rmtree"),
            ),
            mock.patch("subprocess.run", side_effect=race_dirty_before_remove),
        ):
            code, _rows, err = self._prune("--min-age-minutes", "0")

        self.assertNotEqual(code, 0)
        self.assertTrue(err.strip())
        self.assertTrue(wt.is_dir())
        self.assertEqual((wt / "raced_dirty.txt").read_text(encoding="utf-8"), "unsaved\n")
        self.assertIn("feat/42-auth-guard", git(self.work, "branch", "--list"))

    def test_prune_merged_prunes_metadata_when_unlocked_worktree_missing_on_disk(self) -> None:
        wt = self._merged_worktree()
        self._age(wt, 600)
        shutil.rmtree(wt)

        with mock.patch(
            "shutil.rmtree", side_effect=AssertionError("shutil.rmtree must not be used")
        ):
            code, rows, err = self._prune("--min-age-minutes", "0")

        self.assertEqual(code, 0, err)
        self.assertEqual(rows["feat/42-auth-guard"]["verdict"], "SAFE_TO_REMOVE")
        self.assertNotIn(str(wt.resolve()), git(self.work, "worktree", "list", "--porcelain"))
        self.assertNotIn("feat/42-auth-guard", git(self.work, "branch", "--list"))


class OpenPullRequestListingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )

    @staticmethod
    def _open_pr(num: int) -> dict[str, Any]:
        return {"number": num, "head": {"ref": f"feat/{num}-x", "sha": f"{num:040x}"}}

    def test_every_page_of_open_pull_requests_is_read(self) -> None:
        open_prs = [self._open_pr(n) for n in range(1, 106)]
        calls: list[str] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            calls.append(endpoint)
            if "state=open" in endpoint:
                page = int(endpoint.split("&page=")[1]) if "&page=" in endpoint else 1
                return open_prs[(page - 1) * 100 : page * 100]
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            open_branches, open_oids, _merged, _merged_branches = self.cli._fetch_pr_commit_sets(
                self.remote, gh_cli="gh", repo_root=None
            )
        self.assertEqual(len(open_branches), 105)
        self.assertEqual(open_branches["feat/105-x"], 105)
        self.assertEqual(len(open_oids), 105)
        self.assertGreaterEqual(len([c for c in calls if "state=open" in c]), 2)

    def test_an_unreadable_open_list_is_an_error_not_an_empty_list(self) -> None:
        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            if "state=open" in endpoint:
                return {"message": "Server Error"}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            with self.assertRaises(RuntimeError):
                self.cli._fetch_pr_commit_sets(self.remote, gh_cli="gh", repo_root=None)


if __name__ == "__main__":
    unittest.main()
