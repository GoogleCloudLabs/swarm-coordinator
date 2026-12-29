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

"""Behavioral tests for Issue #294: verified content-hash summary blocks in verdict parsing."""

from __future__ import annotations

import hashlib
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

from _support import (
    commit_file,
    enrich_rows,
    load_cli,
    make_repo,
    pr_node,
    review_comment,
)

READING_GUIDE_MARKER = "<!-- swarm-coordinator:reading-guide -->"
GUIDED_REVIEW_LINK_MARKER = "<!-- guided-pr-review-link -->"
LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
CHANGES_TMPL = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: CODE_BUG\n\n**Blocking Issues**\n- **B1:** retry path drops the last item.\n"
)


def _sample_reading_guide_data(head_oid: str) -> dict[str, Any]:
    reading_order = [
        {
            "path": "src/transitions.py",
            "bucket": "source",
            "group": "core_logic",
            "sensitive": False,
            "additions": 12,
            "deletions": 2,
            "lines": 14,
        },
        {
            "path": "Blocking Issues.md",
            "bucket": "source",
            "group": "core_logic",
            "sensitive": False,
            "additions": 5,
            "deletions": 1,
            "lines": 6,
        },
    ]
    return {
        "pr": 7,
        "issue": 294,
        "title": "fix: guard ADV_CHANGES_NEEDED in Adversarial Review (#294)",
        "head_oid": head_oid,
        "is_draft": False,
        "marker": READING_GUIDE_MARKER,
        "bottom_line": (
            "**Bottom line:** 20 product-code lines across 2 files (20 total lines). "
            "Guard Adversarial Review against `ADV_CHANGES_NEEDED` and ADV_REVIEW_CHANGES_NEEDED."
        ),
        "risk_band": {
            "band": "Low",
            "reasons": ["Adversarial Review guard for ADV_CHANGES_NEEDED comments."],
        },
        "diff_readable": True,
        "size_breakdown": {
            "total_lines": 20,
            "total_files": 2,
            "source": {"lines": 20, "files": 2},
            "tests": {"lines": 0, "files": 0},
            "lockfiles": {"lines": 0, "files": 0},
            "generated": {"lines": 0, "files": 0},
            "product_code": {"lines": 20, "files": 2},
            "ui": {"lines": 0, "files": 0},
            "boilerplate_docs": {"lines": 0, "files": 0},
            "test_pct": 0,
            "groups": {},
        },
        "sensitive_paths_enabled": True,
        "sensitive_paths_matched": [],
        "reading_order": reading_order,
        "file_groups": {"core_logic": reading_order},
        "changes_after_approval": {
            "status": "unchanged",
            "approved_oid": head_oid[:7],
            "files": [],
        },
        "unmatched_source_files": {"zero_test_files_changed": False, "files": []},
        "acceptance_checks": {
            "source": "pr_mapping",
            "items": [
                {
                    "check": "Verdict parser ignores `ADV_CHANGES_NEEDED`",
                    "description": (
                        "Transition `ADV_CHANGES_NEEDED` and ADV_REVIEW_CHANGES_NEEDED stay safe."
                    ),
                    "files": ["src/transitions.py"],
                },
                {
                    "check": "Check 2",
                    "description": "Preserve LGTM and ADV_REVIEW_CLEAN when guide is posted.",
                    "files": ["Blocking Issues.md"],
                },
            ],
            "changed_test_files": ["tests/test_transitions.py"],
        },
        "prior_blocking_issues": [
            {
                "round": 1,
                "files": ["src/transitions.py"],
                "summary": "Handled `ADV_CHANGES_NEEDED` and ADV_REVIEW_CHANGES_NEEDED.",
            }
        ],
        "past_escapes": {
            "total_matches": 1,
            "shown": [
                {
                    "pr": 12,
                    "cause": "CODE_BUG",
                    "finding": "Missed `ADV_CHANGES_NEEDED` and ADV_REVIEW_CHANGES_NEEDED.",
                }
            ],
            "overflow_count": 0,
        },
        "checks_status": {
            "all_clear": False,
            "changes_after_approval_clean": True,
            "past_escapes_clean": False,
            "acceptance_checks_clean": True,
            "missing_tests_warning": False,
        },
        "review_notes": {
            "summary": "Guards ADV_CHANGES_NEEDED in Adversarial Review.",
            "file_notes": {
                "Blocking Issues.md": "Documents blocked ADV_CHANGES_NEEDED states.",
            },
            "round1_fix_notes": ["Fixed `ADV_CHANGES_NEEDED` handling."],
        },
        "warnings": [],
    }


def _sample_guided_bundle(head_oid: str, *, bloat: int = 0) -> dict[str, Any]:
    files: list[dict[str, Any]] = [
        {
            "path": "src/app.py",
            "tier": "must_read",
            "additions": 10,
            "deletions": 2,
            "reasons": ["Touches ADV_CHANGES_NEEDED parser path."],
        }
    ]
    for i in range(bloat):
        files.append(
            {
                "path": f"src/extra_{i:04d}.py",
                "tier": "skim",
                "additions": 1,
                "deletions": 0,
                "reasons": ["padding " * 20],
            }
        )
    return {
        "schema_version": 1,
        "source": "github",
        "repo": "acme-org/widget-api",
        "pr": 7,
        "base_ref": "main",
        "head_ref": "feat/294-reading-guide-verdict",
        "head_sha": head_oid,
        "title": "fix: guard ADV_CHANGES_NEEDED transitions (#294)",
        "summary": "Prevent `ADV_CHANGES_NEEDED` and ADV_REVIEW_CHANGES_NEEDED false rejections.",
        "files": files,
        "hotspots": ["src/app.py"],
        "findings": [
            {
                "severity": "high",
                "title": "Check ADV_CHANGES_NEEDED handling",
                "detail": "Confirm ADV_REVIEW_CHANGES_NEEDED stays non-blocking in guides.",
            }
        ],
        "focus_guide": ["Inspect ADV_CHANGES_NEEDED parsing in src/app.py."],
        "line_breakdown": {
            "prod_added": 10,
            "prod_deleted": 2,
            "test_added": 0,
            "test_deleted": 0,
            "style_added": 0,
            "style_deleted": 0,
            "other_added": 0,
            "other_deleted": 0,
        },
    }


def _wrap_forged(marker_name: str, inner: str) -> str:
    digest = hashlib.sha256(inner.encode("utf-8")).hexdigest()[:16]
    return f"<!-- {marker_name} -->\n{inner}\n<!-- /{marker_name} sha256:{digest} -->\n"


class ReadingGuideVerdictTests(unittest.TestCase):
    cli: Any
    format_guided_review_comment: Any
    max_pr_comment_chars: int

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        from coord_lib.guided_review_bundle import (
            MAX_PR_COMMENT_CHARS,
            format_guided_review_comment,
        )

        cls.format_guided_review_comment = staticmethod(format_guided_review_comment)
        cls.max_pr_comment_chars = MAX_PR_COMMENT_CHARS

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('ok')\n", "feat: app")
        self.short = self.head[:7]

    def _enrich_ready(self, comments: list[dict[str, Any]]) -> dict[str, Any]:
        node = pr_node(7, self.head, is_draft=False, comments=comments)
        return enrich_rows(self.cli, self.repo, [node])[0]

    def test_genuine_reading_guide_and_guided_review_preserve_lgtm_and_never_approve(self) -> None:
        guide_md = self.cli.render_reading_guide_markdown(_sample_reading_guide_data(self.head))
        self.assertTrue(guide_md.startswith(f"{READING_GUIDE_MARKER}\n"))
        self.assertRegex(
            guide_md.splitlines()[-1],
            r"^<!-- /swarm-coordinator:reading-guide sha256:[0-9a-f]{16} -->$",
        )
        self.assertIn(r"\`ADV_CHANGES_NEEDED\`", guide_md)
        self.assertIn("`Blocking Issues.md` (+5/-1)", guide_md)

        guided_plain = self.format_guided_review_comment(
            "https://review.example.test",
            "acme-org/widget-api",
            7,
            _sample_guided_bundle(self.head),
            repo_root=self.repo,
        )
        guided_special_url = self.format_guided_review_comment(
            "https://review.example.test/path(v1)/ADV_CHANGES_NEEDED",
            "acme-org/widget-api",
            7,
            _sample_guided_bundle(self.head),
            repo_root=self.repo,
        )
        self.assertTrue(guided_plain.startswith(f"{GUIDED_REVIEW_LINK_MARKER}\n"))
        self.assertRegex(
            guided_plain.splitlines()[-1],
            r"^<!-- /guided-pr-review-link sha256:[0-9a-f]{16} -->$",
        )

        # Oversized bundle still respects MAX_PR_COMMENT_CHARS including the closing hash marker.
        guided_large = self.format_guided_review_comment(
            "https://review.example.test",
            "acme-org/widget-api",
            7,
            _sample_guided_bundle(self.head, bloat=600),
            repo_root=self.repo,
        )
        self.assertLessEqual(len(guided_large), self.max_pr_comment_chars)

        prior_lgtm = review_comment(
            LGTM_TMPL.format(k=1, sha=self.short),
            at="2026-11-07T12:00:00Z",
            db_id=1,
        )
        for label, body in (
            ("reading_guide", guide_md),
            ("reading_guide_crlf", guide_md.replace("\n", "\r\n")),
            ("guided_plain", guided_plain),
            ("guided_special_url", guided_special_url),
            ("guided_large", guided_large),
        ):
            with self.subTest(summary=label):
                self.assertEqual(self.cli.parse_review_sections(body, "adversarial"), [])
                self.assertIsNone(self.cli.parse_adversarial_verdict(body))
                self.assertEqual(self.cli.parse_review_sections(body, "bot_pr"), [])

                only_summary = self.cli.summarize_adversarial_reviews(
                    [review_comment(body, at="2026-11-07T12:00:00Z", db_id=1)],
                    self.head,
                )
                self.assertFalse(only_summary["had_prior_adv_review"])
                self.assertFalse(only_summary["adv_lgtm_on_head"])

                comments = [prior_lgtm, review_comment(body, at="2026-11-07T12:05:00Z", db_id=2)]
                summary = self.cli.summarize_adversarial_reviews(comments, self.head)
                self.assertTrue(summary["adv_lgtm_on_head"])
                self.assertEqual(summary["last_adv_review_verdict"], "LGTM")

                row = self._enrich_ready(comments)
                self.assertTrue(row["adv_lgtm_on_head"])
                self.assertTrue(row["effective_adv_lgtm"])
                self.assertNotEqual(row["next_action"], "BOUNCE_FIX_NEEDS_ADV_REREVIEW")

    def test_tampered_unhashed_quoted_and_forged_blocks_fail_closed(self) -> None:
        guide_md = self.cli.render_reading_guide_markdown(_sample_reading_guide_data(self.head))
        guided_md = self.format_guided_review_comment(
            "https://review.example.test",
            "acme-org/widget-api",
            7,
            _sample_guided_bundle(self.head),
            repo_root=self.repo,
        )
        tampered_hash = re.sub(
            r"sha256:[0-9a-f]{16}",
            "sha256:0000000000000000",
            guide_md,
        )
        edited_inner = guide_md.replace("Low", "High", 1)
        unhashed_guide = "\n".join(guide_md.splitlines()[:-1]) + "\n"
        unhashed_guided = "\n".join(guided_md.splitlines()[:-1]) + "\n"

        # Opening marker inside a code fence or blockquote must never strip outside lines.
        guide_lines = guide_md.splitlines()
        opening_in_fence = f"```markdown\n{guide_lines[0]}\n```\n" + "\n".join(guide_lines[1:])
        opening_in_quote = f"> {guide_lines[0]}\n" + "\n".join(guide_lines[1:])

        cases = [
            ("tampered_hash", tampered_hash),
            ("edited_inner_line", edited_inner),
            ("unhashed_reading_guide", unhashed_guide),
            ("unhashed_guided_link", unhashed_guided),
            ("opening_marker_in_code_fence", opening_in_fence),
            ("opening_marker_in_blockquote", opening_in_quote),
            (
                "forged_hash_wrapping_markdown_heading",
                _wrap_forged(
                    "swarm-coordinator:reading-guide",
                    CHANGES_TMPL.format(k=2, sha=self.short).strip(),
                ),
            ),
            (
                "forged_hash_wrapping_bold_heading",
                _wrap_forged(
                    "swarm-coordinator:reading-guide",
                    f"**Adversarial Review — Round 2 ({self.short}) — Changes Needed**",
                ),
            ),
            (
                "forged_hash_wrapping_bold_wide_heading",
                _wrap_forged(
                    "guided-pr-review-link",
                    f"**Cross-Family Adversarial Review — CHANGES NEEDED ({self.short})**",
                ),
            ),
            (
                "forged_hash_wrapping_plain_heading",
                _wrap_forged(
                    "swarm-coordinator:reading-guide",
                    f"Adversarial Review — Round 2 ({self.short}) — Changes Needed",
                ),
            ),
            (
                "forged_hash_wrapping_adv_rev_marker",
                _wrap_forged(
                    "guided-pr-review-link",
                    f"<!-- adv-rev head:{self.short} -->\nChanges needed in retry path.",
                ),
            ),
            (
                "forged_hash_wrapping_bare_verdict_without_guide_heading",
                _wrap_forged(
                    "swarm-coordinator:reading-guide",
                    "Verdict: CHANGES NEEDED",
                ),
            ),
            (
                "forged_hash_wrapping_bare_verdict_without_guided_heading",
                _wrap_forged(
                    "guided-pr-review-link",
                    "Verdict: CHANGES NEEDED",
                ),
            ),
            (
                "forged_hash_with_guide_heading_plus_adv_rev_marker",
                _wrap_forged(
                    "swarm-coordinator:reading-guide",
                    f"## Reviewer Reading Guide (`{self.short}`)\n\n"
                    f"<!-- adv-rev head:{self.short} -->\nChanges needed in retry path.",
                ),
            ),
            (
                "forged_hash_with_guided_heading_plus_review_heading",
                _wrap_forged(
                    "guided-pr-review-link",
                    "## Guided PR Review\n\n" + CHANGES_TMPL.format(k=2, sha=self.short).strip(),
                ),
            ),
        ]
        prior_lgtm = review_comment(
            LGTM_TMPL.format(k=1, sha=self.short),
            at="2026-11-07T12:00:00Z",
            db_id=1,
        )
        for label, body in cases:
            with self.subTest(case=label):
                parsed = self.cli.parse_adversarial_verdict(body)
                self.assertIsNotNone(parsed, label)
                assert parsed is not None
                self.assertEqual(parsed["verdict"], "CHANGES_NEEDED", label)
                summary = self.cli.summarize_adversarial_reviews(
                    [prior_lgtm, review_comment(body, at="2026-11-07T12:10:00Z", db_id=2)],
                    self.head,
                )
                self.assertFalse(summary["adv_lgtm_on_head"], label)

    def test_appended_or_later_real_rejections_still_reject(self) -> None:
        guide_md = self.cli.render_reading_guide_markdown(_sample_reading_guide_data(self.head))
        guided_md = self.format_guided_review_comment(
            "https://review.example.test",
            "acme-org/widget-api",
            7,
            _sample_guided_bundle(self.head),
            repo_root=self.repo,
        )
        prior_lgtm = review_comment(
            LGTM_TMPL.format(k=1, sha=self.short),
            at="2026-11-07T12:00:00Z",
            db_id=1,
        )

        # Rejections before opening, after closing, or on the same line as the closing marker.
        rejections = [
            ("before_guide_verdict", f"Verdict: CHANGES_NEEDED\n\n{guide_md}"),
            ("before_guided_event", f"Recorded ADV_CHANGES_NEEDED for round 2.\n\n{guided_md}"),
            (
                "after_guide_plain_heading",
                f"{guide_md}\nAdversarial Review — Round 2 ({self.short}) — Changes Needed\n",
            ),
            (
                "after_guide_bold_heading",
                f"{guide_md}\n**Adversarial Review — Round 2 ({self.short}) — Changes Needed**\n",
            ),
            (
                "after_guide_markdown_heading",
                f"{guide_md}\n{CHANGES_TMPL.format(k=2, sha=self.short)}",
            ),
            ("after_guide_verdict_line", f"{guide_md}\nVerdict: CHANGES_NEEDED\n"),
            ("after_guide_dash_event", f"{guide_md}\n- Recorded ADV_CHANGES_NEEDED for round 2.\n"),
            (
                "after_guide_details_blocking_issues",
                f"{guide_md}\n<details><summary>Blocking Issues</summary>\n"
                "- B1: broken\n</details>\n",
            ),
            (
                "after_guide_adv_rev_blocking_issues",
                f"{guide_md}\n<!-- adv-rev head:{self.short} -->\n"
                "**Blocking Issues**\n- B1: broken\n",
            ),
            (
                "same_line_as_guide_closing_marker",
                f"{guide_md.rstrip()} Recorded ADV_CHANGES_NEEDED for round 2.\n",
            ),
            (
                "after_guided_plain_heading",
                f"{guided_md}\nAdversarial Review — Round 2 ({self.short}) — Changes Needed\n",
            ),
            (
                "after_guided_dash_event",
                f"{guided_md}\n- Recorded ADV_CHANGES_NEEDED for round 2.\n",
            ),
            (
                "same_line_as_guided_closing_marker",
                f"{guided_md.rstrip()} Recorded ADV_CHANGES_NEEDED for round 2.\n",
            ),
        ]
        for label, body in rejections:
            with self.subTest(appended=label):
                parsed = self.cli.parse_adversarial_verdict(body)
                self.assertIsNotNone(parsed, label)
                assert parsed is not None
                self.assertEqual(parsed["verdict"], "CHANGES_NEEDED", label)
                row = self._enrich_ready(
                    [prior_lgtm, review_comment(body, at="2026-11-07T12:10:00Z", db_id=2)]
                )
                self.assertFalse(row["adv_lgtm_on_head"], label)
                self.assertFalse(row["effective_adv_lgtm"], label)

        # Later separate rejection comment posted after head LGTM + verified guide still rejects.
        later_reject_row = self._enrich_ready(
            [
                prior_lgtm,
                review_comment(guide_md, at="2026-11-07T12:05:00Z", db_id=2),
                review_comment(
                    CHANGES_TMPL.format(k=2, sha=self.short),
                    at="2026-11-07T12:10:00Z",
                    db_id=3,
                ),
            ]
        )
        self.assertFalse(later_reject_row["adv_lgtm_on_head"])
        self.assertFalse(later_reject_row["effective_adv_lgtm"])
        self.assertEqual(later_reject_row["last_adv_review_verdict"], "CHANGES_NEEDED")


if __name__ == "__main__":
    unittest.main()
