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

"""Issue #304: parallel test isolation default rule in templates, playbooks, and user docs."""

from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path

from _support import REPO_ROOT, load_cli, make_repo, run_cli

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
SKILL_MD = SKILL_DIR / "SKILL.md"
REFS_DIR = SKILL_DIR / "references"
AGENTS_STARTER = SKILL_DIR / "templates" / "AGENTS.starter.md"
ROLE_DEVELOPER = REFS_DIR / "role-developer.md"
ROLE_TEST_REVIEWER = REFS_DIR / "role-test-reviewer.md"
USER_DOCS = (
    REPO_ROOT / "README.md",
    REPO_ROOT / "docs" / "PRD.md",
    REPO_ROOT / "docs" / "wave-review.md",
)

SKILL_BODY_HEADROOM_LIMIT = 20_000
REF_BYTE_LIMIT = 24_000

EXPECTED_RULE = (
    "Tests run at the same time as each other. "
    "A test that starts a server asks the system for a port (port `0`) "
    "and reads back the one it got. "
    "Never pick a free port first and use it later. "
    "Give each test its own temporary folder and data."
)

FORBIDDEN_CONFIG_KEY_PARTS = (
    "side_by_side",
    "parallel_test",
    "port_zero",
    "port_0",
    "port_isolation",
    "test_isolation",
    "temp_folder",
)


def _body_of(text: str) -> str:
    match = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[match.end() :] if match else text


def _h2_sections(text: str) -> dict[str, str]:
    matches = list(re.finditer(r"(?m)^## (.+)$", text))
    sections: dict[str, str] = {}
    for idx, match in enumerate(matches):
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        sections[match.group(1).strip()] = text[start:end]
    return sections


def _extract_wrapped_bullets(section_body: str) -> list[str]:
    """Extract top-level `- ` bullets, joining indented continuation lines with spaces."""
    bullets: list[str] = []
    current: list[str] = []
    for line in section_body.splitlines():
        if line.startswith("- "):
            if current:
                bullets.append(" ".join(current))
            current = [line[2:].strip()]
        elif current and line.startswith("  ") and line.strip():
            current.append(line.strip())
        elif not line.strip() and current:
            bullets.append(" ".join(current))
            current = []
    if current:
        bullets.append(" ".join(current))
    return bullets


def _default_working_rules_items(role_dev_text: str) -> list[tuple[str, str]]:
    """Return ordered (label, body) tuples under Default Working Rules (every profile)."""
    block_match = re.search(
        r"(?ms)^[ \t]*- \*\*Default Working Rules \(every profile\):\*\*\n"
        r"(.*?)(?=^[ \t]*- \*\*|\Z)",
        role_dev_text,
    )
    if block_match is None:
        raise AssertionError("Default Working Rules (every profile) block not found")
    block = block_match.group(1)
    first_item = re.search(r"(?m)^([ \t]*)- \*", block)
    if first_item is None:
        raise AssertionError("No bullet items found under Default Working Rules")
    indent = re.escape(first_item.group(1))
    matches = list(re.finditer(rf"(?m)^{indent}- \*([^*]+)\*[ \t]*(.*)$", block))
    items: list[tuple[str, str]] = []
    for idx, match in enumerate(matches):
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(block)
        rest = block[start:end].strip()
        body = match.group(2).strip()
        if rest:
            body = f"{body}\n{rest}" if body else rest
        items.append((match.group(1).strip(), body))
    return items


def _iter_dict_keys(obj: object) -> list[str]:
    keys: list[str] = []
    if isinstance(obj, dict):
        for key, value in obj.items():
            keys.append(str(key))
            keys.extend(_iter_dict_keys(value))
    elif isinstance(obj, list):
        for item in obj:
            keys.extend(_iter_dict_keys(item))
    return keys


class TestsSideBySideDefaultTests(unittest.TestCase):
    """AC1..AC6 checks for the parallel test isolation default rule."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _starter_bullet_after_new_test_files(self, starter_text: str) -> str:
        sections = _h2_sections(starter_text)
        self.assertIn("Unit rules", sections)
        bullets = _extract_wrapped_bullets(sections["Unit rules"])
        new_test_indices = [
            i for i, b in enumerate(bullets) if "new test file named for that change" in b
        ]
        self.assertEqual(len(new_test_indices), 1, f"Expected one new test files bullet: {bullets}")
        next_idx = new_test_indices[0] + 1
        self.assertLess(
            next_idx,
            len(bullets),
            "Expected a bullet immediately after the new test files bullet",
        )
        return bullets[next_idx]

    def test_ac1_agents_starter_has_verbatim_bullet_after_new_test_files(self) -> None:
        starter_text = AGENTS_STARTER.read_text(encoding="utf-8")
        bullet = self._starter_bullet_after_new_test_files(starter_text)
        self.assertEqual(bullet, EXPECTED_RULE)

    def test_ac1_init_agent_optimized_writes_starter_with_verbatim_bullet(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp) / "repo", remote_url="")
            code, _out, err = run_cli(
                self.cli, ["--repo-dir", str(repo), "init", "--profile", "agent-optimized"]
            )
            self.assertEqual(code, 0, err)
            generated = (repo / "AGENTS.md").read_text(encoding="utf-8")
            self.assertEqual(self._starter_bullet_after_new_test_files(generated), EXPECTED_RULE)

    def test_ac2_role_developer_has_tests_side_by_side_with_verbatim_rule_and_precedence(
        self,
    ) -> None:
        items = _default_working_rules_items(ROLE_DEVELOPER.read_text(encoding="utf-8"))
        labels = [label for label, _ in items]
        self.assertIn("New test files:", labels)
        next_idx = labels.index("New test files:") + 1
        self.assertLess(
            next_idx, len(items), "Expected an item immediately after *New test files:*"
        )
        next_label, next_body = items[next_idx]
        self.assertEqual(next_label, "Tests side by side:")
        self.assertIn(EXPECTED_RULE, next_body)
        remainder = next_body.replace(EXPECTED_RULE, "", 1).strip()
        self.assertRegex(
            remainder,
            r"(?i)AGENTS\.md[^\n]*\b(?:wins|override)|(?:wins|override)[^\n]*AGENTS\.md",
            f"*Tests side by side:* must state AGENTS.md precedence: {next_body!r}",
        )

    def test_ac3_role_test_reviewer_checks_added_or_edited_tests_in_one_line(self) -> None:
        sections = _h2_sections(ROLE_TEST_REVIEWER.read_text(encoding="utf-8"))
        self.assertIn("Audit Checklist", sections)
        checklist = sections["Audit Checklist"]
        numbered_items = re.split(r"(?m)(?=^\d+\. )", checklist)
        matching = [
            (item, line.strip())
            for item in numbered_items
            for line in item.splitlines()
            if re.search(r"(?i)pick[s]? a (?:free )?port first.*use[s]? it later", line)
        ]
        self.assertEqual(
            len(matching),
            1,
            f"Expected one checklist line for port-pick/shared-state isolation: {matching!r}",
        )
        parent_item, line = matching[0]
        self.assertNotRegex(parent_item, r"(?i)non-blocking")
        self.assertRegex(line, r"(?i)share[s]? a folder or data")
        self.assertRegex(line, r"(?i)needs? a fix|ask for a fix|require[s]? a fix")
        self.assertRegex(line, r"(?i)adds? or edits?|added or edited")
        self.assertRegex(line, r"(?i)never old tests elsewhere|not old tests")

    def test_ac4_user_docs_add_one_short_sentence_with_default_working_rules(self) -> None:
        for path in USER_DOCS:
            text = path.read_text(encoding="utf-8")
            paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
            matches = [p for p in paragraphs if "new test file named for that change" in p]
            with self.subTest(doc=str(path.relative_to(REPO_ROOT))):
                self.assertEqual(
                    len(matches),
                    1,
                    f"Expected one default working rules paragraph in {path.name}",
                )
                sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", matches[0]) if s.strip()]
                parallel_sentences = [
                    s
                    for s in sentences
                    if re.search(r"(?i)side by side|port\s+`?0`?|temporary folder", s)
                ]
                self.assertEqual(
                    len(parallel_sentences),
                    1,
                    f"{path.name} must add one short sentence on tests running side by side",
                )
                sentence = parallel_sentences[0]
                self.assertRegex(sentence, r"(?i)side by side")
                self.assertRegex(sentence, r"(?i)port\s+`?0`?")
                self.assertRegex(sentence, r"(?i)temporary folder")
                self.assertRegex(sentence, r"(?i)\bdata\b")
                self.assertLessEqual(
                    len(sentence),
                    220,
                    f"{path.name} sentence should be short ({len(sentence)} chars): {sentence!r}",
                )

    def test_ac5_no_config_setting_added_and_skill_files_within_byte_limits(self) -> None:
        for profile_args in ([], ["--profile", "agent-optimized"]):
            with tempfile.TemporaryDirectory() as tmp:
                repo = make_repo(Path(tmp) / "repo", remote_url="")
                code, _out, err = run_cli(
                    self.cli, ["--repo-dir", str(repo), "init", *profile_args]
                )
                self.assertEqual(code, 0, err)
                cfg = json.loads(
                    (repo / ".agents" / "coordinator" / "coordinator.json").read_text(
                        encoding="utf-8"
                    )
                )
                info_code, info_out, info_err = run_cli(
                    self.cli, ["--repo-dir", str(repo), "info", "--json"]
                )
                self.assertEqual(info_code, 0, info_err)
                info = json.loads(info_out)
                for label, payload in (("coordinator.json", cfg), ("info --json", info)):
                    keys = _iter_dict_keys(payload)
                    bad = [
                        k
                        for k in keys
                        if any(part in k.lower() for part in FORBIDDEN_CONFIG_KEY_PARTS)
                    ]
                    self.assertEqual(bad, [], f"Unexpected config key(s) in {label}: {bad}")

        skill_size = len(_body_of(SKILL_MD.read_text(encoding="utf-8")).encode("utf-8"))
        self.assertLessEqual(skill_size, SKILL_BODY_HEADROOM_LIMIT)
        for path in sorted(REFS_DIR.glob("*.md")):
            size = len(_body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            with self.subTest(reference=path.name):
                self.assertLessEqual(size, REF_BYTE_LIMIT, f"{path.name} is {size} bytes")

    def test_ac6_starter_and_role_developer_carry_identical_verbatim_rule(self) -> None:
        starter_rule = self._starter_bullet_after_new_test_files(
            AGENTS_STARTER.read_text(encoding="utf-8")
        )
        items = dict(_default_working_rules_items(ROLE_DEVELOPER.read_text(encoding="utf-8")))
        self.assertIn("Tests side by side:", items)
        dev_body = items["Tests side by side:"]
        self.assertTrue(
            dev_body.startswith(starter_rule),
            f"role-developer.md must start *Tests side by side:* with the exact starter rule; "
            f"starter={starter_rule!r}, dev={dev_body!r}",
        )
        self.assertEqual(starter_rule, EXPECTED_RULE)


if __name__ == "__main__":
    unittest.main()
