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

"""Review comment shapes: a rejection is easy to recognise, an approval is hard.

`tests/fixtures/review_comment_shapes.json` lists made-up comment shapes and how each
must be read. The release check is the count at the end: no shape that is not an approval
may read as one, and no rejection may be missed.
"""

from __future__ import annotations

import json
import unittest
from typing import Any

from _support import REPO_ROOT, load_cli, review_comment

FIXTURE = REPO_ROOT / "tests" / "fixtures" / "review_comment_shapes.json"
SKILL_MD = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
REVIEWER_ROLE = REPO_ROOT / "skills" / "coordinator" / "references" / "role-adversarial-reviewer.md"
BOARD_MAIN = REPO_ROOT / "sidecars" / "board" / "main.mjs"

A = "abc1234"
B = "def5678"
HEAD = A + "0" * 33
TITLE = "### Adversarial Review"
APPROVAL = f"{TITLE} — Round 1 (`{A}`) — LGTM\n\nVerified all checks."


def _comments(bodies: list[str]) -> list[dict]:
    return [
        review_comment(body, at=f"2026-11-07T10:{minute:02d}:00Z", db_id=minute + 1)
        for minute, body in enumerate(bodies)
    ]


class _ParserCase(unittest.TestCase):
    """Shared helpers. Holds no tests of its own."""

    cli: Any
    doc: dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        cls.doc = json.loads(FIXTURE.read_text(encoding="utf-8"))

    def _read(self, body: str) -> tuple[str, str | None]:
        """(verdict or NOT_A_REVIEW, the one commit an approval names or None)."""
        parsed = self.cli.parse_adversarial_verdict(body)
        if parsed is None:
            return "NOT_A_REVIEW", None
        shas = parsed["shas"]
        return parsed["verdict"], (shas[0] if len(shas) == 1 else None)

    def _approved(self, bodies: list[str], head: str = HEAD) -> bool:
        summary = self.cli.summarize_adversarial_reviews(_comments(bodies), head)
        return bool(summary["adv_lgtm_on_head"])


class ShapeFixtureTests(_ParserCase):
    def test_every_shape_reads_as_expected(self) -> None:
        for shape in self.doc["shapes"]:
            with self.subTest(group=shape["group"], name=shape["name"]):
                verdict, commit = self._read(shape["body"])
                self.assertEqual(verdict, shape["expect"])
                if shape["expect"] == "LGTM":
                    self.assertEqual(commit, shape["commit"])

    def test_no_false_approvals_and_no_missed_rejections(self) -> None:
        false_approvals = []
        missed_rejections = []
        for shape in self.doc["shapes"]:
            verdict, _ = self._read(shape["body"])
            label = f"{shape['group']}: {shape['name']}"
            if verdict == "LGTM" and shape["expect"] != "LGTM":
                false_approvals.append(label)
            if shape["expect"] == "CHANGES_NEEDED" and verdict != "CHANGES_NEEDED":
                missed_rejections.append(label)
        self.assertEqual(false_approvals, [], "shapes read as approvals that are not")
        self.assertEqual(missed_rejections, [], "rejections that were not seen")

    def test_every_thread_ends_as_expected(self) -> None:
        for thread in self.doc["threads"]:
            with self.subTest(name=thread["name"]):
                self.assertEqual(
                    self._approved(thread["comments"], self.doc["head"]), thread["approved"]
                )

    def test_the_file_covers_every_kind_of_result(self) -> None:
        expects = {shape["expect"] for shape in self.doc["shapes"]}
        self.assertEqual(expects, {"LGTM", "CHANGES_NEEDED", "UNCLEAR", "NOT_A_REVIEW"})
        groups = {shape["group"] for shape in self.doc["shapes"]}
        for group in (
            "words inside the review name",
            "verdict line with no review heading",
            "event word with no review heading",
            "clean event word",
            "loop ruling",
            "marker line",
            "still not approvals",
            "verdict line that opens a comment",
            "verdict line from another kind of comment",
            "tail after the commit on a verdict line with no heading",
            "verdict below the first eight lines",
            "blocker sections under other names",
            "verdict under another review's heading",
        ):
            self.assertIn(group, groups)
        self.assertGreaterEqual(len(self.doc["shapes"]), 90)

    def test_every_commit_id_in_the_file_is_made_up(self) -> None:
        text = FIXTURE.read_text(encoding="utf-8")
        ids = set(self.cli._ids_in(text))
        self.assertEqual(ids, {A, B})


class WordsInsideTheReviewNameTests(_ParserCase):
    def test_up_to_three_words_may_sit_inside_the_name(self) -> None:
        for inner, expected in (
            ("", "CHANGES_NEEDED"),
            ("Security ", "CHANGES_NEEDED"),
            ("Design And Code ", "CHANGES_NEEDED"),
            ("input and load test ", "NOT_A_REVIEW"),
        ):
            with self.subTest(inner=inner):
                body = f"### Adversarial {inner}Review ({A}) — Round 1\n**Blocking Issues**\n- B1"
                self.assertEqual(self._read(body)[0], expected)

    def test_the_name_ends_at_the_first_review_word(self) -> None:
        # "not passing review" is outside the name, so it is weighed as title words.
        body = f"### Adversarial Review not passing review (`{A}`) — LGTM"
        self.assertEqual(self._read(body)[0], "UNCLEAR")

    def test_words_inside_the_name_are_held_to_the_plain_word_list(self) -> None:
        self.assertEqual(self._read(f"### Adversarial Security Review (`{A}`) — LGTM"), ("LGTM", A))
        # Other words inside the name: not a review at all, unless the title rejects.
        for inner in ("cannot pass", "failed", "not a"):
            with self.subTest(inner=inner):
                body = f"### Adversarial {inner} review (`{A}`) — LGTM"
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                rejecting = f"### Adversarial {inner} review (`{A}`) — Changes Needed"
                self.assertEqual(self._read(rejecting)[0], "CHANGES_NEEDED")
        below = (
            f"### Adversarial Self-Review notes\nLooks fine to me.\n{TITLE}\nVerdict: LGTM ({A})"
        )
        self.assertEqual(self._read(below), ("LGTM", A))


class RejectionWithNoReviewHeadingTests(_ParserCase):
    SHAPES = (
        f"**Verdict: CHANGES NEEDED** — head {A}\n\nB1: the retry path drops the last item.",
        "Verdict: Changes Requested",
        f"@dev-12 ADV_REVIEW_CHANGES_NEEDED on PR #12 Round 2 ({A}) — see PR comment",
        "Recorded ADV_CHANGES_NEEDED for round 2.",
    )

    def test_each_shape_is_a_rejection(self) -> None:
        for body in self.SHAPES:
            with self.subTest(body=body.splitlines()[0]):
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_an_approval_followed_by_each_shape_is_not_approved(self) -> None:
        self.assertTrue(self._approved([APPROVAL]))
        for body in self.SHAPES:
            with self.subTest(body=body.splitlines()[0]):
                self.assertFalse(self._approved([APPROVAL, body]))

    def test_the_line_that_was_read_is_reported(self) -> None:
        parsed = self.cli.parse_adversarial_verdict(
            "Read the diff twice.\n\n- Verdict: REQUEST CHANGES\n- B1: naming."
        )
        self.assertEqual(parsed["line"], "- Verdict: REQUEST CHANGES")

    def test_a_later_approval_still_wins(self) -> None:
        for body in self.SHAPES:
            with self.subTest(body=body.splitlines()[0]):
                self.assertTrue(self._approved([body, APPROVAL]))

    def test_second_round_approval_that_mentions_the_first_round_event_approves(self) -> None:
        second = (
            f"{TITLE} — Round 2 (`{A}`) — LGTM\n\n"
            f"The round 1 ADV_CHANGES_NEEDED items are fixed on `{A}`.\n"
            "Round 1 asked for changes; nothing is open now."
        )
        self.assertEqual(self._read(second), ("LGTM", A))
        self.assertTrue(self._approved([self.SHAPES[2], second]))

    def test_quoted_text_and_code_are_never_read(self) -> None:
        for body in (
            "> **Verdict: CHANGES NEEDED**\n\nFixed.",
            "> ADV_CHANGES_NEEDED was recorded\n\nFixed.",
            "```\nVerdict: CHANGES NEEDED\nADV_CHANGES_NEEDED\n```\nThose are the words to use.",
            "    Verdict: CHANGES NEEDED\n\nThe indented line above is sample text.",
        ):
            with self.subTest(body=body.splitlines()[0]):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertTrue(self._approved([APPROVAL, body]))

    def test_these_rules_can_never_approve(self) -> None:
        for body in (
            f"Intro.\n\nVerdict: LGTM (`{A}`)",
            f"**Verdict: LGTM** — head {A}",
            f"Verdict: LGTM on {A}",
            f"Intro.\n\nVerdict: ADV_REVIEW_CLEAN on {A}",
            f"ADV_REVIEW_CLEAN on {A}",
            f"@coordinator ADV_REVIEW_CLEAN PR #12 head={A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_a_negated_verdict_line_is_not_a_rejection(self) -> None:
        for body in ("Verdict: no changes needed.", "Verdict: 0 blocking issues, no concerns."):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")

    def test_they_do_not_count_as_review_rounds(self) -> None:
        # The reviewer's hand-off line often stands beside the review comment itself.
        # Counting both would reach the fix-round limit after half the rounds.
        review = f"{TITLE} — Round 1 (`{A}`) — Changes Needed\n- B1"
        handoff = f"@dev-12 ADV_REVIEW_CHANGES_NEEDED on PR #12 Round 1 ({A}) — see PR comment"
        summary = self.cli.summarize_adversarial_reviews(_comments([review, handoff]), HEAD)
        self.assertEqual(summary["adv_review_rounds"], 1)
        self.assertEqual(summary["adv_consecutive_failures"], 1)
        self.assertEqual(summary["head_verdict"], "CHANGES_NEEDED")
        alone = self.cli.summarize_adversarial_reviews(_comments([handoff]), HEAD)
        self.assertTrue(alone["had_prior_adv_review"])
        self.assertEqual(alone["last_adv_review_verdict"], "CHANGES_NEEDED")
        self.assertEqual(alone["adv_review_rounds"], 0)

    def test_they_apply_to_adversarial_reviews_only(self) -> None:
        for body in ("Verdict: CHANGES NEEDED", "Recorded ADV_CHANGES_NEEDED."):
            with self.subTest(body=body):
                self.assertIsNone(self.cli.parse_review_verdict(body, "bot_pr"))


class EventWordApprovalTests(_ParserCase):
    def test_clean_event_word_approves_in_verdict_positions_only(self) -> None:
        for body in (
            f"{TITLE} — Round 2 (`{A}`) — ADV_REVIEW_CLEAN",
            f"{TITLE} — Round 2 (`{A}`)\nVerdict: ADV_REVIEW_CLEAN",
            f"{TITLE} — Round 2 (`{A}`)\n\nADV_REVIEW_CLEAN",
            f"{TITLE} (`{A}`)\nVerdict: LGTM (ADV_REVIEW_CLEAN)",
            f"{TITLE} (`{A}`)\nVerdict: ADV_REVIEW_CLEAN (LGTM)",
            f"{TITLE} — Round 2 — ADV_REVIEW_CLEAN on `{A}`",
            f"{TITLE} — Round 2 (`{A}`) — LGTM\n\nVerdict: ADV_REVIEW_CLEAN",
            f"{TITLE} — Round 2 (`{A}`) — LGTM / ADV_REVIEW_CLEAN",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_clean_event_word_elsewhere_does_not_approve(self) -> None:
        for body, expected in (
            (f"{TITLE} (`{A}`)\nVerdict: not ADV_REVIEW_CLEAN yet", "UNCLEAR"),
            (f"{TITLE} (`{A}`)\nVerdict: ADV_REVIEW_CLEAN once CI is green", "UNCLEAR"),
            (f"{TITLE} (`{A}`)\nVerdict: ADV_REVIEW_CLEANISH", "UNCLEAR"),
            (f"{TITLE} (`{A}`)\nThe ADV_REVIEW_CLEAN transition was recorded.", "UNCLEAR"),
            (f"{TITLE} — pending ADV_REVIEW_CLEAN (`{A}`)", "UNCLEAR"),
            (f"{TITLE} (`{A}`)\nVerdict: Clean", "UNCLEAR"),
            (f"{TITLE} — Round 2 (`{A}`) — Clean", "UNCLEAR"),
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], expected)

    def test_status_comments_that_mention_the_clean_event_are_not_reviews(self) -> None:
        for body in (
            "- Adversarial review passed Round 2 (`ADV_REVIEW_CLEAN` by `adv-rev-12`).",
            f"Adversarial reviewer passed Round 2 (`ADV_REVIEW_CLEAN` on `{A}`).",
            f"- Round 1 adversarial review clean (ADV_REVIEW_CLEAN on {A} by adv-rev-12)",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_the_clean_event_word_is_not_a_bot_assessment_verdict(self) -> None:
        parsed = self.cli.parse_review_verdict(
            f"### Bot PR Assessment (`{A}`)\nVerdict: ADV_REVIEW_CLEAN", "bot_pr"
        )
        self.assertEqual(parsed["verdict"], "UNCLEAR")

    def test_loop_word_beside_the_approval_word(self) -> None:
        for body in (
            f"{TITLE} — Round 3 (`{A}`) — LGTM / LOOP_RESOLVED",
            f"{TITLE} — LOOP_RESOLVED — LGTM ({A})",
            f"{TITLE} — Round 3 (`{A}`) — LGTM (LOOP_RESOLVED)",
            f"{TITLE} — LOOP_RESOLVED (`{A}`) — LGTM",
            f"{TITLE} (`{A}`)\nVerdict: LGTM / LOOP_RESOLVED",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_loop_word_alone_or_with_a_condition_does_not_approve(self) -> None:
        for body in (
            f"{TITLE} — Round 3 (`{A}`) — LOOP_RESOLVED",
            f"{TITLE} (`{A}`)\nVerdict: LOOP_RESOLVED",
            f"{TITLE} (`{A}`) — LGTM / LOOP_RESOLVED once nits are logged",
            f"{TITLE} (`{A}`) — LGTM / not LOOP_RESOLVED",
            f"{TITLE} (`{A}`) — LGTM (LOOP_RESOLVED, pending CI)",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "UNCLEAR")


class LoopRulingFormatTests(_ParserCase):
    def test_the_documented_ruling_title_reads_as_an_approval(self) -> None:
        title = self.doc["loop_ruling_title"]
        self.assertIn("<head_sha[:7]>", title)
        body = title.replace("<head_sha[:7]>", A) + "\n\nCoordinator ruling: nothing blocking."
        self.assertEqual(self._read(body), ("LGTM", A))

    def test_the_skill_file_and_the_board_use_that_exact_title(self) -> None:
        title = self.doc["loop_ruling_title"]
        self.assertIn(title, SKILL_MD.read_text(encoding="utf-8"))
        # The board keeps the title in one constant and uses it in both messages.
        board_dir = BOARD_MAIN.parent
        board_files = [BOARD_MAIN, *sorted((board_dir / "lib").glob("*.mjs"))]
        board = "\n".join(p.read_text(encoding="utf-8") for p in board_files)
        self.assertIn(f"const LOOP_RULING_TITLE = '{title}';", board)
        self.assertEqual(board.count("${LOOP_RULING_TITLE}"), 2)
        self.assertNotIn("post LOOP_RESOLVED", board)


class MarkerLineTests(_ParserCase):
    MARK = f"<!-- adv-rev head:{A} -->"

    def test_the_marker_opens_a_review_and_names_its_commit(self) -> None:
        for body in (
            f"{self.MARK}\nVerdict: LGTM",
            f"{self.MARK}\n\n**Verdict:** LGTM\n\nAll checks verified.",
            f"{self.MARK}\nLGTM",
            f"{self.MARK}\n{TITLE} — Round 2 — LGTM",
            f"{self.MARK}\n{TITLE} — Round 2 (`{A}`) — LGTM",
            f"<!-- adv-rev head:{HEAD} -->\n{TITLE} — Round 2 (`{A}`) — LGTM",
            f"<!--adv-rev head: {A.upper()}-->\nVerdict: LGTM",
            f"{TITLE} — Round 2 — LGTM\n\nAll checks verified.\n{self.MARK}",
            f"{self.MARK}\nAdversarial Review — Round 2\nVerdict: LGTM",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([body]))

    def test_a_marker_that_disagrees_with_the_named_commit_is_unclear(self) -> None:
        for body in (
            f"{self.MARK}\n{TITLE} — Round 2 (`{B}`) — LGTM",
            f"{self.MARK}\nVerdict: LGTM on {B}",
            f"{self.MARK}\n<!-- adv-rev head:{B} -->\nVerdict: LGTM",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "UNCLEAR")
                self.assertFalse(self._approved([body]))

    def test_a_marker_review_can_reject_or_stay_unclear(self) -> None:
        self.assertEqual(self._read(f"{self.MARK}\nVerdict: CHANGES NEEDED")[0], "CHANGES_NEEDED")
        self.assertEqual(self._read(f"{self.MARK}\nLooks fine overall.")[0], "UNCLEAR")
        self.assertEqual(self._read(f"{self.MARK}\nVerdict: LGTM once fixed")[0], "UNCLEAR")
        self.assertFalse(self._approved([APPROVAL, f"{self.MARK}\nLooks fine overall."]))

    def test_no_marker_and_no_heading_never_approves(self) -> None:
        for body in (
            "Verdict: LGTM",
            f"Thanks all.\nVerdict: LGTM on {A}",
            f"> {self.MARK}\n> Verdict: LGTM\n\nThanks.",
            f"```\n{self.MARK}\nVerdict: LGTM\n```",
            "<!-- adv-rev head:abc -->\nVerdict: LGTM",
            f"<!-- adv-rev head:{A} extra -->\nVerdict: LGTM",
            f"See <!-- adv-rev head:{A} --> above.\nVerdict: LGTM",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_the_reviewer_role_file_defines_the_marker(self) -> None:
        role = REVIEWER_ROLE.read_text(encoding="utf-8")
        self.assertIn(self.doc["marker_line"], role)


class EventWordNeedsAnOpeningReviewTests(_ParserCase):
    """The clean event word is what status notes are written in, so it is held tighter."""

    def test_it_approves_only_when_the_comment_opens_with_the_review_title(self) -> None:
        opening = f"{TITLE} — Round 2 (`{A}`) — ADV_REVIEW_CLEAN"
        self.assertEqual(self._read(opening), ("LGTM", A))
        self.assertEqual(self._read(f"Results below.\n\n{opening}")[0], "UNCLEAR")
        # The approval word itself is read below a preamble, as before.
        lgtm = f"Results below.\n\n{TITLE} — Round 2 (`{A}`) — LGTM"
        self.assertEqual(self._read(lgtm), ("LGTM", A))
        # Below a preamble the event word still agrees with an approving title.
        self.assertEqual(self._read(f"{lgtm}\nVerdict: ADV_REVIEW_CLEAN"), ("LGTM", A))

    def test_on_a_line_below_it_needs_a_plain_title(self) -> None:
        for title, expected in (
            (f"{TITLE} — Round 2 (`{A}`)", "LGTM"),
            (f"### Gate 4 Adversarial Review (adv-rev-12, `{A}`)", "LGTM"),
            (f"{TITLE} status (`{A}`)", "UNCLEAR"),
            (f"{TITLE} — what is still open (`{A}`)", "UNCLEAR"),
        ):
            for line in ("Verdict: ADV_REVIEW_CLEAN", "ADV_REVIEW_CLEAN"):
                with self.subTest(title=title, line=line):
                    self.assertEqual(self._read(f"{title}\n{line}")[0], expected)

    def test_a_status_note_after_a_rejection_does_not_approve(self) -> None:
        reject = f"### Adversarial Security Review — CHANGES NEEDED ({A})"
        for note in (
            f"Status for #12:\n**Gate 2:** passed\n"
            f"**Adversarial Review:** ADV_REVIEW_CLEAN ({A})\n**CI:** green",
            f"{TITLE} status\n`ADV_REVIEW_CLEAN` on `{A}`",
            f"- Adversarial review passed Round 2 (`ADV_REVIEW_CLEAN` on `{A}`).",
        ):
            with self.subTest(note=note.splitlines()[0]):
                self.assertNotEqual(self._read(note)[0], "LGTM")
                self.assertFalse(self._approved([APPROVAL, reject, note]))


class MarkerAndLabelledCommitTests(_ParserCase):
    MARK = f"<!-- adv-rev head:{A} -->"

    def test_every_commit_the_approval_names_must_be_the_markers(self) -> None:
        for body in (
            f"{self.MARK}\nVerdict: LGTM\nCommit: {B}",
            f"{self.MARK}\n{TITLE} — LGTM\nReviewed commit: {B}\nHead SHA: {A}",
            f"{self.MARK}\n{TITLE} — LGTM\n| Commit | {B} |",
            f"{self.MARK}\n{TITLE} — LGTM\n"
            + "\n".join(f"- checked item {n}" for n in range(10))
            + f"\nCommit: {B}",
            f"{self.MARK}\n{TITLE} — LGTM\nHead moved on from {B}",
            f"{self.MARK}\n{TITLE} — LGTM\n1. Commit: {B}",
            f"{self.MARK}\n{TITLE} — LGTM\n**Reviewed:** {B}",
            f"{self.MARK}\n{TITLE} — LGTM\nRevision: {B}",
            f"{self.MARK}\n{TITLE} — Round 2 (`{A}`) — LGTM\nCommit: {B}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "UNCLEAR")
                self.assertFalse(self._approved([body]))
        for agree in (
            f"{self.MARK}\nVerdict: LGTM\nCommit: {A}",
            # A range in the title that includes the marker's commit is no conflict.
            f"{self.MARK}\n{TITLE} (delta {B}..{A}) — LGTM",
            f"{self.MARK}\n{TITLE} — LGTM\nHead SHA: {A} (was {B})",
        ):
            with self.subTest(agree=agree):
                self.assertEqual(self._read(agree), ("LGTM", A))

    def test_a_marker_does_not_turn_a_reply_into_a_review(self) -> None:
        body = f"{self.MARK}\n### Response to Adversarial Review\nAll findings are fixed.\nLGTM"
        self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
        self.assertFalse(self._approved([body]))
        rejects = f"{self.MARK}\n### Response to Adversarial Review\nVerdict: CHANGES_NEEDED"
        self.assertEqual(self._read(rejects)[0], "CHANGES_NEEDED")
        for first in ("Adversarial Self-Review: all good", "### Not an Adversarial Review"):
            with self.subTest(first=first):
                body = f"{self.MARK}\n{first}\nLGTM"
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))


class MoreRejectionShapesTests(_ParserCase):
    def test_each_shape_rejects_and_clears_an_approval(self) -> None:
        for body in (
            f"### Adversarial Re-Review — Round 2: CHANGES NEEDED ({A})",
            f"### Adversarial Delta-Review ({A})\n**Blocking Issues**\n- B1",
            f"**Adversarial Security Review — CHANGES NEEDED ({A})**",
            "Adversarial Security Review: CHANGES NEEDED",
            f"### Adversarial Security & Privacy Review — CHANGES NEEDED ({A})",
            "## Verdict\nCHANGES NEEDED",
            "**Verdict:**\nCHANGES NEEDED",
            "**Final Verdict: CHANGES NEEDED**",
            "Round 2 verdict: changes requested",
            f"**Verdict: REJECTED** — head {A}",
            "Verdict: not approved",
            f"{TITLE} — Round 1 (`{A}`) — Rejected",
            f"{TITLE} — Round 2 (`{A}`)\nVerdict: NOT APPROVED",
            "**Cross-Family Adversarial Review — CHANGES NEEDED**",
            "**Verdict: NEEDS CHANGES**",
            f"{TITLE} — Round 2 (`{A}`) — Needs Changes",
            "**Verdict: NOT ADV_REVIEW_CLEAN**",
            "**Verdict: BLOCKED**",
            f"{TITLE} — Round 2 (`{A}`) — Blocked",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([APPROVAL, body]))

    def test_these_are_still_not_rejections(self) -> None:
        for body in (
            "Adversarial input is now covered by review tests.",
            "Verdict: not rejected, see the notes.",
            "## Verdict\nNo changes needed.",
            "The final verdict is in the review above.",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertTrue(self._approved([APPROVAL, body]))
        # Rejection words that open a sentence under an approving title are prose.
        for line in (
            "Changes requested in round 1 are all fixed.",
            "Changes needed: none.",
            "- Changes requested earlier were addressed in this commit.",
            # Labels and lists inside an approving review are not verdicts.
            "- Changes requested (Round 1)\n- LGTM (Round 2)",
            "**Changes Requested**\n(none)",
            f"**Changes Requested:**\nAll addressed in {A}.",
            "#### Adversarial Re-Review of Round 1 findings\nAll four are fixed.",
            "**Adversarial Security Review:** no open items",
            "**Notes on the earlier adversarial review:** nothing open",
        ):
            with self.subTest(line=line):
                body = f"{TITLE} — Round 2 (`{A}`) — LGTM\n{line}"
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_widened_titles_can_reject_but_never_approve(self) -> None:
        for body in (
            f"**Adversarial Security Review — LGTM ({A})**",
            f"Adversarial Security Review — LGTM ({A})",
            f"### Not an Adversarial Review — LGTM ({A})",
            f"### No Adversarial Review yet — LGTM ({A})",
            f"## Verdict\nLGTM on {A}",
            f"**Final Verdict: LGTM** ({A})",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))
        self.assertEqual(
            self._read(f"### Adversarial Re-Review — Round 2 (`{A}`) — LGTM"), ("LGTM", A)
        )
        self.assertEqual(
            self._read(f"### Not an Adversarial Review, but: CHANGES NEEDED ({A})")[0],
            "CHANGES_NEEDED",
        )


class SubHeadingsAndSeveralApprovingLinesTests(_ParserCase):
    def test_a_sub_heading_cannot_approve_under_a_rejecting_title(self) -> None:
        for sub in (
            f"#### Adversarial Security Review\nLGTM ({A})",
            f"#### Adversarial Review: Security\nLGTM ({A})",
            f"#### Adversarial Review notes\nVerdict: LGTM ({A})",
            f"**Adversarial Security Review**\nLGTM ({A})",
        ):
            with self.subTest(sub=sub):
                body = f"{TITLE} — Round 2 — CHANGES NEEDED ({A})\n{sub}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([body]))

    def test_a_heading_with_words_inside_the_name_approves_only_as_the_first_line(self) -> None:
        sub = f"#### Adversarial Security Review\nLGTM ({A})"
        self.assertEqual(self._read(sub), ("LGTM", A))
        for above in (
            "Round 2 result below.\n**Cross-Family Adversarial Review — CHANGES NEEDED**",
            "Round 2 result below.",
        ):
            with self.subTest(above=above):
                body = f"{above}\n{sub}"
                self.assertNotEqual(self._read(body)[0], "LGTM")
                self.assertFalse(self._approved([body]))

    def test_notes_under_a_sub_heading_do_not_undo_an_approval(self) -> None:
        approving = f"{TITLE} — Round 2 — LGTM ({A})"
        for sub in (
            "#### Adversarial Re-Review of Round 1 findings\n"
            "Changes requested in round 1 are all fixed.",
            "#### Adversarial Review notes\nEarlier round was rejected; now fixed.",
            "#### Adversarial Review notes\nNeeds changes: none.",
            "#### Adversarial Security Review\nNot approved last round; fixed now.",
            # The newer rejection words count on the comment's first title only.
            "#### Adversarial Review of the rejected approach\nIt is gone.",
            "#### Adversarial Review: blocked items\nAll cleared.",
        ):
            with self.subTest(sub=sub):
                self.assertEqual(self._read(f"{approving}\n{sub}"), ("LGTM", A))
        # A sub-heading that asks for changes still rejects, as before this change.
        for sub in (
            "#### Adversarial Review follow-up\nChanges needed in the retry path before merge.",
            "#### Adversarial Security Review — CHANGES NEEDED\n- B1",
            "#### Adversarial Security Review\nVerdict: CHANGES NEEDED",
        ):
            with self.subTest(sub=sub):
                self.assertFalse(self._approved([f"{approving}\n{sub}"]))

    def test_an_approving_sub_heading_is_folded_into_the_review_above(self) -> None:
        for body in (
            "## Cross-Family Adversarial Review (Round 2, second model)\n"
            f"{TITLE} summary\nVerdict: LGTM ({A})\n"
            "Changes requested in round 1 are all fixed.",
            f"{TITLE} — Round 2 ({A})\n{TITLE} summary\nVerdict: LGTM\n"
            "Changes requested in round 1 are all fixed.",
            f"{TITLE} — Round 2 — LGTM ({A})\n## Verdict\n"
            "#### Adversarial Review notes\nnothing more",
            # An unmarked first line can never approve, so a review heading below it
            # stays a review of its own.
            f"Adversarial Review for PR 12\n{TITLE}\nVerdict: LGTM ({A})",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([body]))

    def test_a_review_heading_below_a_reply_heading_is_read(self) -> None:
        body = f"### Response to Adversarial Review\nAll fixed.\n{TITLE}\nVerdict: LGTM ({A})"
        self.assertEqual(self._read(body), ("LGTM", A))

    def test_new_rejection_words_before_the_review_name_do_not_reject(self) -> None:
        for lead in ("Rejected-items recheck:", "Blocked PR follow-up —", "Needs changes list:"):
            with self.subTest(lead=lead):
                body = f"### {lead} Adversarial Review — Round 2 (`{A}`) — LGTM"
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_later_title_with_its_own_round_is_still_its_own_review(self) -> None:
        body = (
            f"{TITLE} — Round 1 (`{B}`) — Changes Needed\n- B1\n\n{TITLE} — Round 2 (`{A}`) — LGTM"
        )
        self.assertTrue(self._approved([body]))
        reverse = (
            f"{TITLE} — Round 1 (`{B}`) — LGTM\n\n{TITLE} — Round 2 (`{A}`) — Changes Needed\n- B1"
        )
        self.assertFalse(self._approved([reverse]))

    def test_words_inside_the_name_must_be_plain_for_any_approval(self) -> None:
        for name in ("Self-Review", "Non-Review", "not yet a Review", "failed Review"):
            for line in ("LGTM", f"Verdict: LGTM ({A})", "ADV_REVIEW_CLEAN"):
                with self.subTest(name=name, line=line):
                    body = f"### Adversarial {name} ({A})\n{line}"
                    self.assertNotEqual(self._read(body)[0], "LGTM")
                    self.assertFalse(self._approved([body]))
        self.assertEqual(self._read(f"### Adversarial Security Review ({A})\nLGTM"), ("LGTM", A))

    def test_the_commit_may_be_named_on_any_approving_line(self) -> None:
        for body in (
            f"{TITLE} — Round 2 — ADV_REVIEW_CLEAN\n**Verdict:** LGTM (`{A}`)",
            f"{TITLE} — Round 3 — LGTM / LOOP_RESOLVED\n**Verdict:** LGTM (`{A}`)",
            f"{TITLE} — Round 2\nADV_REVIEW_CLEAN\nVerdict: LGTM ({A})",
            f"{TITLE} — Round 2 — LGTM\nVerdict: LGTM\nLGTM on {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([body]))
        # The first approving line decides when it names a commit, then the title, as
        # before. Only when neither names one is a later approving line used.
        two = f"{TITLE} — Round 2 — LGTM ({B})\nVerdict: LGTM ({A})"
        self.assertEqual(self._read(two), ("LGTM", B))
        earlier = f"{TITLE} — Round 2 ({A})\nVerdict: LGTM\nPrevious round:\nLGTM on {B}"
        self.assertEqual(self._read(earlier), ("LGTM", A))


class VerdictLineThatOpensACommentTests(_ParserCase):
    """A comment with no review heading and no marker that opens with a Verdict line.

    It approves only when that line holds the plugin's event word ADV_REVIEW_CLEAN, alone
    or beside LGTM, and names the commit. "Verdict: LGTM @ abc1234" does not say whose
    verdict it is: a spec review, a security review or a person may open a comment so.
    """

    EVENT = "LGTM (ADV_REVIEW_CLEAN)"
    REJECT = f"{TITLE} — Round 1 (`{A}`) — Changes Needed\n- B1"

    def test_it_approves_with_the_event_word_and_the_commit_on_that_line(self) -> None:
        for body in (
            f"**Verdict: LGTM (ADV_REVIEW_CLEAN)** at {A}",
            f"Verdict: ADV_REVIEW_CLEAN @ {A}",
            f"Verdict: ADV_REVIEW_CLEAN @{A}",
            f"Verdict: ADV_REVIEW_CLEAN on `{A}`",
            f"**Verdict:** ADV_REVIEW_CLEAN (`{A}`)",
            f"**Verdict: ADV_REVIEW_CLEAN** at {A}",
            f"Verdict: LGTM / ADV_REVIEW_CLEAN @ {A}",
            f"Verdict: ADV_REVIEW_CLEAN (LGTM) ({A})",
            f"Verdict: LGTM (ADV_REVIEW_CLEAN, {A})",
            f"- Verdict: LGTM (ADV_REVIEW_CLEAN) at commit {A}",
            f"Verdict: ADV_REVIEW_CLEAN @ {A}\n\nAll checks verified. Nothing is open.",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([body]))
                self.assertTrue(self._approved([self.REJECT, body]))

    def test_the_approval_word_with_no_event_word_is_not_a_review(self) -> None:
        for body in (
            f"Verdict: LGTM @ {A}",
            f"Verdict: LGTM ({A})",
            f"Verdict: LGTM on `{A}`",
            f"**Verdict: LGTM** at {A}",
            f"**Verdict:** LGTM @ {A}",
            f"- Verdict: LGTM at commit {A}",
            f"Verdict: LGTM (round 2, {A})",
            f"Verdict: LGTM / LOOP_RESOLVED @ {A}",
            f"Verdict: LOOP_RESOLVED @ {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))
                self.assertFalse(self._approved([self.REJECT, body]))

    def test_other_kinds_of_comment_do_not_override_an_adversarial_rejection(self) -> None:
        for body in (
            f"Verdict: LGTM ({A})\n\nSpec review: every acceptance check is met.",
            f"Verdict: LGTM @ {A}\n\nStandards review: follows the repo conventions.",
            f"**Verdict: LGTM** at {A}\n\nSecurity review: no secrets in logs.",
            f"Verdict: LGTM ({A})\n\nPre-merge trial gate passed. Merging.",
            f"Verdict: LGTM @ {A}\n\nSelf-review by dev-12: all items addressed.",
            f"Verdict: LGTM at {A}\n\nThanks, this looks right to me.",
            f"**Verdict:** LGTM @ {A}\n\nAutomated code review found no issues.",
        ):
            with self.subTest(body=body.splitlines()[-1]):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([self.REJECT, body]))
                # It is not a review at all, so it does not undo an approval either.
                self.assertTrue(self._approved([APPROVAL, body]))

    def test_the_event_word_must_stand_where_the_usual_rule_allows(self) -> None:
        for body in (
            f"Verdict: LGTM @ {A}, ADV_REVIEW_CLEAN to follow",
            f"Verdict: LGTM @ {A} once ADV_REVIEW_CLEAN is recorded",
            f"Verdict: LGTM (not ADV_REVIEW_CLEAN) @ {A}",
            f"Verdict: not ADV_REVIEW_CLEAN @ {A}",
            f"Verdict: ADV_REVIEW_CLEAN? @ {A}",
            f"Verdict: ~~ADV_REVIEW_CLEAN~~ @ {A}",
            f"Verdict: ADV_REVIEW_CLEANISH @ {A}",
            f"Verdict: ADV_REVIEW_CLEAN @ {A} once CI passes",
            f"Verdict: ADV_REVIEW_CLEAN (pending CI) @ {A}",
            f"Verdict: LGTM (ADV_REVIEW_CLEAN) at {A} if the nits are fixed",
            "Verdict: LGTM from my side once CI passes",
        ):
            with self.subTest(body=body):
                self.assertNotEqual(self._read(body)[0], "LGTM")
                self.assertFalse(self._approved([body]))

    def test_it_needs_the_commit_on_that_same_line(self) -> None:
        for body in (
            "Verdict: LGTM (ADV_REVIEW_CLEAN)",
            "Verdict: ADV_REVIEW_CLEAN",
            f"Verdict: ADV_REVIEW_CLEAN\nCommit: {A}",
            f"Verdict: ADV_REVIEW_CLEAN\n{A} is the head.",
            f"**Verdict: ADV_REVIEW_CLEAN** — see {A}",
            f"Verdict: ADV_REVIEW_CLEAN, see {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_it_must_be_the_first_line(self) -> None:
        for body in (
            f"Read the diff twice.\n\nVerdict: ADV_REVIEW_CLEAN @ {A}",
            f"@coordinator done.\nVerdict: LGTM (ADV_REVIEW_CLEAN) @ {A}",
            f"> Verdict: ADV_REVIEW_CLEAN @ {A}\n\nThanks.",
            f"```\nVerdict: ADV_REVIEW_CLEAN @ {A}\n```",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_only_the_plain_verdict_label_counts(self) -> None:
        for body in (
            f"**Final Verdict: ADV_REVIEW_CLEAN** @ {A}",
            f"The verdict: ADV_REVIEW_CLEAN @ {A}",
            f"Status: ADV_REVIEW_CLEAN @ {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")

    def test_a_rejection_anywhere_in_the_comment_wins(self) -> None:
        far = "\n".join(f"- checked item {n}" for n in range(12))
        for below in (
            "**Blocking Issues**\n- B1: the retry path drops the last item.",
            "Verdict: CHANGES NEEDED",
            "Final Verdict: CHANGES NEEDED",
            "Recorded ADV_CHANGES_NEEDED for round 2.",
            f"{far}\nVerdict: CHANGES NEEDED",
            f"{far}\n@dev-12 ADV_REVIEW_CHANGES_NEEDED on PR #12",
            # A review line lower down that is no title there, but rejects.
            f"**Adversarial Security Review — CHANGES NEEDED ({A})**",
            f"Adversarial Re-Review of {A}: CHANGES NEEDED",
            "Adversarial Review — Round 2 — Changes Needed",
            f"{far}\n**Cross-Family Adversarial Review — REJECTED**",
        ):
            for first in (f"Verdict: ADV_REVIEW_CLEAN @ {A}", f"Verdict: {self.EVENT} ({A})"):
                with self.subTest(below=below.splitlines()[-1], first=first):
                    body = f"{first}\n{below}"
                    self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                    self.assertFalse(self._approved([APPROVAL, body]))

    def test_prose_below_it_that_mentions_earlier_changes_is_not_a_rejection(self) -> None:
        for below in (
            "The changes requested in round 1 are all fixed.",
            "The adversarial review items from round 1 are closed.",
            "Adversarial review items from round 1 are closed.",
            "No changes needed.",
        ):
            with self.subTest(below=below):
                body = f"Verdict: ADV_REVIEW_CLEAN @ {A}\n{below}"
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([self.REJECT, body]))

    def test_inline_code_and_table_rows_are_not_a_verdict_line(self) -> None:
        for body in (
            f"`Verdict: ADV_REVIEW_CLEAN ({A})`",
            f"`Verdict: LGTM (ADV_REVIEW_CLEAN) @ {A}` is the format to use.",
            f"| Verdict: ADV_REVIEW_CLEAN @ {A} |",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_another_roles_words_are_a_second_check(self) -> None:
        # The event word is the rule. This list only catches a comment that carries the
        # event word and still names another kind of review.
        for below in (
            "@coordinator @dev-12 TESTS_APPROVED",
            "Test Review round 1: all acceptance criteria are asserted.",
            "TESTS_CHANGES_NEEDED was the earlier result.",
            "Bot PR Assessment for the lockfile bump.",
            "BOT_PR_APPROVED recorded.",
            "Test Reviewer (test-rev-12): all ACs covered.",
            "@coordinator TESTS APPROVED",
            "Gate 2 test audit: AC1..AC4 verified, red reason confirmed.",
            "Posted by test-rev-12.",
        ):
            with self.subTest(below=below):
                body = f"Verdict: {self.EVENT} ({A})\n{below}"
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_it_approves_only_the_commit_it_names(self) -> None:
        self.assertFalse(self._approved([f"Verdict: ADV_REVIEW_CLEAN @ {B}"]))
        self.assertFalse(self._approved([self.REJECT, f"Verdict: ADV_REVIEW_CLEAN @ {B}"]))
        self.assertTrue(self._approved([self.REJECT, f"Verdict: ADV_REVIEW_CLEAN @ {A}"]))

    def test_the_reviewer_role_file_gives_the_line_and_it_approves(self) -> None:
        line = self.doc["first_line_verdict"]
        self.assertIn("ADV_REVIEW_CLEAN", line)
        self.assertIn(line, REVIEWER_ROLE.read_text(encoding="utf-8"))
        self.assertEqual(self._read(line.replace("<head_sha[:7]>", A)), ("LGTM", A))

    def test_at_a_commit_is_an_allowed_ending_everywhere(self) -> None:
        for body in (
            f"{TITLE} — Round 2 — LGTM @ {A}",
            f"{TITLE} — Round 2 — LGTM at `{A}`",
            f"{TITLE} — Round 2\nVerdict: LGTM @ {A}",
            f"{TITLE} — Round 2\nLGTM at commit {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body), ("LGTM", A))
        for body in (
            f"{TITLE} — Round 2 — LGTM at the latest commit",
            f"{TITLE} — Round 2 — LGTM @ {A} pending",
            f"{TITLE} — Round 2 — LGTM @reviewer",
        ):
            with self.subTest(body=body):
                self.assertNotEqual(self._read(body)[0], "LGTM")


class VerdictLineTailTests(_ParserCase):
    """Words after the commit on a Verdict line that opens a comment with no heading."""

    EV = "**Verdict: LGTM (ADV_REVIEW_CLEAN)**"
    HEAD_B = B + "0" * 33

    def test_a_neutral_tail_after_the_commit_still_approves(self) -> None:
        for body in (
            f"{self.EV} at {A} (Round 2, delta {B}..{A})",
            f"{self.EV} at {A} — Round 2, head {A}",
            f"{self.EV} at `{A}` — Round 2, head `{A}`",
            f"Verdict: ADV_REVIEW_CLEAN @ {A}, round 2 of 3",
            f"Verdict: ADV_REVIEW_CLEAN on {A} - final pass",
            f"Verdict: LGTM (ADV_REVIEW_CLEAN) at {A} (delta {B}...{A}) — Round 2",
            f"{self.EV} at {A} (Round 2, delta {B}..{A})\n\nAll checks verified.",
        ):
            with self.subTest(body=body):
                parsed = self.cli.parse_adversarial_verdict(body)
                self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", [A]))
                self.assertTrue(self._approved([body]))

    def test_only_the_first_commit_on_the_line_is_approved(self) -> None:
        for body in (
            f"{self.EV} at {A} (Round 2, delta {B}..{A})",
            f"{self.EV} at {A} — Round 2, commit {B}",
            f"Verdict: ADV_REVIEW_CLEAN @ {A} ({B}..{A})",
        ):
            with self.subTest(body=body):
                parsed = self.cli.parse_adversarial_verdict(body)
                self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", [A]))
                # The other id on the line is never the approved commit.
                self.assertFalse(self._approved([body], self.HEAD_B))

    def test_a_tail_that_says_more_does_not_approve(self) -> None:
        for tail in (
            " once CI passes",
            " (Round 2, B1 still open)",
            " — not final",
            " — pending fixes",
            " — Round 2, awaiting CI",
            " — Round 2?",
            " — ~~Round 2~~",
            " (Round 2) but see below",
            " Round 2",
            " — Round 2 [draft]",
            ", except the retry path",
            # A word with a digit in it is not a number, a commit id or a range.
            " (2 P0s)",
            " — B1, B2",
            " (Round 2, B1)",
            " — adv-rev-12",
            # Plain words a title may hold, but which ask for something here.
            " — re-run the gate first",
            " — a second review first",
            " — for the follow-up commit",
            " — ready for the next round",
            " — request re-review",
            " — re-review the final commit",
            " — pass the gate",
            " — commit the final delta",
            " (Round 2, final review)",
        ):
            with self.subTest(tail=tail):
                body = f"{self.EV} at {A}{tail}"
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_numbers_ids_and_ranges_are_what_a_tail_may_hold_beside_plain_words(self) -> None:
        for tail in (
            " (Round 2)",
            " — round 2/3",
            " — R2",
            f" (delta `{B}`..`{A}`)",
            f" — PR #12, head {A}",
            " (Gate 4, round 2 of 3)",
            " — final pass, post-bounce",
            f" ({B}..{A})",
            " (Round 3, final)",
            " — no blocking issues",
        ):
            with self.subTest(tail=tail):
                self.assertEqual(self._read(f"{self.EV} at {A}{tail}"), ("LGTM", A))

    def test_the_line_that_was_read_is_the_verdict_line(self) -> None:
        first = f"{self.EV} at {A} — Round 2"
        parsed = self.cli.parse_adversarial_verdict(f"{first}\n\nAll checks verified.\nDone.")
        self.assertEqual(parsed["line"], first)

    def test_the_event_word_and_the_commit_still_come_first(self) -> None:
        for body in (
            f"Verdict: LGTM at {A} — Round 2",
            f"Verdict: LGTM at {A} (Round 2, ADV_REVIEW_CLEAN pending)",
            f"Verdict: LGTM (ADV_REVIEW_CLEAN, {B}) at {A} — Round 2",
            f"Verdict: LGTM (ADV_REVIEW_CLEAN) — Round 2, sha {A}",
            f"Intro.\n{self.EV} at {A} — Round 2",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))

    def test_a_rejection_in_the_comment_still_wins(self) -> None:
        for below in ("Verdict: CHANGES NEEDED", "**Blocking Issues**\n- B1: still broken."):
            with self.subTest(below=below):
                body = f"{self.EV} at {A} — Round 2\n{below}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_head_or_commit_in_the_tail_names_the_commit(self) -> None:
        for body in (
            f"{self.EV} — Round 2, head {A}",
            f"{self.EV} — Round 2, commit {A}",
            f"Verdict: ADV_REVIEW_CLEAN — head `{A}`",
            f"Verdict: LGTM / ADV_REVIEW_CLEAN, commit {A}, round 2 of 3",
            f"{self.EV} (Round 2) — head {A}",
            f"{self.EV} — head {A} (delta {B}..{A})",
            f"{self.EV} — Round 2, head {A}\n\nAll checks verified.",
        ):
            with self.subTest(body=body):
                parsed = self.cli.parse_adversarial_verdict(body)
                self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", [A]))
                self.assertTrue(self._approved([body]))
                self.assertFalse(self._approved([body], self.HEAD_B))

    def test_a_tail_that_does_not_name_the_first_commit_does_not_approve(self) -> None:
        for body in (
            f"{self.EV} — Round 2",
            f"{self.EV} — Round 2, head {A} pending",
            f"{self.EV} — Round 2, head {A} once CI passes",
            f"{self.EV} — Round 2, delta {B}..{A}",
            # The first commit on the line is the start of the range, not the head.
            f"{self.EV} — Round 2, delta {B}..{A}, head {A}",
            f"{self.EV} — Round 2, head",
            f"{self.EV} — not head {A}",
            f"Verdict: LGTM — Round 2, head {A}",
            f"Intro.\n{self.EV} — Round 2, head {A}",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._read(body)[0], "NOT_A_REVIEW")
                self.assertFalse(self._approved([body]))
                self.assertFalse(self._approved([body], self.HEAD_B))

    def test_under_a_heading_the_tail_is_not_allowed_yet(self) -> None:
        # Kept to the Verdict line with no heading in this release.
        body = f"{TITLE} — Round 2\n{self.EV} at {A} (Round 2, delta {B}..{A})"
        self.assertEqual(self._read(body)[0], "UNCLEAR")


class WholeReviewSectionTests(_ParserCase):
    """A review is read to its end, not only for its first eight lines."""

    OPEN = f"{TITLE} — Round 2 (`{A}`)"
    APPROVING = f"{TITLE} — Round 2 (`{A}`) — LGTM"

    @staticmethod
    def _lines(count: int) -> str:
        return "\n".join(f"- checked item {n}" for n in range(count))

    def test_an_approving_verdict_line_below_the_first_eight_lines_approves(self) -> None:
        for count in (9, 12, 40):
            for last in ("Verdict: LGTM", "**Verdict:** LGTM", f"- Verdict: LGTM on {A}"):
                with self.subTest(count=count, last=last):
                    body = f"{self.OPEN}\n{self._lines(count)}\n{last}"
                    self.assertEqual(self._read(body), ("LGTM", A))
                    self.assertTrue(self._approved([body]))

    def test_a_verdict_label_with_its_value_on_the_next_line_counts_there_too(self) -> None:
        body = f"{self.OPEN}\n{self._lines(10)}\n## Verdict\nLGTM\n\nThanks all."
        self.assertEqual(self._read(body), ("LGTM", A))
        rejects = f"{self.APPROVING}\n{self._lines(10)}\n## Verdict\nCHANGES NEEDED"
        self.assertEqual(self._read(rejects)[0], "CHANGES_NEEDED")

    def test_a_bare_approval_word_counts_as_the_last_line(self) -> None:
        for count in (9, 12):
            for last in ("LGTM", "**LGTM**", "- LGTM (Round 2)"):
                with self.subTest(count=count, last=last):
                    body = f"{self.OPEN}\n{self._lines(count)}\n{last}"
                    self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_bare_approval_word_in_the_middle_of_a_long_body_does_not_count(self) -> None:
        for body in (
            f"{self.OPEN}\n{self._lines(9)}\nLGTM\n{self._lines(9)}",
            f"{self.OPEN}\n{self._lines(9)}\nLGTM\nOne more note.",
            f"{self.OPEN}\n{self._lines(9)}\n- LGTM (Round 1)\n- Round 2 is still open.",
        ):
            with self.subTest(body=body[-40:]):
                self.assertEqual(self._read(body)[0], "UNCLEAR")
                self.assertFalse(self._approved([body]))

    def test_inside_the_first_eight_lines_nothing_changes(self) -> None:
        self.assertEqual(self._read(f"{self.OPEN}\nNotes.\nLGTM\nMore notes."), ("LGTM", A))
        self.assertEqual(self._read(f"{self.OPEN}\nVerdict: see below\nLGTM")[0], "UNCLEAR")

    def test_a_late_rejection_wins_over_an_approving_title(self) -> None:
        for late in (
            "Verdict: CHANGES NEEDED",
            "**Verdict: REJECTED**",
            "**Blocking Issues**\n- B1: the retry path drops the last item.",
            "### Blocking Issues\n1. The lock is never released.",
        ):
            for count in (9, 30):
                with self.subTest(late=late.splitlines()[0], count=count):
                    body = f"{self.APPROVING}\n{self._lines(count)}\n{late}"
                    self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                    self.assertFalse(self._approved([APPROVAL, body]))

    def test_a_late_section_that_says_there_are_none_does_not_reject(self) -> None:
        for late in (
            "Blocking Issues: none",
            "**Blocking Issues**\nNone.",
            "**Blocking Issues (0)**",
            "No blocking issues.",
        ):
            with self.subTest(late=late):
                body = f"{self.APPROVING}\n{self._lines(9)}\n{late}"
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_blocking_issues_heading_with_none_under_it_does_not_reject(self) -> None:
        # The words that count: none, nil, n/a or 0, and "no blocking issues".
        for under in (
            "None.",
            "_None_",
            "**None**",
            "- None",
            "None found.",
            "None were found.",
            "None are open.",
            "None — see the notes above.",
            "N/A",
            "0 issues.",
            "No blocking issues remain.",
        ):
            for count in (2, 9):
                with self.subTest(under=under, count=count):
                    body = f"{self.APPROVING}\n{self._lines(count)}\n### Blocking Issues\n{under}"
                    self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_blocking_issues_heading_with_anything_else_under_it_rejects(self) -> None:
        for under in (
            "- B1: the retry path drops the last item.",
            "1. The lock is never released.",
            "No tests cover the retry path.",
            "None of the round 1 items were fixed.",
            "None fixed.",
            "None were fixed.",
            "None have been addressed.",
            "No issues were addressed since round 1.",
            "Nothing was done about B1.",
            "No.",
            # Sentences that open like "none" but go on, or list issues under them.
            "No issues with the tests, but the parser still reads markers in quoted text.",
            "No items from round 1 were fixed.",
            "No blockers except the token leak in debug logging.",
            "Nothing: the fix was not applied.",
            "No new issues.\n1. The token leak from round 1 is still there.",
            "No new issues.\n#### Carried over from round 1\n1. The token is still logged.",
            "No blockers.\n**Except the token leak.**",
            # Not the words that count. The reviewer role file says which ones do.
            "No issues found.",
            "No blockers.",
            "Nothing.",
        ):
            for count in (2, 9):
                with self.subTest(under=under, count=count):
                    body = f"{self.APPROVING}\n{self._lines(count)}\n### Blocking Issues\n{under}"
                    self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_a_none_on_the_heading_line_itself_does_not_reject(self) -> None:
        for heading in (
            "Blocking Issues: none",
            "**Blocking Issues:** _none_",
            "### Blocking Issues (0)",
            "Blocking Issues — None found",
            "Blocking Issues: none were found\nThanks.",
        ):
            with self.subTest(heading=heading):
                body = f"{self.APPROVING}\n{self._lines(9)}\n{heading}"
                self.assertEqual(self._read(body), ("LGTM", A))
        for heading in (
            "Blocking Issues: none of the round 1 items were fixed",
            "Blocking Issues: none fixed",
            "Blocking Issues: 0 of 3 fixed",
        ):
            with self.subTest(heading=heading):
                body = f"{self.APPROVING}\n{self._lines(9)}\n{heading}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_prose_that_asks_for_changes_up_top_beats_a_late_approval(self) -> None:
        # Read as a rejection before this change, and still.
        top = f"{self.OPEN}\nChanges needed before merge; details below."
        for late in (
            "Expected after the fix:\nVerdict: LGTM",
            "**Tests**\nLGTM",
            f"Verdict: LGTM on {A}",
        ):
            with self.subTest(late=late):
                body = f"{top}\n{self._lines(10)}\n1. Fix the marker handling.\n{late}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([APPROVAL, body]))
        # An approval in the first lines still stands over such prose, as before.
        early = f"{self.APPROVING}\nChanges requested in round 1 are all fixed.\n{self._lines(10)}"
        self.assertEqual(self._read(early), ("LGTM", A))

    def test_a_sub_heading_under_a_rejecting_reply_heading_cannot_approve(self) -> None:
        plain = f"Adversarial Review: CHANGES NEEDED ({A})"
        for sub in (
            f"#### Adversarial Review notes\n{self._lines(10)}\nLGTM ({A})",
            f"#### Adversarial Review notes\n{self._lines(10)}\nVerdict: LGTM ({A})",
        ):
            with self.subTest(under="plain first line", sub=sub[-30:]):
                body = f"{plain}\n{sub}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([body]))
        reply = f"### Response to Adversarial Review — CHANGES NEEDED ({A})"
        for sub in (
            f"#### Adversarial Review notes\n{self._lines(10)}\nLGTM ({A})",
            f"#### Adversarial Review notes\nLGTM ({A})",
            f"#### Adversarial Review notes\n{self._lines(10)}\nVerdict: LGTM ({A})",
        ):
            with self.subTest(sub=sub[-30:]):
                body = f"{reply}\n{sub}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([body]))
        # A review heading under a reply heading that does not reject is still read.
        fine = f"### Response to Adversarial Review\nAll fixed.\n{TITLE}\nVerdict: LGTM ({A})"
        self.assertEqual(self._read(fine), ("LGTM", A))

    def test_a_very_long_title_does_not_slow_the_parser(self) -> None:
        import time

        for body in (
            "### Adversarial Review cannot " + "— LGTM " * 8_000,
            "### Adversarial Review " + "— LGTM " * 8_000 + f"({A})",
        ):
            started = time.monotonic()
            self.assertNotEqual(self._read(body)[0], "LGTM")
            self.assertLess(time.monotonic() - started, 2.0)

    def test_a_very_long_run_of_spaces_does_not_slow_the_parser(self) -> None:
        import time

        spaces = " " * 30_000
        tabs = "\t" * 5_000
        for body in (
            f"{self.APPROVING}\n{self._lines(10)}\n- {spaces}x",
            f"{self.OPEN}\n- {spaces}x\nVerdict:{spaces}x",
            f"{self.OPEN}\n{self._lines(10)}\nVerdict {spaces}LGTM{spaces}?",
            f"**Verdict: LGTM (ADV_REVIEW_CLEAN)** at {A} —{spaces}Round{tabs}2{spaces}x y",
        ):
            started = time.monotonic()
            self.cli.parse_adversarial_verdict(body)
            self.assertLess(time.monotonic() - started, 2.0, body[:60])

    def test_a_recap_of_an_earlier_rounds_issues_does_not_reject(self) -> None:
        for late in (
            f"**Round 1 blocking issues, all fixed**\n- B1: fixed in {A}",
            f"Round 1 asked for changes; all of them are in {A}.",
            "**Earlier Blocking Issues**\n- B1: resolved",
            "- The blocking issues from round 1 are closed.",
        ):
            with self.subTest(late=late.splitlines()[0]):
                body = f"{self.APPROVING}\n{self._lines(9)}\n{late}"
                self.assertEqual(self._read(body), ("LGTM", A))
                self.assertTrue(self._approved([body]))

    def test_a_late_verdict_line_that_says_neither_is_ignored(self) -> None:
        for late in ("Verdict: see the notes above", "Verdict: LGTM once CI is green"):
            with self.subTest(late=late):
                approving = f"{self.APPROVING}\n{self._lines(9)}\n{late}"
                self.assertEqual(self._read(approving), ("LGTM", A))
                unclear = f"{self.OPEN}\n{self._lines(9)}\n{late}"
                self.assertEqual(self._read(unclear)[0], "UNCLEAR")

    def test_a_section_ends_at_the_next_review_title(self) -> None:
        first = f"{TITLE} — Round 1 (`{B}`)\n{self._lines(9)}\nLGTM"
        second = f"{TITLE} — Round 2 (`{A}`) — Changes Needed\n- B1"
        sections = self.cli.parse_review_sections(f"{first}\n{second}")
        self.assertEqual([s["verdict"] for s in sections], ["LGTM", "CHANGES_NEEDED"])
        both = self.cli.parse_review_sections(
            f"{TITLE} — Round 1 (`{B}`) — LGTM\n{self._lines(9)}\n"
            f"{TITLE} — Round 2 (`{A}`)\n{self._lines(9)}\nVerdict: LGTM"
        )
        self.assertEqual([(s["verdict"], s["shas"]) for s in both], [("LGTM", [B]), ("LGTM", [A])])

    def test_a_title_that_cannot_approve_still_cannot(self) -> None:
        plain = f"Adversarial Review — Round 2 ({A})\n{self._lines(9)}\nVerdict: LGTM"
        self.assertEqual(self._read(plain)[0], "UNCLEAR")
        reply = f"### Response to Adversarial Review\n{self._lines(9)}\nVerdict: LGTM"
        self.assertEqual(self._read(reply)[0], "NOT_A_REVIEW")

    def test_a_long_review_after_a_rejection_approves_the_head(self) -> None:
        reject = f"{TITLE} — Round 1 (`{A}`) — Changes Needed\n- B1"
        approve = f"{self.OPEN}\n{self._lines(12)}\nVerdict: LGTM"
        self.assertTrue(self._approved([reject, approve]))


class BlockerSectionNameTests(_ParserCase):
    """A blocker section rejects under its other names too, not only "Blocking Issues"."""

    OPEN = f"{TITLE} — Round 2 (`{A}`)"
    APPROVING = f"{TITLE} — Round 2 (`{A}`) — LGTM"
    ISSUE = "- B1: the retry path drops the last item."

    def test_a_heading_or_bold_label_named_for_blockers_rejects(self) -> None:
        for label in (
            f"### Blockers\n{self.ISSUE}",
            f"### Blocking\n{self.ISSUE}",
            f"### Blocker\n{self.ISSUE}",
            f"### Blocking findings\n{self.ISSUE}",
            f"## Blocking items\n{self.ISSUE}",
            f"# BLOCKERS\n{self.ISSUE}",
            f"### Blockers (2)\n{self.ISSUE}",
            f"### **Blocking**\n{self.ISSUE}",
            f"### Blocking:\n{self.ISSUE}",
            "**Blocking:** the token is written to the debug log.",
            "**Blocking**: the token is written to the debug log.",
            f"**Blockers**\n{self.ISSUE}",
            f"**Blocking findings:**\n{self.ISSUE}",
            "__Blocker:__ the lock is never released.",
            "- **Blocking:** the token is written to the debug log.",
        ):
            for top in (self.OPEN, self.APPROVING):
                with self.subTest(label=label.splitlines()[0], top=top[-6:]):
                    body = f"{top}\n{label}\nVerdict: LGTM"
                    self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                    self.assertFalse(self._approved([APPROVAL, body]))

    def test_it_rejects_below_the_first_eight_lines_too(self) -> None:
        notes = "\n".join(f"- checked item {n}" for n in range(10))
        body = f"{self.APPROVING}\n{notes}\n### Blockers\n{self.ISSUE}"
        self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_the_same_rule_for_none_applies(self) -> None:
        for label in (
            "### Blocking: none",
            "### Blockers\nNone.",
            "### Blockers (0)",
            "### Blocker\n_None_",
            "**Blocking:** none",
            "**Blocking:** n/a",
            "**Blockers:** 0",
            "### Blocking findings\nN/A",
        ):
            with self.subTest(label=label):
                body = f"{self.OPEN}\n{label}\nVerdict: LGTM"
                self.assertEqual(self._read(body), ("LGTM", A))
        for label in (
            "### Blockers\nNone of the round 1 items were fixed.",
            "**Blocking:** none of the tests pass",
            "### Blockers\nNo tests cover the retry path.",
            "### Blocking: none fixed",
        ):
            with self.subTest(label=label):
                body = f"{self.OPEN}\n{label}\nVerdict: LGTM"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")

    def test_other_lines_that_mention_blocking_do_not_reject(self) -> None:
        for line in (
            "### Non-blocking\n- a naming nit",
            "**Non-blocking:** a naming nit",
            "### Non-blocking nits\n- a naming nit",
            "Blocking 1 is fixed.",
            "Blockers from round 1 are all closed.",
            f"B1 (blocking): fixed in {A}",
            f"- B1 (blocking): the retry path, fixed in {A}",
            "- **B1 (blocking):** fixed",
            "### Blocking the merge was never needed",
            "### Blocker 1 is closed",
            "**Blocking the merge** was never needed.",
            "The **blocking** item from round 1 is closed.",
            "### Unblocked",
        ):
            with self.subTest(line=line):
                body = f"{self.OPEN}\n{line}\nVerdict: LGTM"
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_bot_assessment_is_read_as_before(self) -> None:
        body = f"### Bot PR Assessment (`{A}`)\n### Blockers\n- x\nVerdict: LGTM"
        self.assertEqual(self.cli.parse_review_verdict(body, "bot_pr")["verdict"], "LGTM")


class OtherReviewHeadingTests(_ParserCase):
    """An approval under another kind of review's heading is not the adversarial one."""

    OPEN = f"{TITLE} — Round 2 (`{A}`)"
    APPROVING = f"{TITLE} — Round 2 (`{A}`) — LGTM"
    REJECT = f"{TITLE} — Round 1 (`{A}`) — Changes Needed\n- B1"

    def test_a_verdict_under_another_reviews_heading_does_not_approve(self) -> None:
        for heading in (
            "## Spec review",
            "## Standards review",
            "### Security audit",
            "## Risk assessment",
            "## Spec review (round 2)",
            "## Test review 2",
            "## Spec Review:",
            "### **Standards review**",
            "# Pre-merge review [delta]",
        ):
            for verdict in ("Verdict: LGTM", "LGTM", f"**Verdict:** LGTM ({A})"):
                with self.subTest(heading=heading, verdict=verdict):
                    body = f"{self.OPEN}\nNotes on the retry path.\n{heading}\n{verdict}"
                    self.assertEqual(self._read(body)[0], "UNCLEAR")
                    self.assertFalse(self._approved([self.REJECT, body]))

    def test_the_reviews_own_sub_headings_are_not_boundaries(self) -> None:
        for heading in (
            "### Verified",
            "## Notes",
            "### 2. Legacy target kinds (review 12345)",
            "### Reviewed files",
            "## Review notes",
            "### What I audited",
            "## Checks (spec review, standards review)",
            "#### Adversarial Review notes",
        ):
            with self.subTest(heading=heading):
                body = f"{self.OPEN}\n{heading}\n- the retry path\nVerdict: LGTM"
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_an_approval_above_the_other_heading_stands(self) -> None:
        notes = "\n".join(f"- checked item {n}" for n in range(9))
        for body in (
            f"{self.APPROVING}\n## Spec review\nAll acceptance checks are met.",
            f"{self.OPEN}\nVerdict: LGTM\n## Spec review\nVerdict: LGTM",
            f"{self.OPEN}\n{notes}\nVerdict: LGTM\n## Spec review\nAll acceptance checks are met.",
            f"{self.OPEN}\nLGTM\n## Spec review\nAll acceptance checks are met.",
        ):
            with self.subTest(body=body[-50:]):
                self.assertEqual(self._read(body), ("LGTM", A))

    def test_a_late_bare_word_just_above_the_other_heading_is_not_the_last_line(self) -> None:
        # The last line of the comment's review is what counts, not the last line before
        # another review's heading: there the bare word may be a note on one part.
        notes = "\n".join(f"- checked item {n}" for n in range(9))
        for body in (
            f"{self.OPEN}\n{notes}\nLGTM\n## Spec review\nAll acceptance checks are met.",
            f"{self.OPEN}\n{notes}\n**Tests**\nLGTM\n### Security review\n"
            "1. The token is logged; this must be fixed before merge.",
        ):
            with self.subTest(body=body[-50:]):
                self.assertEqual(self._read(body)[0], "UNCLEAR")
                self.assertFalse(self._approved([self.REJECT, body]))

    def test_a_rejection_under_the_other_heading_is_still_read(self) -> None:
        for below in (
            "Verdict: CHANGES NEEDED",
            "### Blocking Issues\n- the spec says the retry must be idempotent.",
            "### Blockers\n- the spec says the retry must be idempotent.",
        ):
            with self.subTest(below=below):
                body = f"{self.APPROVING}\n## Spec review\n{below}"
                self.assertEqual(self._read(body)[0], "CHANGES_NEEDED")
                self.assertFalse(self._approved([APPROVAL, body]))

    def test_a_bot_assessment_is_read_as_before(self) -> None:
        body = f"### Bot PR Assessment (`{A}`)\n## Risk assessment\nVerdict: LGTM"
        self.assertEqual(self.cli.parse_review_verdict(body, "bot_pr")["verdict"], "LGTM")


class StillNotApprovalsTests(_ParserCase):
    def test_prose_that_sounds_like_approval(self) -> None:
        for body in (
            "The coordinator approved this.",
            "I approve the edits.",
            f"Status: adversarial review clean on {A}.",
            f"{TITLE} (`{A}`)\nThe coordinator approved this.",
            f"{TITLE} (`{A}`)\nI approve the edits.",
            f"{TITLE} (`{A}`) — LGTM (once the null check is added)",
        ):
            with self.subTest(body=body):
                self.assertNotEqual(self._read(body)[0], "LGTM")
                self.assertFalse(self._approved([body]))


if __name__ == "__main__":
    unittest.main()
