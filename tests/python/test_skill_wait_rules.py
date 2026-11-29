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

"""Checks for Issue #70 skill and role-file rules on background commands and swarm_wait."""

from __future__ import annotations

import re
import sys
import unittest

sys.dont_write_bytecode = True

from _support import REPO_ROOT  # noqa: E402

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
SKILL_MD = SKILL_DIR / "SKILL.md"
REFERENCES = SKILL_DIR / "references"

ROLE_FILES = (
    "role-developer.md",
    "role-test-reviewer.md",
    "role-adversarial-reviewer.md",
    "role-pr-manager.md",
)


def _body_of(text: str) -> str:
    match = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[match.end() :] if match else text


def _blocks(text: str) -> list[str]:
    return [b.strip() for b in re.split(r"\n\s*\n", text) if b.strip()]


class SkillSwarmWaitRuleTests(unittest.TestCase):
    def test_worker_roles_and_skill_forbid_swarm_wait_during_background_commands(self) -> None:
        targets = [SKILL_MD, *(REFERENCES / name for name in ROLE_FILES)]
        for path in targets:
            blocks = _blocks(path.read_text(encoding="utf-8"))
            matched = any(
                "swarm_wait" in b
                and re.search(r"(?i)\bbackground\b", b)
                and re.search(r"(?i)\b(?:do not|never|don't)\b", b)
                and re.search(
                    r"(?i)(?:end\s+(?:your|the)\s+turn|completion\s+(?:event|notification)|wait\s+for)",
                    b,
                )
                for b in blocks
            )
            self.assertTrue(
                matched,
                f"{path.name} must forbid swarm_wait while a background command runs",
            )

    def test_coordinator_auto_nudge_recovery_is_documented(self) -> None:
        for path in (SKILL_MD, REFERENCES / "review-loops-and-red-flags.md"):
            blocks = _blocks(path.read_text(encoding="utf-8"))
            matched = any(
                "swarm_wait" in b
                and re.search(r"(?i)\bbackground\b", b)
                and re.search(r"(?i)\b(?:monitor|timer)\b", b)
                and re.search(r"(?i)(?:\bnudge\b|\bping\b|@)", b)
                for b in blocks
            )
            self.assertTrue(
                matched,
                f"{path.name} must document monitor/timer auto-nudge recovery for swarm_wait",
            )

    def test_skill_and_reference_sizes_stay_under_limits(self) -> None:
        skill_bytes = len(_body_of(SKILL_MD.read_text(encoding="utf-8")).encode("utf-8"))
        self.assertLessEqual(skill_bytes, 20_000)
        for path in sorted(REFERENCES.glob("*.md")):
            ref_bytes = len(_body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            self.assertLessEqual(ref_bytes, 24_000, f"{path.name} exceeded 24,000 bytes")


if __name__ == "__main__":
    unittest.main()
