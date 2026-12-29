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

"""Behavioral tests for issue #301: review-pitfalls.md.lock placement and ignores."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import COORD_CLI_PATH, git, load_cli, make_repo, run_cli

LEGACY_IGNORE = "coordinator.local.json\nruntime/\nnit-backlog.md\n"


def _clean_cli_env() -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"COORDINATOR_PITFALLS_PATH", "COORDINATOR_CONFIG_PATH"}
    }
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


class PitfallsLockTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        from coord_lib import path_policy

        cls.path_policy = path_policy

    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, _clean_cli_env(), clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _new_init_repo(self, name: str = "repo", *, coord_ignore: str | None = None) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / name)
        # Ensure root .gitignore does not hide .agents/
        self.assertFalse((repo / ".gitignore").exists())
        code, _, err = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
        self.assertEqual(code, 0, err)
        if coord_ignore is not None:
            (repo / ".agents" / "coordinator" / ".gitignore").write_text(
                coord_ignore, encoding="utf-8"
            )
        git(
            repo,
            "add",
            ".agents/coordinator/.gitignore",
            ".agents/coordinator/coordinator.json",
            ".agents/coordinator/review-pitfalls.md",
        )
        git(repo, "commit", "-q", "-m", "chore: init coordinator")
        git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        return repo

    def _handoff_write(self, repo: Path) -> tuple[int, dict[str, Any], str]:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(repo), "wave-handoff", "--write", "--json"]
        )
        self.assertTrue(out.strip().startswith("{"), f"Expected JSON output: {out!r} {err!r}")
        return code, json.loads(out), err

    def _pitfalls_add(
        self, repo: Path, rule: str, *, origin: str = "CODE_BUG", pitfalls_file: Path | None = None
    ) -> tuple[int, dict[str, Any], str]:
        argv = ["--repo-dir", str(repo), "pitfalls", "--area", "cli", "--origin", origin]
        if pitfalls_file is not None:
            argv += ["--pitfalls-file", str(pitfalls_file)]
        code, out, err = run_cli(self.cli, [*argv, "--add", rule, "--json"])
        self.assertTrue(out.strip().startswith("{"), f"Expected JSON output: {out!r} {err!r}")
        return code, json.loads(out), err

    # AC1: IGNORED_COORD_DIFF_FILES in path_policy.py and required_ignores in config.py
    def test_ac1_ignored_diff_files_and_init_required_ignores(self) -> None:
        lock_rel = ".agents/coordinator/review-pitfalls.md.lock"
        self.assertIn(lock_rel, self.path_policy.IGNORED_COORD_DIFF_FILES)
        self.assertTrue(self.path_policy.is_ignored_coord_diff_path(lock_rel))
        self.assertTrue(self.path_policy.is_ignored_coord_diff_path(f"./{lock_rel}"))
        self.assertFalse(
            self.path_policy.is_ignored_coord_diff_path(".agents/coordinator/review-pitfalls.md")
        )
        repo = self._new_init_repo()
        ignore_lines = (
            (repo / ".agents" / "coordinator" / ".gitignore").read_text("utf-8").splitlines()
        )
        for entry in (
            "coordinator.local.json",
            "runtime/",
            "nit-backlog.md",
            "review-pitfalls.md.lock",
        ):
            self.assertIn(entry, ignore_lines)

    # AC2: runtime lock for repo pitfalls, sibling lock for --pitfalls-file, no unlink/ignore edit
    def test_ac2_runtime_lock_for_repo_pitfalls_and_sibling_lock_for_external(self) -> None:
        repo = self._new_init_repo(coord_ignore=LEGACY_IGNORE)
        coord_dir = repo / ".agents" / "coordinator"
        coord_gitignore = coord_dir / ".gitignore"
        runtime_lock = coord_dir / "runtime" / "review-pitfalls.md.lock"
        sibling_lock = coord_dir / "review-pitfalls.md.lock"

        code, payload, err = self._pitfalls_add(
            repo, "Acquire repository pitfalls lock inside runtime folder before atomic swap."
        )
        self.assertEqual(code, 0, f"{payload}\n{err}")
        self.assertTrue(payload["added"])
        self.assertTrue(runtime_lock.is_file(), "runtime lock must exist and never be unlinked")
        self.assertFalse(sibling_lock.exists(), "must not create lock beside repo review-pitfalls")
        self.assertEqual(coord_gitignore.read_text("utf-8"), LEGACY_IGNORE)

        # Hold an open fd across a second write (explicit --pitfalls-file -> repo's own file)
        # so unlinking and recreating the lockfile cannot falsely pass via inode reuse.
        with runtime_lock.open("rb") as lock_fh:
            held_ino = os.fstat(lock_fh.fileno()).st_ino
            code_own, payload_own, err_own = self._pitfalls_add(
                repo,
                "Resolve explicit repo pitfalls path to the shared runtime lock file.",
                pitfalls_file=coord_dir / "review-pitfalls.md",
            )
            self.assertEqual(code_own, 0, f"{payload_own}\n{err_own}")
            self.assertEqual(runtime_lock.stat().st_ino, held_ino, "lock must never be unlinked")
        self.assertFalse(sibling_lock.exists())

        # External --pitfalls-file literally named review-pitfalls.md must lock beside that file,
        # NOT in the caller repo's runtime/ (defeats a basename-only check).
        ext_caller = self._new_init_repo("ext-caller", coord_ignore=LEGACY_IGNORE)
        ext_caller_coord = ext_caller / ".agents" / "coordinator"
        ext_file = ext_caller.parent / "shared-pitfalls" / "review-pitfalls.md"
        ext_lock = ext_file.parent / "review-pitfalls.md.lock"
        code_ext, payload_ext, err_ext = self._pitfalls_add(
            ext_caller,
            "Keep external pitfalls lock beside the target markdown file across repos.",
            origin="PLAN",
            pitfalls_file=ext_file,
        )
        self.assertEqual(code_ext, 0, f"{payload_ext}\n{err_ext}")
        self.assertTrue(payload_ext["added"])
        self.assertTrue(ext_file.is_file())
        self.assertTrue(ext_lock.is_file(), "external pitfalls lock must live beside target file")
        with ext_lock.open("rb") as ext_fh:
            held_ext_ino = os.fstat(ext_fh.fileno()).st_ino
            code_ext2, _, err_ext2 = self._pitfalls_add(
                ext_caller,
                "Reuse existing external pitfalls lock inode across sequential updates.",
                origin="PLAN",
                pitfalls_file=ext_file,
            )
            self.assertEqual(code_ext2, 0, err_ext2)
            self.assertEqual(ext_lock.stat().st_ino, held_ext_ino, "external lock must not unlink")
        self.assertFalse((ext_caller_coord / "runtime" / "review-pitfalls.md.lock").exists())
        self.assertFalse((ext_caller_coord / "review-pitfalls.md.lock").exists())
        self.assertEqual((ext_caller_coord / ".gitignore").read_text("utf-8"), LEGACY_IGNORE)

    # AC3: init -> pitfalls --add -> commit review-pitfalls.md -> clean status + handoff succeeds
    def test_ac3_init_pitfalls_add_commit_leaves_clean_status_and_handoff_succeeds(self) -> None:
        repo = self._new_init_repo()
        code_before, payload_before, err_before = self._handoff_write(repo)
        self.assertEqual(code_before, 0, err_before)
        self.assertTrue(payload_before["written"])
        self.assertFalse(payload_before["held"])
        self.assertEqual(payload_before["holds"], [])

        code_add, payload_add, err_add = self._pitfalls_add(
            repo, "Place lockfiles under gitignored runtime folders so handoffs stay clean."
        )
        self.assertEqual(code_add, 0, f"{payload_add}\n{err_add}")
        self.assertTrue(payload_add["added"])
        git(repo, "add", ".agents/coordinator/review-pitfalls.md")
        git(repo, "commit", "-q", "-m", "docs: add pitfall rule")

        status = git(repo, "status", "--porcelain", "--untracked-files=all")
        self.assertEqual(status, "", f"Expected clean git status, got: {status!r}")
        self.assertTrue(
            (repo / ".agents" / "coordinator" / "runtime" / "review-pitfalls.md.lock").is_file()
        )
        self.assertFalse((repo / ".agents" / "coordinator" / "review-pitfalls.md.lock").exists())

        code_after, payload_after, err_after = self._handoff_write(repo)
        self.assertEqual(code_after, 0, err_after)
        self.assertTrue(payload_after["written"])
        self.assertFalse(payload_after["held"])
        self.assertEqual(payload_after["holds"], [])

    # AC4: older .gitignore + leftover .lock has no hold; dirty review-pitfalls.md still holds
    def test_ac4_legacy_lock_does_not_hold_handoff_but_dirty_pitfalls_still_holds(self) -> None:
        repo = self._new_init_repo(coord_ignore=LEGACY_IGNORE)
        coord_dir = repo / ".agents" / "coordinator"

        # Leftover untracked lock file on disk (visible to git status because .gitignore is older)
        (coord_dir / "review-pitfalls.md.lock").write_text("", encoding="utf-8")
        raw_status = git(repo, "status", "--porcelain", "--untracked-files=all")
        self.assertIn("?? .agents/coordinator/review-pitfalls.md.lock", raw_status)

        code_ok, payload_ok, err_ok = self._handoff_write(repo)
        self.assertEqual(code_ok, 0, f"{payload_ok}\n{err_ok}")
        self.assertTrue(payload_ok["written"])
        self.assertFalse(payload_ok["held"])
        self.assertEqual(payload_ok["holds"], [])

        # Uncommitted edit to review-pitfalls.md must still trigger an unsaved_work hold
        pitfalls_md = coord_dir / "review-pitfalls.md"
        pitfalls_md.write_text(
            pitfalls_md.read_text("utf-8") + "\n<!-- uncommitted local edit -->\n",
            encoding="utf-8",
        )
        code_held, payload_held, _ = self._handoff_write(repo)
        self.assertNotEqual(code_held, 0)
        self.assertTrue(payload_held["held"])
        unsaved = [h for h in payload_held["holds"] if h["condition"] == "unsaved_work"]
        self.assertEqual(len(unsaved), 1, payload_held["holds"])
        self.assertIn("review-pitfalls.md", unsaved[0]["detail"])
        self.assertNotIn("review-pitfalls.md.lock", unsaved[0]["detail"])

    # AC5: init upgrades existing .agents/coordinator/.gitignore once and is idempotent
    def test_ac5_init_appends_lock_ignore_once_and_preserves_existing_lines(self) -> None:
        initial_text = "coordinator.local.json\nruntime/\nnit-backlog.md\ncustom-scratch.log"
        repo = self._new_init_repo(coord_ignore=initial_text)
        coord_gitignore = repo / ".agents" / "coordinator" / ".gitignore"

        code1, out1, err1 = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
        self.assertEqual(code1, 0, err1)
        self.assertIn(".agents/coordinator/.gitignore", json.loads(out1)["created"])
        after_first = coord_gitignore.read_text("utf-8")
        self.assertEqual(after_first, initial_text + "\nreview-pitfalls.md.lock\n")

        code2, out2, err2 = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
        self.assertEqual(code2, 0, err2)
        self.assertNotIn(".agents/coordinator/.gitignore", json.loads(out2)["created"])
        after_second = coord_gitignore.read_text("utf-8")
        self.assertEqual(after_second, after_first)
        self.assertEqual(after_second.splitlines().count("review-pitfalls.md.lock"), 1)

    # AC6: concurrent pitfalls --add preserves all bullets; external --pitfalls-file lock works
    def test_ac6_concurrent_pitfalls_add_preserves_all_bullets_and_external_lock(self) -> None:
        repo_a = self._new_init_repo("repo-a")
        repo_b = self._new_init_repo("repo-b")
        env = _clean_cli_env()

        def _run_concurrent(
            cases: list[tuple[Path, str]], ext: Path | None = None
        ) -> list[tuple[int, str, str]]:
            procs: list[subprocess.Popen[str]] = []
            for target_repo, rule in cases:
                cmd = [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(target_repo),
                    "pitfalls",
                    "--area",
                    "cli",
                    "--origin",
                    "CODE_BUG",
                ]
                if ext is not None:
                    cmd += ["--pitfalls-file", str(ext)]
                procs.append(
                    subprocess.Popen(
                        [*cmd, "--add", rule, "--json"],
                        cwd=str(target_repo),
                        env=env,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                )
            results: list[tuple[int, str, str]] = []
            for proc in procs:
                out, err = proc.communicate(timeout=30)
                results.append((proc.returncode, out, err))
            return results

        rules = [
            f"Verify serialized flock writer preserves concurrent bullet marker gamma{idx}."
            for idx in range(1, 7)
        ]
        for rc, out, err in _run_concurrent([(repo_a, r) for r in rules]):
            self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
            self.assertTrue(json.loads(out)["added"])

        pitfalls_text = (repo_a / ".agents" / "coordinator" / "review-pitfalls.md").read_text(
            "utf-8"
        )
        for rule in rules:
            self.assertIn(rule, pitfalls_text)
        self.assertTrue(
            (repo_a / ".agents" / "coordinator" / "runtime" / "review-pitfalls.md.lock").is_file()
        )
        self.assertFalse((repo_a / ".agents" / "coordinator" / "review-pitfalls.md.lock").exists())

        ext_file = repo_a.parent / "external-shared" / "review-pitfalls.md"
        ext_cases = [
            (repo_a, "Share external pitfalls lock across callers targeting path delta1."),
            (repo_b, "Share external pitfalls lock across callers targeting path delta2."),
            (repo_a, "Share external pitfalls lock across callers targeting path delta3."),
            (repo_b, "Share external pitfalls lock across callers targeting path delta4."),
        ]
        for rc, out, err in _run_concurrent(ext_cases, ext=ext_file):
            self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
            self.assertTrue(json.loads(out)["added"])

        ext_text = ext_file.read_text("utf-8")
        for _, rule in ext_cases:
            self.assertIn(rule, ext_text)
        self.assertTrue((ext_file.parent / "review-pitfalls.md.lock").is_file())
        self.assertFalse((repo_a / ".agents" / "coordinator" / "review-pitfalls.md.lock").exists())
        self.assertFalse((repo_b / ".agents" / "coordinator" / "review-pitfalls.md.lock").exists())
        self.assertFalse(
            (repo_b / ".agents" / "coordinator" / "runtime" / "review-pitfalls.md.lock").exists()
        )


if __name__ == "__main__":
    unittest.main()
