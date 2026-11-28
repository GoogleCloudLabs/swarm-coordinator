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

"""Acceptance tests for #38 AC7: CLI scorecard plain-text and --json carry the not_set_up notice."""

from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from _support import load_cli


class NotSetUpScorecardCliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()

    def _init_plain_git_repo(self, root: Path) -> None:
        root.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        subprocess.run(
            ["git", "remote", "add", "origin", "https://code.example.test/acme-org/plain.git"],
            cwd=root,
            check=True,
        )

    def _child_env(self, tmp: str) -> None:
        (Path(tmp) / "home").mkdir(exist_ok=True)
        patcher = mock.patch.dict(
            os.environ,
            {
                "HOME": str(Path(tmp) / "home"),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_scorecard_plain_text_and_json_carry_not_set_up_as_info_notice(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "plain-repo"
            self._init_plain_git_repo(repo)
            self._child_env(tmp)

            text_buf = io.StringIO()
            with redirect_stdout(text_buf):
                self.assertEqual(self.cli.main(["--repo-dir", str(repo), "scorecard"]), 0)
            plain_out = text_buf.getvalue()
            self.assertIn("Note:", plain_out)
            self.assertNotIn("Warning:", plain_out)
            self.assertIn("not set up", plain_out.lower())
            self.assertIn("coord_cli.py init", plain_out)
            self.assertNotIn("could not be used", plain_out.lower())
            self.assertFalse((repo / ".agents").exists())

            json_buf = io.StringIO()
            with redirect_stdout(json_buf):
                self.assertEqual(
                    self.cli.main(["--repo-dir", str(repo), "scorecard", "--json"]), 0
                )
            card = json.loads(json_buf.getvalue())
            notices = [w for w in card["dataWarnings"] if w.get("kind") == "not_set_up"]
            self.assertEqual(len(notices), 1, card["dataWarnings"])
            notice = notices[0]
            self.assertEqual(notice["level"], "info")
            self.assertTrue(notice["closable"])
            self.assertNotIn("\n", notice["message"])
            self.assertIn("coord_cli.py init", notice["message"])
            self.assertNotIn("could not be used", notice["message"].lower())
            self.assertFalse((repo / ".agents").exists())

    def test_unreadable_file_still_prints_warning_in_plain_text_and_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "set-up-repo"
            self._init_plain_git_repo(repo)
            runtime = repo / ".agents" / "coordinator" / "runtime"
            runtime.mkdir(parents=True, exist_ok=True)
            (repo / ".agents" / "coordinator" / "coordinator.json").write_text(
                "{}\n", encoding="utf-8"
            )
            (runtime / "human_escapes.jsonl").mkdir()
            (runtime / "human_escapes.jsonl" / "x").write_text("x", encoding="utf-8")
            self._child_env(tmp)

            text_buf = io.StringIO()
            with redirect_stdout(text_buf):
                self.assertEqual(self.cli.main(["--repo-dir", str(repo), "scorecard"]), 0)
            self.assertIn("Warning: human_escapes.jsonl could not be read", text_buf.getvalue())

            json_buf = io.StringIO()
            with redirect_stdout(json_buf):
                self.assertEqual(
                    self.cli.main(["--repo-dir", str(repo), "scorecard", "--json"]), 0
                )
            warnings = json.loads(json_buf.getvalue())["dataWarnings"]
            self.assertEqual([(w["kind"], w["level"], w["closable"]) for w in warnings], [
                ("unreadable", "warning", False)
            ])


if __name__ == "__main__":
    unittest.main()
