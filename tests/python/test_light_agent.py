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

"""Contracts for the optional light agent, its wave instructions, and its release bundle."""

from __future__ import annotations

import re
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

from _support import REPO_ROOT, commit_file, make_repo

AGENT = Path("agents/swarm-coordinator-light.md")
SKILL = Path("skills/coordinator/SKILL.md")
GATE_6 = SKILL.parent / "references/gate-6-after-merge.md"


class LightAgentTests(unittest.TestCase):
    def agent_text(self) -> str:
        path = REPO_ROOT / AGENT
        self.assertTrue(path.is_file(), f"Plugin is missing {AGENT}")
        return path.read_text(encoding="utf-8")

    def test_frontmatter_opts_in_with_a_restricted_tool_allowlist(self) -> None:
        text = self.agent_text()
        self.assertTrue(text.startswith("---\n"), "Expected Markdown agent frontmatter")
        frontmatter = text.split("\n---\n", 1)[0]
        # The frontmatter uses only scalars and block lists. No YAML dependency is needed.
        pairs = re.findall(r"(?m)^([a-zA-Z]+):([^\n]*(?:\n  - [^\n]+)*)$", frontmatter)
        fields = {key: value.strip() for key, value in pairs}
        self.assertEqual(len(fields), len(pairs), "Duplicate frontmatter field")
        tools = fields.pop("tools", "").splitlines()
        self.assertTrue(all(line.lstrip().startswith("- ") for line in tools))
        self.assertCountEqual(
            [line.lstrip().removeprefix("- ") for line in tools],
            [
                "read_file",
                "edit_file",
                "write_file",
                "run_command",
                "manage_task",
                "schedule",
                "swarm_manage",
                "swarm_post_message",
                "swarm_read_board",
                "swarm_wait",
            ],
        )
        self.assertTrue(fields.pop("description", "").strip("\"'"))
        skills = fields.pop("skills", "").splitlines()
        self.assertEqual(len(skills), 1, "Only the bundled coordinator skill goes here")
        skill_path = skills[0].removeprefix("- ")
        self.assertTrue(skills[0].startswith("- "), "Expected a skill path list")
        self.assertEqual(
            (REPO_ROOT / AGENT.parent / skill_path / "SKILL.md").resolve(), REPO_ROOT / SKILL
        )
        self.assertEqual(
            fields,
            {
                "name": "swarm-coordinator-light",
                "mainAgent": "true",
                "subagent": "false",
                "inheritScopes": "none",
                "inheritMcp": "false",
            },
        )

    def test_agent_contains_only_portable_paths(self) -> None:
        self.assertNotRegex(self.agent_text(), r"(?:^|[\s\"'`(])(?:~?/\S|[A-Za-z]:[\\/])")

    def test_agent_loads_the_right_instructions_for_its_role(self) -> None:
        body = self.agent_text().split("\n---\n", 1)[1]
        for pointer in (
            "`coordinator`",
            "`swarm`",
            "built-in skills folder",
            "`swarm_monitor`",
            "AGENTS.md",
        ):
            self.assertIn(pointer, body)
        self.assertRegex(" ".join(body.split()), r"(?i)group independent reads, edits and commands")

    def test_skill_and_reference_keep_the_light_and_regular_paths_separate(self) -> None:
        for path in (SKILL, GATE_6):
            with self.subTest(path=path):
                text = (REPO_ROOT / path).read_text(encoding="utf-8")
                light = re.search(r"(?m)^\s*- \*\*Light wave handoff:\*\*(.+)$", text)
                self.assertIsNotNone(light, "No instruction for a light wave handoff")
                assert light is not None
                steps = light.group(1)
                self.assertRegex(steps, r"wave-handoff --write.*end the wave's workers.*lead-w<N>")
                self.assertRegex(steps, r"(?i)same model.*note")
                self.assertIn("Never call `wave-handoff --launch`", steps)
                self.assertIn("`monitor`", steps)
                self.assertRegex(text, r"wave-handoff --launch --model <model>")
                self.assertIn("fresh_coordinator_per_wave", text)
                self.assertRegex(text, r"unanswered owner question")
                self.assertRegex(text, r"active merge")
                self.assertRegex(text, r"unsaved work")
                self.assertRegex(text, r"no worker is mid-task")

    def test_light_handoff_checks_native_holds_and_routes_by_live_names(self) -> None:
        text = (REPO_ROOT / GATE_6).read_text(encoding="utf-8")
        self.assertIn("live swarm board and roster", text)
        self.assertIn("`--owner-question-pending`", text)
        self.assertIn("`--merge-in-progress`", text)
        self.assertRegex(text, r"(?i)in every worker brief.+replace `@coordinator` and `@pr-mgr`")
        self.assertRegex(text, r"(?i)relays? owner replies")
        self.assertIn("carry on with the next wave in this conversation", text)
        self.assertRegex(text, r"(?i)same lead.+new brief.+next wave")
        self.assertIn("`lead-w<N>-2`", text)

    def test_fresh_coordinator_can_be_disabled_for_light_waves(self) -> None:
        for path in (GATE_6, Path("sidecars/board/lib/settings.mjs")):
            with self.subTest(path=path):
                text = " ".join((REPO_ROOT / path).read_text(encoding="utf-8").split())
                self.assertRegex(text, r"(?i)false.{0,80}original coordinator runs every wave")

    def test_release_tarball_keeps_the_agent_next_to_its_skill(self) -> None:
        text = self.agent_text()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = make_repo(tmp_path / "plugin", remote_url="")
            for path, contents in (
                (Path("plugin.json"), '{"name": "swarm-coordinator", "version": "1.0.0"}'),
                (AGENT, text),
                (SKILL, (REPO_ROOT / SKILL).read_text(encoding="utf-8")),
            ):
                commit_file(repo, str(path), contents, f"add {path}")
            out = tmp_path / "release"
            result = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "scripts/build_tarball.py"),
                    "--repo",
                    str(repo),
                    "--out",
                    str(out),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            with tarfile.open(next(out.iterdir())) as archive:
                for path in (AGENT, SKILL):
                    self.assertTrue(archive.getmember(f"swarm-coordinator/{path}").isfile())
