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

"""The checkout guard: the test run must leave every file in the checkout as it was.

`scripts/checkout_guard.py snapshot` lists the files before the suites run and
`compare` lists them again afterwards. Files that git ignores are listed too, because a
test that writes `.agents/coordinator/` into the checkout is invisible to `git status`.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from _support import REPO_ROOT

GUARD = REPO_ROOT / "scripts" / "checkout_guard.py"


class CheckoutGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "checkout"
        self.snapshot = base / "before.json"
        (self.root / "src").mkdir(parents=True)
        (self.root / "src" / "app.py").write_text("print('hi')\n", encoding="utf-8")
        (self.root / "README.md").write_text("# widget\n", encoding="utf-8")
        (self.root / ".gitignore").write_text(".agents/\n", encoding="utf-8")

    def _run(self, command: str) -> subprocess.CompletedProcess[str]:
        option = "--out" if command == "snapshot" else "--against"
        return subprocess.run(
            [sys.executable, str(GUARD), command, "--root", str(self.root), option, self.snapshot],
            capture_output=True,
            text=True,
            check=False,
        )

    def _snapshot(self) -> None:
        res = self._run("snapshot")
        self.assertEqual(res.returncode, 0, res.stderr)

    def _write(self, rel: str, text: str = "x\n") -> Path:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def test_an_untouched_checkout_passes(self) -> None:
        self._snapshot()
        res = self._run("compare")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("OK", res.stdout)

    def test_a_new_file_fails_even_in_a_folder_git_ignores(self) -> None:
        self._snapshot()
        self._write(".agents/coordinator/coordinator.json", "{}\n")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1)
        self.assertIn("added: .agents/coordinator/coordinator.json", res.stdout)

    def test_a_rewritten_file_fails_even_with_the_same_content(self) -> None:
        path = self._write("notes.txt", "same\n")
        os.utime(path, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))
        self._snapshot()
        path.write_text("same\n", encoding="utf-8")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1)
        self.assertIn("changed: notes.txt", res.stdout)

    def test_a_removed_file_fails(self) -> None:
        self._snapshot()
        (self.root / "README.md").unlink()
        res = self._run("compare")
        self.assertEqual(res.returncode, 1)
        self.assertIn("removed: README.md", res.stdout)

    def test_caches_and_git_internals_are_left_out(self) -> None:
        self._snapshot()
        for rel in (
            "src/__pycache__/app.cpython-312.pyc",
            ".ruff_cache/0.1/data",
            ".pytest_cache/v/cache/lastfailed",
            ".git/index",
            ".local/worktrees/side/file.txt",
            "node_modules/pkg/index.js",
        ):
            self._write(rel)
        res = self._run("compare")
        self.assertEqual(res.returncode, 0, res.stdout)

    def test_live_runtime_state_that_was_already_there_is_left_out(self) -> None:
        # A board pointed at this checkout keeps writing its runtime folder.
        self._write(".agents/coordinator/runtime/gh_meta_cache.json", "{}\n")
        self._snapshot()
        self._write(".agents/coordinator/runtime/gh_meta_cache.json", '{"n": 1}\n')
        self._write(".agents/coordinator/runtime/board.jsonl")
        self.assertEqual(self._run("compare").returncode, 0)
        # Anything else in that config folder still counts.
        self._write(".agents/coordinator/coordinator.json", "{}\n")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1)
        self.assertIn("added: .agents/coordinator/coordinator.json", res.stdout)

    def test_a_runtime_folder_created_by_the_run_fails(self) -> None:
        self._snapshot()
        self._write(".agents/coordinator/runtime/.gitignore", "*\n")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1)
        self.assertIn("added: .agents/coordinator/runtime/.gitignore", res.stdout)

    def test_a_missing_snapshot_is_an_error_not_a_pass(self) -> None:
        res = self._run("compare")
        self.assertEqual(res.returncode, 2)

    def test_a_snapshot_that_cannot_be_written_or_read_is_exit_code_2(self) -> None:
        # Exit code 1 means "files changed". A broken run must never look like that,
        # nor like a pass.
        self.snapshot = self.snapshot.parent / "no-such-folder" / "before.json"
        res = self._run("snapshot")
        self.assertEqual(res.returncode, 2, res.stderr)
        self.assertNotIn("Traceback", res.stderr)
        self.snapshot = self.snapshot.parent.parent / "broken.json"
        for text in ('{"files": [], "live_runtime_present": false}', '{"files": {"a": 1}}', "[]"):
            with self.subTest(text=text):
                self.snapshot.write_text(text, encoding="utf-8")
                res = self._run("compare")
                self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
                self.assertNotIn("Traceback", res.stderr)

    def test_a_file_name_that_is_not_valid_text_is_still_reported(self) -> None:
        self._snapshot()
        odd = os.fsencode(self.root) + b"/odd-\xff-name.txt"
        try:
            with open(odd, "wb") as fh:
                fh.write(b"x")
        except OSError:
            self.skipTest("this file system refuses such a name")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertNotIn("Traceback", res.stderr)
        self.assertIn("added: odd-", res.stdout)


class LinkedWorktreeTests(unittest.TestCase):
    """A check run from a linked worktree also watches the main checkout it belongs to.

    A test that asks the board for "the project of this folder" from a linked worktree is
    answered with the main checkout, so a stray write lands there, outside the folder the
    check runs in.
    """

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.main = base / "main"
        self.root = self.main / ".local" / "worktrees" / "side"
        self.snapshot = base / "before.json"
        (self.main / ".git" / "worktrees" / "side").mkdir(parents=True)
        self.root.mkdir(parents=True)
        (self.root / "README.md").write_text("# widget\n", encoding="utf-8")
        (self.root / ".git").write_text(
            f"gitdir: {self.main / '.git' / 'worktrees' / 'side'}\n", encoding="utf-8"
        )
        self.state = self.main / ".agents" / "coordinator" / "runtime" / "operator_state.json"
        self.state.parent.mkdir(parents=True)
        self.state.write_text("{}\n", encoding="utf-8")
        os.utime(self.state, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))

    def _run(self, command: str) -> subprocess.CompletedProcess[str]:
        option = "--out" if command == "snapshot" else "--against"
        return subprocess.run(
            [sys.executable, str(GUARD), command, "--root", str(self.root), option, self.snapshot],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_an_untouched_main_checkout_passes_and_is_named(self) -> None:
        res = self._run("snapshot")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(str(self.main), res.stdout)
        # Other work in the main checkout is not the test run's business.
        (self.main / "notes.txt").write_text("x\n", encoding="utf-8")
        res = self._run("compare")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_a_write_to_the_main_checkouts_saved_state_fails(self) -> None:
        self.assertEqual(self._run("snapshot").returncode, 0)
        self.state.write_text('{"scorecardActions": {}}\n', encoding="utf-8")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1, res.stdout)
        self.assertIn("main checkout", res.stdout)
        self.assertIn("changed: .agents/coordinator/runtime/operator_state.json", res.stdout)

    def test_a_coordinator_folder_created_in_the_main_checkout_fails(self) -> None:
        import shutil

        shutil.rmtree(self.main / ".agents")
        self.assertEqual(self._run("snapshot").returncode, 0)
        self.state.parent.mkdir(parents=True)
        self.state.write_text("{}\n", encoding="utf-8")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1, res.stdout)
        self.assertIn("added: .agents/coordinator/runtime/operator_state.json", res.stdout)

    def test_a_plain_checkout_has_no_main_checkout(self) -> None:
        (self.root / ".git").unlink()
        (self.root / ".git").mkdir()
        res = self._run("snapshot")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn(str(self.main) + "\n", res.stdout)
        self.state.write_text("changed\n", encoding="utf-8")
        self.assertEqual(self._run("compare").returncode, 0)

    def test_a_snapshot_from_before_this_check_still_reads(self) -> None:
        self.snapshot.write_text('{"files": {}, "live_runtime_present": false}', encoding="utf-8")
        res = self._run("compare")
        self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
        self.assertIn("added: README.md", res.stdout)


class CheckoutGuardWiringTests(unittest.TestCase):
    def test_check_sh_snapshots_before_the_suites_and_compares_after(self) -> None:
        script = (REPO_ROOT / "scripts" / "check.sh").read_text(encoding="utf-8")
        before = script.index("checkout_guard.py snapshot")
        first_suite = script.index("unittest discover")
        last_suite = script.rindex("node --test")
        after = script.index("checkout_guard.py compare")
        self.assertLess(before, first_suite)
        self.assertLess(last_suite, after)
        # The snapshot itself must not be written into the checkout.
        self.assertIn("mktemp", script)

    def test_ci_runs_the_same_guard(self) -> None:
        workflow = (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        for job_name in ("verify", "verify-macos"):
            match = re.search(rf"(?m)^  {job_name}:\n(?P<body>(?:    .*\n|\s*\n)*)", workflow)
            self.assertIsNotNone(match, f"expected {job_name} job in ci.yml")
            body = match.group("body")
            before = body.index("checkout_guard.py snapshot")
            first_suite = body.index("unittest discover")
            last_suite = body.rindex("node --test")
            after = body.index("checkout_guard.py compare")
            self.assertLess(before, first_suite)
            self.assertLess(last_suite, after)


if __name__ == "__main__":
    unittest.main()
