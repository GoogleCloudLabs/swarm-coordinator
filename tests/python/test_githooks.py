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

"""Tests for the Git hooks under .githooks/.

Each test builds a small repository in a temporary folder, copies in the hooks and the
hygiene script from this checkout, and pushes to a bare repository next to it with a real
`git push`. Nothing leaves the machine.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from _support import git

REPO_ROOT = Path(__file__).resolve().parents[2]
HOOKS_DIR = REPO_ROOT / ".githooks"


def make_clone(root: Path, *, hooks_on: bool) -> tuple[Path, Path]:
    """A clean work repository with the hooks in it, and an empty remote for it."""
    remote = root / "remote.git"
    work = root / "work"
    subprocess.run(
        ["git", "init", "-q", "--bare", "-b", "main", str(remote)], check=True, capture_output=True
    )
    subprocess.run(["git", "init", "-q", "-b", "main", str(work)], check=True, capture_output=True)
    git(work, "config", "user.email", "dev@example.com")
    git(work, "config", "user.name", "Dev User")
    git(work, "config", "commit.gpgsign", "false")
    if hooks_on:
        git(work, "config", "core.hooksPath", ".githooks")
    git(work, "remote", "add", "origin", str(remote))

    shutil.copytree(HOOKS_DIR, work / ".githooks")
    (work / "scripts").mkdir()
    shutil.copy2(REPO_ROOT / "scripts" / "oss_hygiene.py", work / "scripts" / "oss_hygiene.py")
    (work / "LICENSE").write_text(
        "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n",
        encoding="utf-8",
    )
    (work / "CONTRIBUTING.md").write_text(
        "# Contributing\n\n"
        "Sign the CLA at https://cla.developers.google.com/ before sending a PR.\n",
        encoding="utf-8",
    )
    (work / "README.md").write_text(
        "# Sample\n\n"
        "This is not an officially supported Google product.\n"
        "This project is not eligible for the Google Open Source Software "
        "Vulnerability Rewards Program.\n",
        encoding="utf-8",
    )
    # The pre-commit hook is not under test here, so commits skip it.
    git(work, "add", "-A")
    git(work, "commit", "-q", "--no-verify", "-m", "first commit")
    return work, remote


def push(work: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(work), "push", "origin", "main"],
        capture_output=True,
        text=True,
        check=False,
    )


def remote_main(remote: Path) -> str:
    """The commit the remote's main points at, or "" when it has none."""
    # Name the bare repository with --git-dir: some machines refuse to find one on their own.
    proc = subprocess.run(
        ["git", "--git-dir", str(remote), "rev-parse", "--verify", "-q", "refs/heads/main"],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip()


def add_file_without_a_license_header(work: Path) -> None:
    (work / "tool.py").write_text("print('no header here')\n", encoding="utf-8")
    git(work, "add", "-A")
    git(work, "commit", "-q", "--no-verify", "-m", "add a file with no header")


class PrePushHookTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="coord-hooks-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    def test_the_hooks_are_executable_files(self) -> None:
        for name in ("pre-commit", "pre-push"):
            hook = HOOKS_DIR / name
            self.assertTrue(hook.is_file(), f"{name} is missing")
            self.assertTrue(os.access(hook, os.X_OK), f"{name} is not executable")

    def test_a_clean_tree_is_pushed(self) -> None:
        work, remote = make_clone(self.root, hooks_on=True)
        result = push(work)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(remote_main(remote), git(work, "rev-parse", "HEAD"))

    def test_a_push_is_refused_when_the_hygiene_check_fails(self) -> None:
        work, remote = make_clone(self.root, hooks_on=True)
        self.assertEqual(push(work).returncode, 0)
        pushed = remote_main(remote)
        self.assertEqual(pushed, git(work, "rev-parse", "HEAD"))

        add_file_without_a_license_header(work)
        result = push(work)

        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("tool.py", output)
        self.assertIn("push was refused", output)
        self.assertEqual(remote_main(remote), pushed)
        self.assertNotEqual(git(work, "rev-parse", "HEAD"), pushed)

    def test_the_push_goes_through_once_the_finding_is_fixed(self) -> None:
        work, remote = make_clone(self.root, hooks_on=True)
        add_file_without_a_license_header(work)
        self.assertNotEqual(push(work).returncode, 0)
        self.assertEqual(remote_main(remote), "")

        git(work, "rm", "-q", "tool.py")
        git(work, "commit", "-q", "--no-verify", "-m", "take the file out")
        result = push(work)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(remote_main(remote), git(work, "rev-parse", "HEAD"))

    def test_a_clone_with_the_hooks_off_pushes_as_before(self) -> None:
        work, remote = make_clone(self.root, hooks_on=False)
        add_file_without_a_license_header(work)
        result = push(work)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(remote_main(remote), git(work, "rev-parse", "HEAD"))


if __name__ == "__main__":
    unittest.main()
