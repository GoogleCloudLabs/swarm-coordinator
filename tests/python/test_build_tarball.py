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

"""`scripts/build_tarball.py` builds the release tarball and stamps the commit into it.

An unpacked tarball is not a git checkout, so the version line would show the number
alone and two builds of one version could not be told apart. The script writes the short
commit id into a `BUILD_COMMIT` file inside the tarball, and both version readers fall
back to that file when the folder is not a git checkout.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from typing import Any

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo

SCRIPT = REPO_ROOT / "scripts" / "build_tarball.py"


class BuildTarballTests(unittest.TestCase):
    cli: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.repo = make_repo(self.tmp / "plugin", remote_url="")
        manifest = {
            "name": "swarm-coordinator",
            "displayName": "Swarm Coordinator",
            "version": "9.8.7",
        }
        commit_file(self.repo, "plugin.json", json.dumps(manifest), "add manifest")
        commit_file(self.repo, "skills/coordinator/SKILL.md", "# skill\n", "add skill")
        self.short = git(self.repo, "rev-parse", "--short", "HEAD").strip()
        self.out = self.tmp / "out"

    def _build(self, *extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.repo), "--out", str(self.out), *extra],
            capture_output=True,
            text=True,
            check=False,
            cwd=self.tmp,
        )

    def _unpack(self, tarball: Path) -> Path:
        target = self.tmp / "unpacked"
        with tarfile.open(tarball) as tar:
            # The "data" filter refuses unsafe members. Older Pythons do not have it.
            safe = {"filter": "data"} if hasattr(tarfile, "data_filter") else {}
            tar.extractall(target, **safe)
        return target / "swarm-coordinator"

    def test_the_tarball_is_named_after_the_version_and_the_commit(self) -> None:
        res = self._build()
        self.assertEqual(res.returncode, 0, res.stderr)
        tarball = self.out / f"swarm-coordinator-v9.8.7-{self.short}.tar.gz"
        self.assertTrue(tarball.is_file(), res.stdout)
        self.assertIn(str(tarball), res.stdout)
        self.assertEqual([p.name for p in self.out.iterdir()], [tarball.name])

    def test_it_holds_every_tracked_file_and_the_stamp(self) -> None:
        self.assertEqual(self._build().returncode, 0)
        tarball = next(self.out.iterdir())
        with tarfile.open(tarball) as tar:
            names = sorted(m.name for m in tar.getmembers() if m.isfile())
            stamp = tar.extractfile("swarm-coordinator/BUILD_COMMIT")
            assert stamp is not None
            self.assertEqual(stamp.read().decode("utf-8"), f"{self.short}\n")
        tracked = git(self.repo, "ls-files").split()
        self.assertEqual(
            names, sorted(f"swarm-coordinator/{rel}" for rel in [*tracked, "BUILD_COMMIT"])
        )

    def test_an_unpacked_tarball_shows_the_same_line_as_the_checkout(self) -> None:
        self.assertEqual(self._build().returncode, 0)
        unpacked = self._unpack(next(self.out.iterdir()))
        self.assertFalse((unpacked / ".git").exists())
        in_checkout = self.cli.plugin_version_info(self.repo)["label"]
        self.assertEqual(in_checkout, f"Swarm Coordinator 9.8.7 ({self.short})")
        self.assertEqual(self.cli.plugin_version_info(unpacked)["label"], in_checkout)

    def test_the_build_is_of_the_commit_and_leaves_the_checkout_alone(self) -> None:
        (self.repo / "plugin.json").write_text('{"version": "0.0.0"}', encoding="utf-8")
        (self.repo / "scratch.txt").write_text("not tracked\n", encoding="utf-8")
        before = sorted(p.name for p in self.repo.iterdir())
        res = self._build()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("uncommitted changes", res.stderr)
        self.assertEqual(sorted(p.name for p in self.repo.iterdir()), before)
        self.assertFalse((self.repo / "BUILD_COMMIT").exists())
        tarball = self.out / f"swarm-coordinator-v9.8.7-{self.short}.tar.gz"
        unpacked = self._unpack(tarball)
        self.assertFalse((unpacked / "scratch.txt").exists())
        self.assertEqual(
            self.cli.plugin_version_info(unpacked)["label"],
            f"Swarm Coordinator 9.8.7 ({self.short})",
        )

    def test_another_commit_can_be_built_by_name(self) -> None:
        first = git(self.repo, "rev-parse", "--short", "HEAD~1").strip()
        res = self._build("--ref", "HEAD~1")
        self.assertEqual(res.returncode, 0, res.stderr)
        tarball = self.out / f"swarm-coordinator-v9.8.7-{first}.tar.gz"
        unpacked = self._unpack(tarball)
        self.assertFalse((unpacked / "skills").exists())
        self.assertEqual((unpacked / "BUILD_COMMIT").read_text(encoding="utf-8"), f"{first}\n")

    def test_a_tracked_stamp_file_is_never_shipped_stale(self) -> None:
        commit_file(self.repo, "BUILD_COMMIT", "0000000\n", "a stamp that should not be tracked")
        short = git(self.repo, "rev-parse", "--short", "HEAD").strip()
        res = self._build()
        self.assertEqual(res.returncode, 0, res.stderr)
        with tarfile.open(self.out / f"swarm-coordinator-v9.8.7-{short}.tar.gz") as tar:
            stamps = [m for m in tar.getmembers() if m.name == "swarm-coordinator/BUILD_COMMIT"]
            self.assertEqual(len(stamps), 1)
            stamp = tar.extractfile(stamps[0])
            assert stamp is not None
            self.assertEqual(stamp.read().decode("utf-8"), f"{short}\n")

    def test_errors_exit_with_code_2_and_write_nothing(self) -> None:
        res = self._build("--ref", "no-such-ref")
        self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
        self.assertNotIn("Traceback", res.stderr)
        self.assertFalse(self.out.exists() and any(self.out.iterdir()))
        not_a_repo = self.tmp / "plain"
        not_a_repo.mkdir()
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(not_a_repo), "--out", str(self.out)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 2)
        self.assertNotIn("Traceback", res.stderr)


class BuildTarballWiringTests(unittest.TestCase):
    def test_the_stamp_file_is_never_committed(self) -> None:
        ignored = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8").split()
        self.assertIn("BUILD_COMMIT", ignored)
        self.assertIn("dist/", ignored)
        self.assertFalse((REPO_ROOT / "BUILD_COMMIT").exists() and (REPO_ROOT / ".git").exists())

    def test_the_readme_names_the_build_script(self) -> None:
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("scripts/build_tarball.py", readme)

    def test_the_release_tarball_includes_the_doc_gif(self) -> None:
        doc_gif = REPO_ROOT / "docs" / "images" / "board.gif"
        self.assertTrue(doc_gif.is_file(), "docs/images/board.gif is missing")
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            res = subprocess.run(
                [sys.executable, str(SCRIPT), "--repo", str(REPO_ROOT), "--out", str(out)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            tarball = next(out.iterdir())
            with tarfile.open(tarball) as tar:
                names = {m.name for m in tar.getmembers() if m.isfile()}
            self.assertIn("swarm-coordinator/docs/images/board.gif", names)


if __name__ == "__main__":
    unittest.main()
