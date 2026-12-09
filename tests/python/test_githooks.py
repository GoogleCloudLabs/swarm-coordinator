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

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import _support  # noqa: F401  (keeps git off the network for every test)

REPO_ROOT = Path(__file__).resolve().parents[2]
HOOKS_DIR = REPO_ROOT / ".githooks"


# Variables Git sets while a hook runs. Left in place they would point a test's git at the
# repository the hook belongs to.
_HOOK_VARIABLES = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
)


def git_env(home: Path) -> dict[str, str]:
    """An environment in which git reads no settings, hooks or templates of the developer."""
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in _HOOK_VARIABLES and key != "OSS_HYGIENE_EXTRA_RULES"
    }
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / "xdg"),
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TEMPLATE_DIR="",
    )
    return env


class Sandbox:
    """A work repository with the hooks in it, and an empty bare remote next to it."""

    def __init__(self, root: Path, *, hooks_on: bool) -> None:
        home = root / "home"
        home.mkdir()
        self.env = git_env(home)
        self.remote = root / "remote.git"
        self.work = root / "work"
        self.run("init", "-q", "--bare", "-b", "main", str(self.remote), cwd=root)
        self.run("init", "-q", "-b", "main", str(self.work), cwd=root)
        self.git("config", "user.email", "dev@example.com")
        self.git("config", "user.name", "Dev User")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "push.gpgSign", "false")
        if hooks_on:
            self.git("config", "core.hooksPath", ".githooks")
        self.git("remote", "add", "origin", str(self.remote))

        shutil.copytree(HOOKS_DIR, self.work / ".githooks")
        (self.work / "scripts").mkdir()
        shutil.copy2(
            REPO_ROOT / "scripts" / "oss_hygiene.py", self.work / "scripts" / "oss_hygiene.py"
        )
        (self.work / "LICENSE").write_text(
            "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n",
            encoding="utf-8",
        )
        (self.work / "CONTRIBUTING.md").write_text(
            "# Contributing\n\n"
            "Sign the CLA at https://cla.developers.google.com/ before sending a PR.\n",
            encoding="utf-8",
        )
        (self.work / "README.md").write_text(
            "# Sample\n\n"
            "This is not an officially supported Google product.\n"
            "This project is not eligible for the Google Open Source Software "
            "Vulnerability Rewards Program.\n",
            encoding="utf-8",
        )
        self.commit_all("first commit")

    def run(self, *args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", *args], cwd=cwd, env=self.env, capture_output=True, text=True, check=False
        )

    def git(self, *args: str) -> str:
        proc = self.run(*args, cwd=self.work)
        if proc.returncode != 0:
            raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
        return proc.stdout.strip()

    def commit_all(self, message: str) -> None:
        # The pre-commit hook is not under test here, so commits skip it.
        self.git("add", "-A")
        self.git("commit", "-q", "--no-verify", "-m", message)

    def head(self) -> str:
        return self.git("rev-parse", "HEAD")

    def push(self, *, from_dir: Path | None = None) -> subprocess.CompletedProcess[str]:
        return self.run("push", "origin", "main", cwd=from_dir or self.work)

    def remote_main(self) -> str:
        """The commit the remote's main points at, or "" when it has none."""
        # Name the bare repository with --git-dir: some machines refuse to find one on
        # their own.
        proc = self.run(
            "--git-dir",
            str(self.remote),
            "rev-parse",
            "--verify",
            "-q",
            "refs/heads/main",
            cwd=self.remote.parent,
        )
        return proc.stdout.strip()

    def add_file_without_a_license_header(self) -> None:
        (self.work / "tool.py").write_text("print('no header here')\n", encoding="utf-8")
        self.commit_all("add a file with no header")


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
        box = Sandbox(self.root, hooks_on=True)
        result = box.push()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(box.remote_main(), box.head())

    def test_a_push_is_refused_when_the_hygiene_check_fails(self) -> None:
        box = Sandbox(self.root, hooks_on=True)
        self.assertEqual(box.push().returncode, 0)
        pushed = box.remote_main()
        self.assertEqual(pushed, box.head())

        box.add_file_without_a_license_header()
        result = box.push()

        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("tool.py", output)
        self.assertIn("missing-license-header", output)
        self.assertIn("push was refused", output)
        self.assertEqual(box.remote_main(), pushed)
        self.assertNotEqual(box.head(), pushed)

    def test_a_push_from_a_subfolder_is_refused_too(self) -> None:
        box = Sandbox(self.root, hooks_on=True)
        box.add_file_without_a_license_header()
        result = box.push(from_dir=box.work / "scripts")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("push was refused", result.stdout + result.stderr)
        self.assertEqual(box.remote_main(), "")

    def test_the_push_goes_through_once_the_finding_is_fixed(self) -> None:
        box = Sandbox(self.root, hooks_on=True)
        box.add_file_without_a_license_header()
        self.assertNotEqual(box.push().returncode, 0)
        self.assertEqual(box.remote_main(), "")

        box.git("rm", "-q", "tool.py")
        box.commit_all("take the file out")
        result = box.push()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(box.remote_main(), box.head())

    def test_a_clone_with_the_hooks_off_pushes_as_before(self) -> None:
        box = Sandbox(self.root, hooks_on=False)
        box.add_file_without_a_license_header()
        result = box.push()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(box.remote_main(), box.head())

    def test_local_extra_rules_file_blocks_matching_push(self) -> None:
        box = Sandbox(self.root, hooks_on=True)
        rules_path = Path(box.env["XDG_CONFIG_HOME"]) / "swarm-coordinator" / "hygiene-rules.json"
        rules_path.parent.mkdir(parents=True, exist_ok=True)
        rules_path.write_text(
            json.dumps(
                {
                    "rules": [
                        {
                            "name": "local-secret-word",
                            "pattern": r"\bFORBIDDEN_LOCAL_TERM\b",
                            "ignore_case": True,
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        (box.work / "notes.md").write_text("contains FORBIDDEN_LOCAL_TERM\n", encoding="utf-8")
        box.commit_all("add forbidden local term")

        result = box.push()
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("local-secret-word", output)
        self.assertIn("push was refused", output)
        self.assertEqual(box.remote_main(), "")

    def test_the_developers_git_settings_are_not_read(self) -> None:
        box = Sandbox(self.root, hooks_on=False)
        # Every setting git sees comes from the test repository's own config file.
        settings = box.git("config", "--list", "--show-origin").splitlines()
        self.assertTrue(settings)
        for line in settings:
            self.assertTrue(line.startswith("file:.git/config\t"), line)
        self.assertEqual(sorted(p.name for p in (box.work / ".git" / "hooks").glob("*")), [])


if __name__ == "__main__":
    unittest.main()
