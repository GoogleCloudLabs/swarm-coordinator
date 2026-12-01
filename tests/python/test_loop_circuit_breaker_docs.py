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

"""Tests for #108 loop circuit breaker docs, escalation format, and cap sync."""

from __future__ import annotations

import re
import unittest

from _support import REPO_ROOT

GATES_MJS = REPO_ROOT / "sidecars" / "board" / "lib" / "gates.mjs"
DRAWER_JS = REPO_ROOT / "sidecars" / "board" / "ui" / "drawer.js"
PIPELINE_JS = REPO_ROOT / "sidecars" / "board" / "ui" / "pipeline.js"
HELPERS_JS = REPO_ROOT / "sidecars" / "board" / "ui" / "helpers.js"
SKILL_MD = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
REFS_DIR = REPO_ROOT / "skills" / "coordinator" / "references"
REVIEW_LOOPS_MD = REFS_DIR / "review-loops-and-red-flags.md"
GATES_1_TO_4_MD = REFS_DIR / "gates-1-to-4.md"
ROLE_TEST_REV_MD = REFS_DIR / "role-test-reviewer.md"
ROLE_ADV_REV_MD = REFS_DIR / "role-adversarial-reviewer.md"
PRD_MD = REPO_ROOT / "docs" / "PRD.md"
TDD_MD = REPO_ROOT / "docs" / "TDD.md"
GATE_6_MD = REFS_DIR / "gate-6-after-merge.md"
README_MD = REPO_ROOT / "README.md"
ARCH_HTML = REPO_ROOT / "docs" / "architecture.html"
WORD_TO_INT = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5}


def _resolve_gates_cap(gates_src: str) -> int:
    m_expr = re.search(
        r"!hasTestsApproved\s*&&\s*testChangesRounds\s*>=\s*([A-Za-z_][A-Za-z0-9_]*|\d+)",
        gates_src,
    )
    assert m_expr is not None, "Expected Gate-2 trip threshold in gates.mjs"
    token = m_expr.group(1)
    if token.isdigit():
        return int(token)
    m_const = re.search(rf"\bconst\s+{re.escape(token)}\s*=\s*(\d+)\b", gates_src)
    assert m_const is not None, f"Expected numeric definition for {token} in gates.mjs"
    return int(m_const.group(1))


def _resolve_ui_cap(ui_src: str, helpers_src: str, pattern: str, label: str) -> int:
    m = re.search(pattern, ui_src)
    assert m is not None, f"Expected {label} cap expression"
    token = m.group(1)
    if token.isdigit():
        return int(token)
    m_const = re.search(rf"\bconst\s+{re.escape(token)}\s*=\s*(\d+)\b", helpers_src)
    assert m_const is not None, f"Expected numeric constant {token} in helpers.js for {label}"
    return int(m_const.group(1))


class LoopCircuitBreakerDocsTests(unittest.TestCase):
    def test_docs_ui_and_gates_mjs_agree_on_gate_2_cap(self) -> None:
        gates_src = GATES_MJS.read_text(encoding="utf-8")
        code_cap = _resolve_gates_cap(gates_src)
        self.assertEqual(
            code_cap,
            3,
            f"Expected Gate-2 trip cap in gates.mjs to be 3, got {code_cap}",
        )

        # SKILL.md (both Gate 2 Exit and Section 5)
        skill_txt = SKILL_MD.read_text(encoding="utf-8")
        m_skill = re.search(r"Hard caps:\s*\*\*(\d+)\*\*\s*Gate-2 test rounds", skill_txt)
        self.assertIsNotNone(m_skill, "Expected Gate-2 hard cap in SKILL.md Section 5")
        self.assertEqual(int(m_skill.group(1)), code_cap, "SKILL.md Section 5 disagrees")
        m_skill_g2 = re.search(r"### Gate 2[\s\S]*?Limit:\s*(\d+)\s+change rounds", skill_txt)
        self.assertIsNotNone(m_skill_g2, "Expected Gate-2 Exit limit in SKILL.md")
        self.assertEqual(int(m_skill_g2.group(1)), code_cap, "SKILL.md Gate 2 Exit disagrees")

        # review-loops-and-red-flags.md
        loops_txt = REVIEW_LOOPS_MD.read_text(encoding="utf-8")
        m_loops = re.search(r"Hard caps:\s*\*\*(\d+)\*\*\s*Gate-2 test rounds", loops_txt)
        self.assertIsNotNone(m_loops, "Expected Gate-2 hard cap in review-loops-and-red-flags.md")
        self.assertEqual(int(m_loops.group(1)), code_cap, "review-loops-and-red-flags.md disagrees")

        # gates-1-to-4.md
        g14_txt = GATES_1_TO_4_MD.read_text(encoding="utf-8")
        m_g14 = re.search(r"hard cap:\s*(\d+)\s+change rounds", g14_txt)
        self.assertIsNotNone(m_g14, "Expected Gate-2 hard cap in gates-1-to-4.md")
        self.assertEqual(int(m_g14.group(1)), code_cap, "gates-1-to-4.md disagrees")

        # role-test-reviewer.md
        test_rev_txt = ROLE_TEST_REV_MD.read_text(encoding="utf-8")
        m_rev = re.search(r"Max\s+(\d+)\s+Change\s+Rounds", test_rev_txt)
        self.assertIsNotNone(m_rev, "Expected Max N Change Rounds in role-test-reviewer.md")
        self.assertEqual(int(m_rev.group(1)), code_cap, "role-test-reviewer.md disagrees")
        self.assertNotIn("Round 1/2", test_rev_txt)
        self.assertIn(f"/{code_cap}", test_rev_txt)

        # docs/PRD.md line 147
        prd_txt = PRD_MD.read_text(encoding="utf-8")
        m_prd = re.search(r"Stop after\s+(\d+)\s+rounds of test review", prd_txt)
        self.assertIsNotNone(m_prd, "Expected Gate-2 round limit in docs/PRD.md")
        self.assertEqual(int(m_prd.group(1)), code_cap, "docs/PRD.md disagrees")

        # Board UI files: helpers.js, drawer.js, pipeline.js
        helpers_src = HELPERS_JS.read_text(encoding="utf-8")
        drawer_src = DRAWER_JS.read_text(encoding="utf-8")
        pipeline_src = PIPELINE_JS.read_text(encoding="utf-8")

        helpers_cap = _resolve_ui_cap(
            helpers_src,
            helpers_src,
            r"within a (?:\$\{)?([A-Za-z_][A-Za-z0-9_]*|\d+)\}?-round circuit-breaker cap",
            "helpers.js",
        )
        self.assertEqual(helpers_cap, code_cap, "helpers.js Gate-2 cap disagrees")

        drawer_tip_cap = _resolve_ui_cap(
            drawer_src,
            helpers_src,
            r"max (?:\$\{)?([A-Za-z_][A-Za-z0-9_]*|\d+)\}? Gate-2 red-test rounds",
            "drawer.js tooltip",
        )
        self.assertEqual(drawer_tip_cap, code_cap, "drawer.js tooltip Gate-2 cap disagrees")

        drawer_disp_cap = _resolve_ui_cap(
            drawer_src,
            helpers_src,
            r"Tests \$\{t\.loopGuard\.testChangesRounds\}/"
            r"(?:\$\{t\.loopGuard\.testChangesCap \|\| )?([A-Za-z_][A-Za-z0-9_]*|\d+)\}?",
            "drawer.js display",
        )
        self.assertEqual(drawer_disp_cap, code_cap, "drawer.js display Gate-2 cap disagrees")

        pipeline_cap = _resolve_ui_cap(
            pipeline_src,
            helpers_src,
            r"Gate 2 Red-Test rounds: \$\{lg\.testChangesRounds\}/"
            r"(?:\$\{lg\.testChangesCap \|\| )?([A-Za-z_][A-Za-z0-9_]*|\d+)\}?",
            "pipeline.js tooltip",
        )
        self.assertEqual(pipeline_cap, code_cap, "pipeline.js Gate-2 cap disagrees")

        # README.md and docs/architecture.html (Round 1 B3)
        readme_txt = README_MD.read_text(encoding="utf-8")
        m_readme = re.search(
            r"Review rounds are limited:\s*(one|two|three|four|five|\d+)\s+rounds on the tests",
            readme_txt,
            re.I,
        )
        self.assertIsNotNone(m_readme, "Expected Gate-2 round limit in README.md")
        raw_readme = m_readme.group(1).lower()
        readme_cap = int(raw_readme) if raw_readme.isdigit() else WORD_TO_INT[raw_readme]
        self.assertEqual(readme_cap, code_cap, "README.md Gate-2 cap disagrees")

        arch_txt = ARCH_HTML.read_text(encoding="utf-8")
        m_arch_svg = re.search(
            r"GATE 2[\s\S]{0,400}?Max\s+(\d+)\s+rounds",
            arch_txt,
        )
        self.assertIsNotNone(
            m_arch_svg,
            "Expected Gate-2 SVG Max N rounds in docs/architecture.html",
        )
        self.assertEqual(int(m_arch_svg.group(1)), code_cap, "architecture.html SVG disagrees")

        m_arch_detail = re.search(
            r"Cross-Family Test Reviewer\s*·\s*Max\s+(\d+)\s+Rounds",
            arch_txt,
        )
        self.assertIsNotNone(
            m_arch_detail,
            "Expected Cross-Family Test Reviewer · Max N Rounds in docs/architecture.html",
        )
        self.assertEqual(
            int(m_arch_detail.group(1)),
            code_cap,
            "architecture.html gate-2 detail disagrees",
        )

    def test_review_loops_doc_covers_auto_extension_triggers_and_four_part_escalation(self) -> None:
        loops_txt = REVIEW_LOOPS_MD.read_text(encoding="utf-8")
        test_rev_txt = ROLE_TEST_REV_MD.read_text(encoding="utf-8")
        adv_rev_txt = ROLE_ADV_REV_MD.read_text(encoding="utf-8")

        # 1. Bounded auto-extension + immediate escalation triggers section
        ext_match = re.search(
            r"(?ms)^##[^\n]*(?:Bounded Extension|Auto-Extension|Escalation Triggers)"
            r"[^\n]*\n(.*?)(?=^## |\Z)",
            loops_txt,
        )
        self.assertIsNotNone(
            ext_match,
            "review-loops-and-red-flags.md must have a section on bounded extension & triggers",
        )
        ext_sec = ext_match.group(1)
        self.assertRegex(ext_sec, r"(?i)1\s+bounded|single\s+bounded|one\s+bounded")
        self.assertRegex(ext_sec, r"(?i)converg")
        self.assertRegex(ext_sec, r"(?i)hard ceiling")
        for trigger in ("SPEC", "PLAN", "REVIEW_CONFLICT"):
            self.assertIn(trigger, ext_sec, f"Bounded-extension section must name {trigger}")
        self.assertRegex(ext_sec, r"(?i)same defect[^\n]*(?:2|two)\s*(?:or\s+more|\+)\s*rounds?")
        self.assertRegex(ext_sec, r"(?i)extension[^\n]*(?:used up|exhausted)")

        # 2. Structured four-part escalation brief section + nit-advance prohibition
        esc_match = re.search(
            r"(?ms)^##[^\n]*(?:Structured|Escalation Brief|NEEDS_DECISION)[^\n]*\n(.*?)(?=^## |\Z)",
            loops_txt,
        )
        self.assertIsNotNone(
            esc_match,
            "review-loops-and-red-flags.md must have a section on the four-part escalation brief",
        )
        esc_sec = esc_match.group(1)
        for section in ("Summary:", "Remaining blocker:", "Options:", "Recommendation:"):
            self.assertIn(section, esc_sec, f"Escalation brief section missing {section}")
        self.assertRegex(
            esc_sec,
            r"(?i)(?:never|do not|forbid\w*)[^\n]*(?:advance|log)[^\n]*nit",
        )
        for origin in ("CODE_BUG", "WEAK_TESTS", "SPEC"):
            self.assertIn(origin, esc_sec, f"Nit-advance prohibition must name {origin}")

        # 3. Role docs match the extension & trigger rules
        self.assertRegex(
            test_rev_txt,
            r"(?i)(?:bounded|converg)[^\n]*(?:extension|round\s*3)|round\s*3[^\n]*(?:converg|extension)",
        )
        adv_loop_sec = re.search(
            r"(?ms)Hard Loop Cap.*?(?=^\d+\.\s|\n## |\Z)",
            adv_rev_txt,
        )
        self.assertIsNotNone(
            adv_loop_sec,
            "Expected Hard Loop Cap item in role-adversarial-reviewer.md",
        )
        adv_sec = adv_loop_sec.group(0)
        self.assertIn("REVIEW_CONFLICT", adv_sec)
        self.assertIn("SPEC", adv_sec)
        self.assertIn("PLAN", adv_sec)
        self.assertRegex(adv_sec, r"(?i)repeat[^\n]*(?:2|two)|bounded[^\n]*extension")

    def test_docs_agree_on_loop_caps_bounded_extension_and_worktree_cleanup(self) -> None:
        loops_txt = REVIEW_LOOPS_MD.read_text(encoding="utf-8")
        readme_txt = README_MD.read_text(encoding="utf-8")
        prd_txt = PRD_MD.read_text(encoding="utf-8")
        tdd_txt = TDD_MD.read_text(encoding="utf-8")
        gate6_txt = GATE_6_MD.read_text(encoding="utf-8")

        # Parse canonical 3/3/2 caps and 1-pass extension from review-loops-and-red-flags.md.
        m_caps = re.search(
            r"Hard caps:\s*\*\*(\d+)\*\*\s*Gate-2 test rounds(?:\s*\([^)\n]*\))?,\s*"
            r"\*\*(\d+)\*\*\s*Draft Gate-4 rounds,\s*\*\*(\d+)\*\*\s*post-Ready bounces",
            loops_txt,
        )
        self.assertIsNotNone(m_caps, "Expected 3/3/2 hard caps in review-loops-and-red-flags.md")
        g2_cap, g4_cap, bounce_cap = (int(m_caps.group(i)) for i in (1, 2, 3))
        self.assertEqual((g2_cap, g4_cap, bounce_cap), (3, 3, 2))
        self.assertRegex(loops_txt, r"(?i)\*\*1\s+bounded\s+extension\s+pass\*\*")

        def _num(tok: str) -> int:
            low = tok.lower()
            return int(low) if low.isdigit() else WORD_TO_INT[low]

        # README.md: same paragraph states 3/3/2 caps + converging 1-pass extension.
        with self.subTest(doc="README.md"):
            m_para = re.search(r"(?m)^Agents are not left to loop.*$", readme_txt)
            self.assertIsNotNone(m_para, "Expected review-round limit paragraph in README.md")
            para = m_para.group(0)
            self.assertNotIn(
                "three on the draft, and two after",
                para,
                "README.md still has stale draft cap wording without bounded extension",
            )
            m_r = re.search(
                r"(one|two|three|\d+)\s+rounds on the tests[^.\n]*"
                r"(one|two|three|\d+)\s+on the draft[^.\n]*"
                r"(one|two|three|\d+)\s+after a pull request is marked ready",
                para,
                re.I,
            )
            self.assertIsNotNone(
                m_r, f"README.md cap summary missing expected 3/3/2 clauses: {para}"
            )
            self.assertEqual(
                (_num(m_r.group(1)), _num(m_r.group(2)), _num(m_r.group(3))),
                (g2_cap, g4_cap, bounce_cap),
            )
            self.assertRegex(para, r"(?i)(?:one|1)\s+(?:extra|bounded)\s+(?:pass|extension)")
            self.assertRegex(para, r"(?i)converg")

        # docs/PRD.md: FR-10 table row states 3/3/2 caps + bounded 1-pass converging extension.
        with self.subTest(doc="docs/PRD.md"):
            m_fr10 = re.search(r"(?m)^\|\s*FR-10\s*\|.*$", prd_txt)
            self.assertIsNotNone(m_fr10, "Expected FR-10 row in docs/PRD.md")
            fr10 = m_fr10.group(0)
            m_p = re.search(
                r"Stop after\s+(\d+)\s+rounds of test review[^|\n]*"
                r"(\d+)\s+rounds of code review on a draft[^|\n]*"
                r"(\d+)\s+bounces after ready",
                fr10,
                re.I,
            )
            self.assertIsNotNone(m_p, f"FR-10 row missing expected 3/3/2 caps: {fr10}")
            self.assertEqual(
                (int(m_p.group(1)), int(m_p.group(2)), int(m_p.group(3))),
                (g2_cap, g4_cap, bounce_cap),
            )
            self.assertRegex(fr10, r"(?i)(?:1|one)\s+bounded\s+(?:extension|pass)")
            self.assertRegex(fr10, r"(?i)converg")

        # docs/TDD.md: section 4.1 paragraph states 3/3/2 caps + bounded 1-pass extension.
        with self.subTest(doc="docs/TDD.md#caps"):
            m_tdd_caps = re.search(r"(?m)^.*test-review rounds.*$", tdd_txt)
            self.assertIsNotNone(m_tdd_caps, "Expected review loop cap summary in docs/TDD.md")
            tdd_caps_para = m_tdd_caps.group(0)
            m_t = re.search(
                r"(\d+)\s+test-review rounds[^.\n]*"
                r"(\d+)\s+(?:Draft\s+Gate-4|adversarial-review)\s+rounds[^.\n]*"
                r"(\d+)\s+post-Ready bounces",
                tdd_caps_para,
                re.I,
            )
            self.assertIsNotNone(
                m_t, f"docs/TDD.md cap summary missing 3/3/2 clauses: {tdd_caps_para}"
            )
            self.assertEqual(
                (int(m_t.group(1)), int(m_t.group(2)), int(m_t.group(3))),
                (g2_cap, g4_cap, bounce_cap),
            )
            self.assertRegex(tdd_caps_para, r"(?i)(?:1|one)\s+bounded\s+(?:extension|pass)")
            self.assertRegex(tdd_caps_para, r"(?i)converg")

        # Worktree cleanup docs: anchored to the --prune-merged paragraph in both docs.
        delete_ignored_re = r"(?i)(?<!worktree )\b(?:deletes?|removes?)\b[^.\n]*\.gitignore`?d"
        with self.subTest(worktree_doc="docs/TDD.md"):
            m_wt = re.search(r"(?m)^`--prune-merged`.*$", tdd_txt)
            self.assertIsNotNone(m_wt, "Expected `--prune-merged` paragraph in docs/TDD.md")
            wt_para = m_wt.group(0)
            self.assertIn("git worktree remove", wt_para)
            self.assertRegex(wt_para, delete_ignored_re)
            self.assertRegex(wt_para, r"(?<!\w)`?\.env`?(?!\w)")

        with self.subTest(worktree_doc="gate-6-after-merge.md"):
            m_g6 = re.search(r"(?m)^1\.\s+.*--prune-merged.*$", gate6_txt)
            self.assertIsNotNone(
                m_g6, "Expected step 1 with `--prune-merged` in gate-6-after-merge.md"
            )
            g6_para = m_g6.group(0)
            self.assertIn("git worktree remove", g6_para)
            self.assertRegex(g6_para, delete_ignored_re)
            self.assertRegex(g6_para, r"(?<!\w)`?\.env`?(?!\w)")
