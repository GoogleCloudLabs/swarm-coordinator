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

"""The skill file and its reference files, as a host loads them.

Some hosts load only the first 24,000 bytes of a skill file's body. Everything the
coordinator needs at every step must be inside that: all six gates, the escalation rules
and the loop limits. Long detail lives in reference files, each under the same limit and
each linked from the main file with a line that says when to read it.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

from _support import REPO_ROOT, load_cli

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
SKILL_MD = SKILL_DIR / "SKILL.md"
REFERENCES = SKILL_DIR / "references"
LIMIT = 24_000


def load_hygiene():
    spec = importlib.util.spec_from_file_location(
        "oss_hygiene_for_skill_files", REPO_ROOT / "scripts" / "oss_hygiene.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    # The script defines a dataclass, which looks its module up by name.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def body_of(text: str) -> str:
    """The text after the front matter, which is what a host counts."""
    m = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[m.end() :] if m else text


class SkillSizeTests(unittest.TestCase):
    def skill_and_reference_files(self) -> list[Path]:
        files = sorted((REPO_ROOT / "skills").glob("**/SKILL.md"))
        files += sorted((REPO_ROOT / "skills").glob("**/references/*.md"))
        return files

    def test_every_skill_and_reference_body_is_within_the_limit(self) -> None:
        files = self.skill_and_reference_files()
        self.assertIn(SKILL_MD, files)
        self.assertGreaterEqual(len(files), 10)
        for path in files:
            size = len(body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            self.assertLessEqual(size, LIMIT, f"{path.relative_to(REPO_ROOT)} is {size} bytes")

    def test_the_main_file_leaves_headroom(self) -> None:
        size = len(body_of(SKILL_MD.read_text(encoding="utf-8")).encode("utf-8"))
        self.assertLessEqual(size, 20_000, f"SKILL.md body is {size} bytes")

    def test_the_hygiene_check_measures_the_same_way(self) -> None:
        hygiene = load_hygiene()
        self.assertEqual(hygiene.SKILL_BODY_LIMIT_BYTES, LIMIT)
        text = SKILL_MD.read_text(encoding="utf-8")
        self.assertEqual(hygiene.skill_body_bytes(text), len(body_of(text).encode("utf-8")))

    def test_the_hygiene_check_fails_a_skill_or_reference_file_over_the_limit(self) -> None:
        hygiene = load_hygiene()
        front = "---\nname: demo\ndescription: Use when testing.\n---\n"

        def filler(size: int, unit: str = "x") -> str:
            """Text of exactly `size` bytes, in short lines as real prose has."""
            line = unit * 79 + "\n"
            width = len(line.encode("utf-8"))
            text = line * (size // width)
            return text + "x" * (size - len(text.encode("utf-8")))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = root / "skills" / "demo"
            (skill / "references" / "deep").mkdir(parents=True)
            # Exactly at the limit passes: the front matter is not counted.
            (skill / "SKILL.md").write_text(front + filler(LIMIT), encoding="utf-8")
            (skill / "references" / "detail.md").write_text(filler(LIMIT), encoding="utf-8")
            (skill / "references" / "deep" / "more.md").write_text(filler(LIMIT), encoding="utf-8")
            (root / "docs").mkdir()
            (root / "docs" / "long.md").write_text(filler(LIMIT * 2), encoding="utf-8")
            found = [f for f in hygiene.scan_repository(root) if f.rule == "skill-body-too-large"]
            self.assertEqual(found, [])
            # One byte more fails: the skill file, a reference file, and one in a folder
            # under references. Bytes are counted, not characters.
            (skill / "SKILL.md").write_text(front + filler(LIMIT + 1), encoding="utf-8")
            (skill / "references" / "detail.md").write_text(
                filler(LIMIT + 1, "é"), encoding="utf-8"
            )
            (skill / "references" / "deep" / "more.md").write_text(
                filler(LIMIT + 1), encoding="utf-8"
            )
            self.assertLess(len(filler(LIMIT + 1, "é")), LIMIT)
            found = [f for f in hygiene.scan_repository(root) if f.rule == "skill-body-too-large"]
            self.assertEqual(
                sorted(f.path for f in found),
                [
                    "skills/demo/SKILL.md",
                    "skills/demo/references/deep/more.md",
                    "skills/demo/references/detail.md",
                ],
            )
            for f in found:
                self.assertIn("24001", f.detail)

    def test_check_sh_runs_the_hygiene_check(self) -> None:
        text = (REPO_ROOT / "scripts" / "check.sh").read_text(encoding="utf-8")
        self.assertIn("oss_hygiene.py", text)


class SkillContentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        cls.body = body_of(SKILL_MD.read_text(encoding="utf-8"))

    def test_all_six_gates_and_the_standing_rules_are_inside_the_limit(self) -> None:
        head = self.body.encode("utf-8")[:LIMIT].decode("utf-8", errors="ignore")
        for gate in range(1, 7):
            self.assertRegex(head, rf"(?m)^### Gate {gate} — ", f"Gate {gate}")
        for needle in (
            "## 2. Escalation Contract",
            "[NEEDS_DECISION]",
            "## 5. Review Loop Circuit Breakers",
            "Hard caps: **3** Gate-2 test rounds, **3** Draft Gate-4 rounds, "
            "**2** post-Ready bounces",
            "(`assess-bot-pr`)",
        ):
            self.assertIn(needle, head)

    def test_each_gate_gives_its_entry_and_exit_conditions(self) -> None:
        gates = re.split(r"(?m)^### Gate (\d) — ", self.body)[1:]
        sections = dict(zip(gates[0::2], gates[1::2], strict=True))
        self.assertEqual(sorted(sections), ["1", "2", "3", "4", "5", "6"])
        for number, text in sections.items():
            text = re.split(r"(?m)^#{2,3} ", text)[0]
            self.assertIn("- **Enter:**", text, f"Gate {number}")
            self.assertIn("- **Exit:**", text, f"Gate {number}")

    def test_gate_5_steps_are_numbered_in_order(self) -> None:
        for text in (
            self.body.split("### Gate 5 — ")[1].split("### Gate 6 — ")[0],
            (REFERENCES / "gate-5-ready-and-merge.md").read_text(encoding="utf-8"),
        ):
            numbers = [int(n) for n in re.findall(r"(?m)^ {0,2}(\d+)\. ", text)]
            self.assertEqual(numbers, list(range(1, len(numbers) + 1)))
            self.assertGreaterEqual(len(numbers), 7)

    def test_the_lessons_budget_is_next_to_the_instruction_to_add_a_lesson(self) -> None:
        for text in (
            self.body.split("### Gate 5 — ")[1].split("### Gate 6 — ")[0],
            (REFERENCES / "gate-5-ready-and-merge.md").read_text(encoding="utf-8"),
        ):
            step = re.search(r"(?ms)^ {0,2}1\. .*?(?=^ {0,2}2\. )", text).group(0)
            self.assertIn("pitfalls --area <slug> --origin <BUCKET> --add", step)
            self.assertIn("at most 35 bullets and 12 KiB", step)
            self.assertIn("bloated", step)

    def test_every_reference_file_is_linked_with_a_line_that_says_when_to_read_it(self) -> None:
        names = sorted(p.name for p in REFERENCES.glob("*.md"))
        self.assertGreaterEqual(len(names), 12)
        for name in names:
            self.assertIn(f"<SKILL_DIR>/references/{name}", self.body, name)
            if name.startswith("role-"):
                continue
            lines = [ln for ln in self.body.splitlines() if f"references/{name}" in ln]
            self.assertTrue(
                any(
                    re.match(r"Read `<SKILL_DIR>/references/[\w.-]+` (when|before|after) ", ln)
                    for ln in lines
                ),
                f"{name}: no line says when to read it",
            )
        # And nothing is linked that is not there.
        for name in re.findall(r"references/([\w.-]+\.md)", self.body):
            self.assertIn(name, names)

    def test_every_command_in_the_skill_and_reference_files_exists_in_the_cli(self) -> None:
        parser = self.cli.build_parser()
        sub_action = next(a for a in parser._actions if getattr(a, "choices", None))
        subcommands = sub_action.choices
        top_flags = set(parser._option_string_actions)
        checked = 0
        for path in [SKILL_MD, *sorted(REFERENCES.glob("*.md"))]:
            text = path.read_text(encoding="utf-8")
            # A command runs from "coord_cli.py <subcommand>" to the end of its code span
            # or line. Flags given before the subcommand are checked too.
            for m in re.finditer(
                r"coord_cli\.py((?:[ \t]+--[a-z-]+(?:[ \t]+[^-\s`][^\s`]*)?)*)"
                r"[ \t]+([a-z][a-z0-9-]*)([^`\n]*)",
                text,
            ):
                name, rest = m.group(2), m.group(1) + m.group(3)
                self.assertIn(name, subcommands, f"{path.name}: coord_cli.py {name}")
                known = set(subcommands[name]._option_string_actions) | top_flags
                for flag in re.findall(r"(?<![\w-])--[a-z][a-z0-9-]*", rest):
                    self.assertIn(flag, known, f"{path.name}: coord_cli.py {name} {flag}")
                    checked += 1
        self.assertGreater(checked, 150)

    def test_native_swarm_is_explicitly_instructed_when_available(self) -> None:
        setup_text = (REFERENCES / "setup-and-backends.md").read_text(encoding="utf-8")
        for label, text in (("SKILL.md", self.body), ("setup-and-backends.md", setup_text)):
            self.assertRegex(
                text,
                r"(?i)explicitly instructs you to call the (?:native )?`swarm` tool",
                f"{label} must explicitly instruct calling the native swarm tool when available",
            )


class ManifestFieldTests(unittest.TestCase):
    def test_the_manifest_holds_only_fields_that_hosts_read(self) -> None:
        manifest = json.loads((REPO_ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertNotIn("schemaVersion", manifest)
        self.assertNotIn("title", manifest)
        self.assertEqual(manifest["displayName"], "Swarm Coordinator")
        self.assertEqual(manifest["name"], "swarm-coordinator")


class AgentOptimizedPlaybookTests(unittest.TestCase):
    def test_playbook_reference_exists_within_limit_and_covers_core_rules(self) -> None:
        playbook_path = REFERENCES / "agent-optimized-dev.md"
        self.assertTrue(playbook_path.is_file(), "Missing references/agent-optimized-dev.md")
        text = playbook_path.read_text(encoding="utf-8")
        body = body_of(text)
        self.assertLess(len(body.encode("utf-8")), LIMIT)
        for token in (
            "workflow_profile",
            "agent_optimized",
            "max_unit_lines",
            "AGENT_UNIT:",
            "protected_wiring_files",
            "index.ts",
            "index.tsx",
            "__init__.py",
            "AGENTS.md",
            "auto-discovery",
            "shared runtime state",
        ):
            self.assertIn(token, body)
        self.assertRegex(body, r"(?i)barrel")
        self.assertRegex(body, r"(?i)placeholder|stub")

    def test_skill_md_links_playbook_within_headroom(self) -> None:
        body = body_of(SKILL_MD.read_text(encoding="utf-8"))
        lines = [ln for ln in body.splitlines() if "references/agent-optimized-dev.md" in ln]
        self.assertTrue(
            any(
                re.match(
                    r"Read `<SKILL_DIR>/references/agent-optimized-dev\.md` (when|before|after) ",
                    ln,
                )
                for ln in lines
            ),
            "SKILL.md must link references/agent-optimized-dev.md with a "
            "'Read ... when/before/after ...' line",
        )
        self.assertLessEqual(len(body.encode("utf-8")), 20_000)

    def test_gate_1_rejects_agent_optimized_plan_violations(self) -> None:
        gates_text = (REFERENCES / "gates-1-to-4.md").read_text(encoding="utf-8")
        self.assertLess(len(body_of(gates_text).encode("utf-8")), LIMIT)
        gate_1 = gates_text.split("### Gate 1 — ")[1].split("### Gate 2 — ")[0]
        self.assertIn("agent_optimized", gate_1)
        self.assertIn("protected_wiring_files", gate_1)
        self.assertRegex(gate_1, r"(?i)barrel")
        self.assertRegex(gate_1, r"(?i)reject")
        self.assertRegex(gate_1, r"(?i)shared runtime state|state[- ]contract")

    def test_developer_playbook_enforces_agent_optimized_rules(self) -> None:
        dev_path = REFERENCES / "role-developer.md"
        body = body_of(dev_path.read_text(encoding="utf-8"))
        self.assertLess(len(body.encode("utf-8")), LIMIT)
        for token in (
            "agent-optimized-dev.md",
            "workflow_profile",
            "agent_optimized",
            "AGENT_UNIT:",
            "max_unit_lines",
            "protected_wiring_files",
        ):
            self.assertIn(token, body)
        self.assertRegex(body, r"(?i)barrel")
        self.assertRegex(body, r"(?i)auto-discovery")
        self.assertRegex(body, r"(?i)shared runtime state|state[- ]contract")
        self.assertRegex(body, r"(?i)disconnected|placeholder|stub")

    def test_adversarial_reviewer_blocks_agent_optimized_defects(self) -> None:
        rev_path = REFERENCES / "role-adversarial-reviewer.md"
        body = body_of(rev_path.read_text(encoding="utf-8"))
        self.assertLess(len(body.encode("utf-8")), LIMIT)
        section_match = re.search(
            r"(?ms)^##+ [^\n]*agent_optimized[^\n]*\n.*?(?=^#{1,2} |\Z)",
            body,
        )
        self.assertIsNotNone(
            section_match,
            "role-adversarial-reviewer.md must include a dedicated agent_optimized review section",
        )
        section = section_match.group(0)
        for token in (
            "agent_optimized",
            "protected_wiring_files",
            "max_unit_lines",
            "AGENT_UNIT:",
        ):
            self.assertIn(token, section)
        self.assertRegex(section, r"(?i)blocking|blocker")
        self.assertRegex(section, r"(?i)disconnected|placeholder|stub")
        self.assertRegex(section, r"(?i)barrel")
        self.assertRegex(section, r"(?i)shared runtime state|state[- ]contract")


class WaveReviewHoldTests(unittest.TestCase):
    """#182: with `review_surface == "coordinator_ui"` and `auto_merge == false` the wave
    preview batch PR waits at AWAITING_WAVE_REVIEW until the human approves it in the
    board's Wave Review tab, and the board's actions use real `wave-review` flags."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        cls.skill = body_of(SKILL_MD.read_text(encoding="utf-8"))
        cls.gate5 = body_of((REFERENCES / "gate-5-ready-and-merge.md").read_text(encoding="utf-8"))
        cls.prmgr = body_of((REFERENCES / "role-pr-manager.md").read_text(encoding="utf-8"))

    def test_files_stay_within_their_limits(self) -> None:
        self.assertLessEqual(len(self.skill.encode("utf-8")), 20_000)
        self.assertLess(len(self.gate5.encode("utf-8")), LIMIT)
        self.assertLess(len(self.prmgr.encode("utf-8")), LIMIT)

    def test_gate_5_wave_step_holds_the_batch_pr_until_approved(self) -> None:
        wave_step = self.gate5.split("**Wave preview completion")[1].split("3. **Flip Ready")[0]
        for token in (
            'review_surface == "coordinator_ui"',
            "auto_merge == false",
            "AWAITING_WAVE_REVIEW",
            "coord_cli.py wave-review --status --wave",
            "APPROVED",
            "FIXES_REQUESTED",
            "STALE_HEAD",
            "verify-wave",
            "preview/wave-<W>",
        ):
            self.assertIn(token, wave_step, f"gate-5 wave step must mention {token}")
        self.assertRegex(wave_step, r"(?i)wave review tab")

    def test_pr_manager_never_merges_a_held_wave(self) -> None:
        for token in ("AWAITING_WAVE_REVIEW", "coordinator_ui", "wave-review --status", "APPROVED"):
            self.assertIn(token, self.prmgr, f"role-pr-manager.md must mention {token}")
        held = [ln for ln in self.prmgr.splitlines() if "AWAITING_WAVE_REVIEW" in ln]
        self.assertTrue(any(re.search(r"(?i)\bnever\b", ln) for ln in held))

    def test_skill_md_names_the_hold(self) -> None:
        for token in ("coordinator_ui", "auto_merge == false", "AWAITING_WAVE_REVIEW"):
            self.assertIn(token, self.skill, f"SKILL.md must mention {token}")

    def test_board_actions_call_real_wave_review_flags(self) -> None:
        mod = REPO_ROOT / "sidecars" / "board" / "lib" / "wave_review.mjs"
        self.assertTrue(mod.is_file(), "sidecars/board/lib/wave_review.mjs must exist")
        src = mod.read_text(encoding="utf-8")
        parser = self.cli.build_parser()
        sub_action = next(a for a in parser._actions if getattr(a, "choices", None))
        known = set(sub_action.choices["wave-review"]._option_string_actions) | set(
            parser._option_string_actions
        )
        # Only the function that builds the `coord_cli.py wave-review` arguments is
        # checked: the same file also runs git with git's own flags.
        match = re.search(r"\n(?:export )?function waveReviewCliArgs\(.*?\n\}\n", src, re.S)
        self.assertIsNotNone(match, "wave_review.mjs must build CLI args in waveReviewCliArgs()")
        used = set(re.findall(r"['\"](--[a-z][a-z0-9-]*)['\"]", match.group(0)))
        for flag in (
            "--comment",
            "--approve",
            "--request-fixes",
            "--defer-nit",
            "--kind",
            "--body",
            "--reviewer",
            "--summary",
            "--head",
            "--wave",
            "--json",
        ):
            self.assertIn(flag, used, f"wave_review.mjs must pass {flag}")
        for flag in sorted(used):
            self.assertIn(flag, known, f"wave_review.mjs passes unknown flag {flag}")

    def test_wave_brief_synthesis_documented_in_gate5_and_adv_reviewer(self) -> None:
        gate5 = body_of((REFERENCES / "gate-5-ready-and-merge.md").read_text(encoding="utf-8"))
        adv_rev = body_of((REFERENCES / "role-adversarial-reviewer.md").read_text(encoding="utf-8"))
        for label, text in (
            ("gate-5-ready-and-merge.md", gate5),
            ("role-adversarial-reviewer.md", adv_rev),
        ):
            self.assertLess(len(text.encode("utf-8")), LIMIT, label)
            for token in (
                "wave_brief.json",
                "adv-rev-wave-",
                "executive_summary",
                "human_judgment_callouts",
                "preview_walkthrough",
                "file_summaries",
            ):
                self.assertIn(token, text, f"{label} must document {token}")


if __name__ == "__main__":
    unittest.main()
