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

"""Issue #300: default reading rules in AGENTS.starter.md, role-developer.md, and user docs."""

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
REVIEWER_GUIDES = (
    REFS_DIR / "role-test-reviewer.md",
    REFS_DIR / "role-adversarial-reviewer.md",
    REFS_DIR / "role-pr-manager.md",
)
USER_DOCS = (
    REPO_ROOT / "README.md",
    REPO_ROOT / "docs" / "PRD.md",
    REPO_ROOT / "docs" / "wave-review.md",
)

SKILL_BODY_HEADROOM_LIMIT = 20_000
REF_BYTE_LIMIT = 24_000

READING_BULLETS = [
    (
        "Find before you open. Search for the names in the ticket, "
        "then read the parts you'll change and what calls them."
    ),
    "In a file over about 200 lines, read the part you need, not the whole file.",
    (
        "Open one existing test file as a pattern for yours. "
        "Read others only if your change breaks them."
    ),
    "Stop reading when you know what to edit. Don't survey the repository.",
]

REVIEWER_FORBIDDEN_PHRASES = (
    "Find before you open",
    "over about 200 lines",
    "Open one existing test file as a pattern",
    "Stop reading when you know what to edit",
    "Don't survey the repository",
)


def _body_of(text: str) -> str:
    match = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[match.end() :] if match else text


def _h2_sections(text: str) -> list[tuple[str, str]]:
    """Return ordered (heading, body) pairs for level-2 Markdown sections."""
    matches = list(re.finditer(r"(?m)^## (.+)$", text))
    sections: list[tuple[str, str]] = []
    for idx, match in enumerate(matches):
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        sections.append((match.group(1).strip(), text[start:end]))
    return sections


def _extract_bullet_lines(block: str) -> list[str]:
    """Extract single-line Markdown `- ` bullet texts in order."""
    bullets: list[str] = []
    for line in block.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("- "):
            bullets.append(stripped[2:].strip())
    return bullets


def _default_working_rules_block(role_dev_text: str) -> str:
    match = re.search(
        r"(?ms)^[ \t]*- \*\*Default Working Rules \(every profile\):\*\*\n"
        r"(.*?)(?=^[ \t]*- \*\*|\Z)",
        role_dev_text,
    )
    if match is None:
        raise AssertionError("Default Working Rules (every profile) block not found")
    return match.group(1)


def _role_developer_reading_block(role_dev_text: str) -> str:
    working_rules = _default_working_rules_block(role_dev_text)
    match = re.search(
        r"(?ms)^([ \t]*)- \*Reading:\*(.*?)(?=^\1- \*|\Z)",
        working_rules,
    )
    if match is None:
        raise AssertionError("Reading subsection not found under Default Working Rules")
    return match.group(0)


def _reading_intro_text(reading_block: str) -> str:
    """Return the intro prose of the *Reading:* item before its nested bullets."""
    lines = reading_block.splitlines()
    intro_lines = [lines[0]]
    for line in lines[1:]:
        if line.lstrip().startswith("- "):
            break
        intro_lines.append(line)
    return " ".join(part.strip() for part in intro_lines if part.strip())


def _iter_dict_keys(obj: object) -> list[str]:
    """Recursively collect every dict key in a parsed JSON structure."""
    keys: list[str] = []
    if isinstance(obj, dict):
        for key, value in obj.items():
            keys.append(str(key))
            keys.extend(_iter_dict_keys(value))
    elif isinstance(obj, list):
        for item in obj:
            keys.extend(_iter_dict_keys(item))
    return keys


class ReadingDefaultTests(unittest.TestCase):
    """AC1..AC6 checks for default reading rules."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_ac1_agents_starter_has_reading_section_near_unit_rules_with_verbatim_bullets(
        self,
    ) -> None:
        text = AGENTS_STARTER.read_text(encoding="utf-8")
        sections = _h2_sections(text)
        headings = [heading for heading, _ in sections]
        self.assertIn("Reading", headings, "AGENTS.starter.md must have a ## Reading section")
        self.assertIn("Unit rules", headings, "AGENTS.starter.md must have a ## Unit rules section")
        self.assertEqual(
            abs(headings.index("Reading") - headings.index("Unit rules")),
            1,
            f"## Reading must sit immediately adjacent to ## Unit rules; order was {headings}",
        )
        reading_body = dict(sections)["Reading"]
        self.assertEqual(_extract_bullet_lines(reading_body), READING_BULLETS)

    def test_ac1_init_agent_optimized_writes_starter_with_reading_bullets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp) / "repo", remote_url="")
            code, _out, err = run_cli(
                self.cli,
                ["--repo-dir", str(repo), "init", "--profile", "agent-optimized"],
            )
            self.assertEqual(code, 0, err)
            generated = (repo / "AGENTS.md").read_text(encoding="utf-8")
            sections = dict(_h2_sections(generated))
            self.assertIn("Reading", sections)
            self.assertEqual(_extract_bullet_lines(sections["Reading"]), READING_BULLETS)

    def test_ac2_role_developer_has_verbatim_bullets_override_and_mandatory_carveout(
        self,
    ) -> None:
        text = ROLE_DEVELOPER.read_text(encoding="utf-8")
        reading_block = _role_developer_reading_block(text)
        nested_bullets = [
            bullet
            for bullet in _extract_bullet_lines(reading_block)
            if not bullet.startswith("*Reading:*")
        ]
        self.assertEqual(nested_bullets, READING_BULLETS)

        intro = _reading_intro_text(reading_block)
        sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", intro) if s.strip()]

        # AGENTS.md override rule.
        override_sentences = [
            s
            for s in sentences
            if re.search(
                r"(?i)AGENTS\.md[^\n]*\b(?:wins|override)|(?:wins|override)[^\n]*AGENTS\.md",
                s,
            )
        ]
        self.assertTrue(
            override_sentences,
            f"role-developer.md reading rule must state that AGENTS.md wins: {intro!r}",
        )

        # Mandatory role reading carve-out listing all five required sources inside the
        # carve-out clause itself (starting at "never replace", excluding the nested bullets).
        carveout_matches = [
            match.group(0)
            for s in sentences
            if (match := re.search(r"(?i)never replace.*mandatory.*", s)) is not None
        ]
        self.assertEqual(
            len(carveout_matches),
            1,
            f"Expected one mandatory-reading carve-out sentence in reading intro: {intro!r}",
        )
        carveout_clause = carveout_matches[0]
        for required_source in (
            "ticket",
            "AGENTS.md",
            "specs",
            "pitfalls",
            "review comments",
        ):
            self.assertIn(
                required_source,
                carveout_clause,
                f"Mandatory-reading carve-out must list {required_source!r}: {carveout_clause!r}",
            )

    def test_ac3_user_docs_add_reading_sentence_without_binding_reviewers(self) -> None:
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
                paragraph = matches[0]
                sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", paragraph) if s.strip()]
                reading_sentences = [s for s in sentences if re.search(r"(?i)\breading\b", s)]
                self.assertEqual(
                    len(reading_sentences),
                    1,
                    f"{path.name} should add one short sentence on the default reading rules "
                    f"in the default working rules paragraph",
                )
                sentence = reading_sentences[0]
                self.assertRegex(sentence, r"(?i)\bdeveloper")
                self.assertRegex(sentence, r"(?i)AGENTS\.md")
                self.assertNotRegex(
                    sentence,
                    r"(?i)\breviewer",
                    f"{path.name} reading sentence must not imply reviewers are bound",
                )

    def test_ac4_reviewer_guides_omit_reading_bullets(self) -> None:
        for guide in REVIEWER_GUIDES:
            text = guide.read_text(encoding="utf-8")
            with self.subTest(guide=guide.name):
                for bullet in READING_BULLETS:
                    self.assertNotIn(bullet, text)
                for phrase in REVIEWER_FORBIDDEN_PHRASES:
                    self.assertNotRegex(
                        text,
                        f"(?i){re.escape(phrase)}",
                        f"{guide.name} must omit reading bullet phrase {phrase!r}",
                    )

    def test_ac4_no_reading_config_setting_added(self) -> None:
        for profile_args in ([], ["--profile", "agent-optimized"]):
            with tempfile.TemporaryDirectory() as tmp:
                repo = make_repo(Path(tmp) / "repo", remote_url="")
                code, _out, err = run_cli(
                    self.cli,
                    ["--repo-dir", str(repo), "init", *profile_args],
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
                for source_name, mapping in (("coordinator.json", cfg), ("info --json", info)):
                    reading_keys = [k for k in _iter_dict_keys(mapping) if "reading" in k.lower()]
                    self.assertEqual(
                        reading_keys,
                        [],
                        f"Unexpected reading config key(s) in {source_name}: {reading_keys}",
                    )

    def test_ac5_starter_and_role_developer_share_identical_reading_bullets(self) -> None:
        starter_sections = dict(_h2_sections(AGENTS_STARTER.read_text(encoding="utf-8")))
        self.assertIn("Reading", starter_sections)
        starter_bullets = _extract_bullet_lines(starter_sections["Reading"])

        role_dev_block = _role_developer_reading_block(ROLE_DEVELOPER.read_text(encoding="utf-8"))
        role_dev_bullets = [
            bullet
            for bullet in _extract_bullet_lines(role_dev_block)
            if not bullet.startswith("*Reading:*")
        ]

        self.assertEqual(len(starter_bullets), 4)
        self.assertEqual(starter_bullets, role_dev_bullets)
        self.assertEqual(starter_bullets, READING_BULLETS)

    def test_ac6_skill_and_reference_files_stay_within_byte_limits(self) -> None:
        skill_size = len(_body_of(SKILL_MD.read_text(encoding="utf-8")).encode("utf-8"))
        self.assertLessEqual(
            skill_size,
            SKILL_BODY_HEADROOM_LIMIT,
            f"SKILL.md body is {skill_size} bytes",
        )
        for path in sorted(REFS_DIR.glob("*.md")):
            size = len(_body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            with self.subTest(reference=path.name):
                self.assertLessEqual(size, REF_BYTE_LIMIT, f"{path.name} is {size} bytes")


if __name__ == "__main__":
    unittest.main()
