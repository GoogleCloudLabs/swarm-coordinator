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

"""Human escapes: what counts as one, and re-checking stored records.

An escape is human review feedback, after the pull request was marked ready, that led to
more work. An approval is not an escape. A commit after an approval is a follow-up, kept
out of the headline rate.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

SLUG = "acme-org/widget-api"


def at(minute: int) -> str:
    return f"2026-11-07T12:{minute:02d}:00Z"


def dt(minute: int) -> datetime:
    return datetime(2026, 11, 7, 12, minute, tzinfo=timezone.utc)


def comment(
    login: str, minute: int, body: str, *, author_association: str = "COLLABORATOR"
) -> dict[str, Any]:
    return {
        "authorAssociation": author_association,
        "author": {"login": login},
        "createdAt": at(minute),
        "body": body,
    }


def review(
    login: str, minute: int, state: str, body: str = "", *, author_association: str = "COLLABORATOR"
) -> dict[str, Any]:
    return {
        "authorAssociation": author_association,
        "author": {"login": login},
        "state": state,
        "submittedAt": at(minute),
        "body": body,
    }


def thread(login: str, minute: int, body: str, path: str = "src/app.py") -> dict[str, Any]:
    return {"path": path, "line": 3, "comments": {"nodes": [comment(login, minute, body)]}}


class HumanEscapeRulesTests(unittest.TestCase):
    """The rules, in order, through the one function every caller uses."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def classify(
        self,
        *,
        comments: list[dict[str, Any]] | None = None,
        reviews: list[dict[str, Any]] | None = None,
        threads: list[dict[str, Any]] | None = None,
        commits: list[tuple[int, bool]] | None = None,
        **over: Any,
    ) -> dict[str, Any]:
        """Ready at 12:10. `commits` are (minute, is a merge of the base branch)."""
        pr = {
            "comments": {"nodes": comments or []},
            "reviews": {"nodes": reviews or []},
            "reviewThreads": {"nodes": threads or []},
        }
        kwargs: dict[str, Any] = {
            "author_login": "worker-bot-user",
            "owner_login": "leaddev",
            "bot_logins": {"review-bot"},
            "ready_at": dt(10),
            "head_committed_at": None,
            "head_is_merge_sync": False,
            "commits": [(dt(m), merge) for m, merge in (commits or [])],
            # These tests judge wording and timing, so the owner's plain comments count
            # here. The shared-login rule has its own tests below.
            "workers_share_owner_login": False,
        }
        kwargs.update(over)
        return self.cli.detect_post_ready_human_feedback(pr, **kwargs)

    def assert_result(self, res: dict[str, Any], classification: str, rule: str = "") -> None:
        self.assertEqual((res["classification"], res["rule"]), (classification, rule), res)
        self.assertEqual(res["detected"], classification == "escape")

    def test_a_review_that_asks_for_changes_is_an_escape(self) -> None:
        res = self.classify(reviews=[review("alice", 20, "CHANGES_REQUESTED", "Totals are wrong.")])
        self.assert_result(res, "escape", "changes_requested")
        self.assertEqual(res["reviewers"], ["alice"])
        # It stays one when the same person approves after the fix.
        res = self.classify(
            reviews=[
                review("alice", 20, "CHANGES_REQUESTED", "Totals are wrong."),
                review("alice", 40, "APPROVED", "Approved. Fixed."),
            ],
            commits=[(30, False)],
        )
        self.assert_result(res, "escape", "changes_requested")

    def test_a_comment_followed_by_a_new_commit_is_an_escape(self) -> None:
        note = comment("alice", 20, "The chart legend overlaps the axis on narrow screens.")
        self.assert_result(
            self.classify(comments=[note], commits=[(30, False)]), "escape", "comment_then_commit"
        )
        # A plain "commented" review and an inline comment count the same way.
        rev = review("alice", 20, "COMMENTED", "Split refunds are off by one cent.")
        self.assert_result(
            self.classify(reviews=[rev], commits=[(30, False)]), "escape", "comment_then_commit"
        )
        inline = thread("alice", 20, "This loop skips the last row.")
        self.assert_result(
            self.classify(threads=[inline], commits=[(30, False)]), "escape", "comment_then_commit"
        )
        # No commit after it, or only a merge of the base branch, or a commit before it: no.
        self.assert_result(self.classify(comments=[note]), "none")
        self.assert_result(self.classify(comments=[note], commits=[(30, True)]), "none")
        self.assert_result(self.classify(comments=[note], commits=[(15, False)]), "none")
        # A commit after the merge is not part of this pull request's review.
        self.assert_result(
            self.classify(comments=[note], commits=[(50, False)], merged_at=dt(40)), "none"
        )
        # The head commit alone, as the open pull request list knows it, is enough.
        res = self.classify(comments=[note], commits=[], head_committed_at=dt(30))
        self.assert_result(res, "escape", "comment_then_commit")
        self.assert_result(
            self.classify(
                comments=[note], commits=[], head_committed_at=dt(30), head_is_merge_sync=True
            ),
            "none",
        )

    def test_an_approval_is_not_an_escape_and_a_commit_after_it_is_a_follow_up(self) -> None:
        approved = review(
            "alice", 20, "APPROVED", "Approved. Zero blockers. Two non-blocking notes below."
        )
        self.assert_result(self.classify(reviews=[approved]), "none")
        res = self.classify(reviews=[approved], commits=[(30, False)])
        self.assert_result(res, "follow_up", "commit_after_approval")
        self.assertEqual(res["reviewers"], ["alice"])
        # Inline notes sent with the approval belong to it.
        res = self.classify(
            reviews=[approved],
            threads=[thread("alice", 20, "Nit: this name could be shorter.")],
            commits=[(30, False)],
        )
        self.assert_result(res, "follow_up", "commit_after_approval")
        # Feedback, then a fix, then the approval: the fix answered the feedback.
        res = self.classify(
            reviews=[
                review("alice", 20, "COMMENTED", "Nice progress. Two things are still wrong."),
                review("alice", 40, "APPROVED", "Approved. Both are fixed."),
            ],
            commits=[(30, False)],
        )
        self.assert_result(res, "escape", "comment_then_commit")

    def test_an_approval_written_as_a_comment_counts_as_an_approval(self) -> None:
        # On a single-owner project the owner cannot approve their own pull request, so the
        # approval arrives as a plain comment.
        for body in (
            "LGTM, approving. CI gates pass on `abc1234`.",
            "Approved with non-blocking notes (already tracked).",
            "Looks good to merge. All ten items are in place.",
            "**Approved.** All six checks hold.",
        ):
            owner = comment("leaddev", 20, body)
            self.assert_result(self.classify(comments=[owner], author_login="leaddev"), "none")
            res = self.classify(comments=[owner], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "follow_up", "commit_after_approval")
        # An approval with a condition or a request in it is not one.
        for body in (
            "LGTM once the null check is added.",
            "Looks good, but the totals are still wrong for refunds.",
            "Approved pending the retry fix.",
            "LGTM. Please fix the typo in the README before merging.",
            "Looks good overall. Blocking: the migration drops a live column.",
            "Looks good, just fix the null check in retry.py.",
        ):
            owner = comment("leaddev", 20, body)
            res = self.classify(comments=[owner], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "escape", "comment_then_commit")

    def test_wording_alone_never_makes_an_escape_and_negated_phrases_never_match(self) -> None:
        # A request with no commit after it has not led to any work yet. It is shown as a
        # pending request on the open pull request and becomes an escape when the fix lands.
        for body in (
            "Blocking: the token is written to the log.",
            "Changes requested: the retry path drops the last item.",
            "This needs an update before merge.",
            "Please fix the rounding.",
        ):
            note = comment("alice", 20, body)
            res = self.classify(comments=[note])
            self.assert_result(res, "none")
            self.assertTrue(res["pending_request"], body)
            self.assert_result(
                self.classify(comments=[note], commits=[(30, False)]),
                "escape",
                "comment_then_commit",
            )
        # A phrase in a sentence that negates it is not even a pending request.
        for body in (
            "Two non-blocking notes for later.",
            "This is not blocking.",
            "Nothing here is blocking.",
            "No changes requested.",
            "No changes needed.",
            "Nothing needs an update before merge.",
            "None of this must fix now; it is not merge-blocking.",
            "None of my comments are blocking.",
            "Blocking: none.",
            "Changes requested: none.",
        ):
            res = self.classify(comments=[comment("alice", 20, body)])
            self.assert_result(res, "none")
            self.assertFalse(res["pending_request"], body)
        # Wording inside an approval is never read as a request.
        approved = review(
            "alice",
            20,
            "APPROVED",
            "Approved. The blocking issue from round 1 is fixed before merge.",
        )
        res = self.classify(reviews=[approved])
        self.assert_result(res, "none")
        self.assertFalse(res["pending_request"])
        # Real feedback is counted once its fix lands, whatever its wording.
        for body in (
            "Tests never ran - must fix before merge.",
            "This doesn't work on Windows please fix",
            "The Access-Control-Allow-Origin: * header must go. Please fix before merge.",
        ):
            res = self.classify(comments=[comment("alice", 20, body)], commits=[(30, False)])
            self.assert_result(res, "escape", "comment_then_commit")
        # Anything said after the merge is not review of this pull request.
        late = comment("alice", 45, "Please fix the rounding.")
        self.assert_result(
            self.classify(comments=[late], commits=[(50, False)], merged_at=dt(40)), "none"
        )

    def test_comments_written_by_workers_are_skipped(self) -> None:
        for body in (
            "## Adversarial review, Round 3 (`abc1234`): LGTM\n\nDelta reviewed.",
            "### Adversarial Review — Round 2 (`abc1234`) — Changes Needed\n\n"
            "**Blocking Issues**\n- B1: wrong total.",
            "### Fix Round 2\nPushed a fix for both blocking items.",
            "ORIGIN: CODE_BUG — fixed the rounding before merge.",
            "### Test Review — Round 1",
            "## Test Review - Round 1\n\nTESTS_CHANGES_NEEDED",
            "## Fix Round 2 (abc1234)",
            "TESTS_APPROVED @ abc1234",
            "PLAN_APPROVED",
            "[#12] TAKEOVER PR #12",
            "**ADV_REVIEW_CLEAN** `abc1234`",
        ):
            worker = comment("leaddev", 20, body)
            res = self.classify(comments=[worker], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "none")
        # Before the Ready flip, from a bot, or from an author who is not the owner: skipped.
        self.assert_result(
            self.classify(comments=[comment("alice", 5, "Please fix this.")]), "none"
        )
        self.assert_result(
            self.classify(comments=[comment("review-bot", 20, "Please fix this.")]), "none"
        )
        self.assert_result(
            self.classify(comments=[comment("worker-bot-user", 20, "Please fix this.")]), "none"
        )
        self.assert_result(
            self.classify(comments=[comment("alice", 20, "Please fix.")], ready_at=None), "none"
        )

    def test_an_inline_note_belongs_to_the_review_it_was_sent_with(self) -> None:
        # Inline notes are written while the review is being drafted, often minutes before
        # it is submitted. The code host says which review each note belongs to.
        def note(minute: int, state: str) -> dict[str, Any]:
            cm = comment("alice", minute, "This name could be shorter.")
            cm["pullRequestReview"] = {"state": state}
            return {"path": "src/app.py", "line": 3, "comments": {"nodes": [cm]}}

        approved = review("alice", 25, "APPROVED", "Approved.")
        res = self.classify(
            reviews=[approved], threads=[note(12, "APPROVED")], commits=[(30, False)]
        )
        self.assert_result(res, "follow_up", "commit_after_approval")
        res = self.classify(threads=[note(12, "COMMENTED")], commits=[(30, False)])
        self.assert_result(res, "escape", "comment_then_commit")

    def test_a_request_is_read_even_when_its_sentence_holds_a_negative_word(self) -> None:
        for body in (
            "LGTM. The lock is not released on the error path, please fix.",
            "LGTM. Tests never ran - must fix before merge.",
        ):
            owner = comment("leaddev", 20, body)
            res = self.classify(comments=[owner], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "escape", "comment_then_commit")
        waiting = comment(
            "alice", 20, "The lock is not released on error, please fix before merge."
        )
        self.assertTrue(self.classify(comments=[waiting])["pending_request"])

    def test_a_person_who_starts_a_sentence_with_an_event_word_is_still_a_person(self) -> None:
        for body in (
            "MERGED main into this and it is still red on Windows.",
            "BOUNCE this back, the totals are wrong for refunds.",
            "REOPENED: the fix did not work for the retry path.",
        ):
            owner = comment("leaddev", 20, body)
            res = self.classify(comments=[owner], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "escape", "comment_then_commit")
        for body in ("MERGED PR #12", "BOUNCE #12 `abc1234`", "REOPENED"):
            owner = comment("leaddev", 20, body)
            res = self.classify(comments=[owner], author_login="leaddev", commits=[(30, False)])
            self.assert_result(res, "none")

    def test_a_reply_in_a_thread_a_bot_started_is_not_human_feedback(self) -> None:
        # A review bot opens an inline thread; the reply under the owner's login is triage
        # of the bot's finding (often written by a worker), and the fix answers the bot.
        bot_thread = {
            "path": "src/app.py",
            "line": 3,
            "comments": {
                "nodes": [
                    comment("review-bot", 15, "[HIGH] The token count is zero on a cache hit."),
                    comment("leaddev", 20, "Confirmed real bug. Sending it back for a fix."),
                ]
            },
        }
        res = self.classify(threads=[bot_thread], author_login="leaddev", commits=[(30, False)])
        self.assert_result(res, "none")
        # The same reply in a thread a person started is still not the feedback itself:
        # only the comment that opens a thread counts.
        human_thread = {
            "path": "src/app.py",
            "line": 3,
            "comments": {
                "nodes": [
                    comment("alice", 15, "This loop skips the last row."),
                    comment("leaddev", 20, "Confirmed. Sending it back for a fix."),
                ]
            },
        }
        res = self.classify(threads=[human_thread], author_login="leaddev", commits=[(30, False)])
        self.assert_result(res, "escape", "comment_then_commit")
        self.assertEqual(res["reviewers"], ["alice"])

    def test_when_workers_share_the_owners_login_a_plain_comment_is_never_feedback(self) -> None:
        # The pull request was opened under the owner's login, so workers post as the owner.
        shared: dict[str, Any] = {"author_login": "leaddev", "workers_share_owner_login": None}
        note = "The empty state copy is wrong on small screens."
        plain = comment("leaddev", 20, note)
        self.assert_result(self.classify(comments=[plain], commits=[(30, False)], **shared), "none")
        # Unmarked worker prose under the same login is no longer a false escape.
        for body in (
            "Ready for human review (@reviewer).",
            "### Bounce Fix (abc1234)",
            "Addressed all three Round 1 findings (abc1234):",
        ):
            worker = comment("leaddev", 20, body)
            self.assert_result(
                self.classify(comments=[worker], commits=[(30, False)], **shared), "none"
            )
        # The owner's feedback counts as a review with text, or as the opener of an inline thread.
        as_review = review("leaddev", 20, "COMMENTED", note)
        res = self.classify(reviews=[as_review], commits=[(30, False)], **shared)
        self.assert_result(res, "escape", "comment_then_commit")
        self.assertEqual(res["reviewers"], ["leaddev"])
        inline = thread("leaddev", 20, note)
        self.assert_result(
            self.classify(threads=[inline], commits=[(30, False)], **shared),
            "escape",
            "comment_then_commit",
        )
        # A review with no text is the wrapper of an inline reply, not feedback.
        empty = review("leaddev", 20, "COMMENTED", "")
        self.assert_result(self.classify(reviews=[empty], commits=[(30, False)], **shared), "none")
        # Another person's plain comment still counts.
        other = comment("alice", 20, note)
        self.assert_result(
            self.classify(comments=[other], commits=[(30, False)], **shared),
            "escape",
            "comment_then_commit",
        )

    def test_the_setting_overrides_the_automatic_rule_both_ways(self) -> None:
        plain = comment("leaddev", 20, "The empty state copy is wrong on small screens.")
        # Opened by someone else, but the project says workers post as the owner.
        on = self.classify(comments=[plain], commits=[(30, False)], workers_share_owner_login=True)
        self.assert_result(on, "none")
        # Opened under the owner's login, but workers have a login of their own.
        off = self.classify(
            comments=[plain],
            commits=[(30, False)],
            author_login="leaddev",
            workers_share_owner_login=False,
        )
        self.assert_result(off, "escape", "comment_then_commit")
        # Automatic and not shared: the author is not the owner, so the owner is a person.
        auto = self.classify(
            comments=[plain], commits=[(30, False)], workers_share_owner_login=None
        )
        self.assert_result(auto, "escape", "comment_then_commit")

    def test_the_result_carries_what_it_was_decided_on(self) -> None:
        res = self.classify(
            reviews=[review("alice", 20, "COMMENTED", "The legend overlaps the axis.")],
            comments=[comment("bob", 25, "LGTM.")],
            commits=[(30, False)],
        )
        self.assert_result(res, "escape", "comment_then_commit")
        self.assertEqual(
            res["evidence"],
            [
                {
                    "kind": "review",
                    "author": "alice",
                    "state": "COMMENTED",
                    "at": at(20),
                    "approval": False,
                    "approval_basis": "",
                    "asks_for_change": False,
                    "followed_by_fix": True,
                    "fix_commit": "",
                    "fix_commit_at": at(30),
                    "fix_commit_checked": False,
                },
                {
                    "kind": "comment",
                    "author": "bob",
                    "state": "",
                    "at": at(25),
                    "approval": True,
                    "approval_basis": "wording",
                    "asks_for_change": False,
                    "followed_by_fix": True,
                    "fix_commit": "",
                    "fix_commit_at": at(30),
                    "fix_commit_checked": False,
                },
            ],
        )
        # The same decision can be made again from the evidence alone.
        self.assertEqual(
            self.cli.classify_escape_evidence(res["evidence"]),
            ("escape", "comment_then_commit"),
        )


def stored(pr: int, body: str, **extra: Any) -> dict[str, Any]:
    """An escape record as versions before 0.5.0 wrote it."""
    return {
        "ts": at(0),
        "updated_at": at(0),
        "repo_slug": SLUG,
        "pr": pr,
        "issue": pr - 100,
        "title": f"Ticket {pr}",
        "area": "area:billing",
        "human_reviewers": ["alice"],
        "reviewer_comments": [{"author": "alice", "path": None, "line": None, "body": body}],
        "fix_files": ["src/app.py"],
        "distilled": False,
        **extra,
    }


class ReclassifyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.escapes = self.runtime / "human_escapes.jsonl"
        # Most tests here leave pull requests unread on purpose. The rule that stops reading
        # after a few failures in a row has its own tests.
        patcher = mock.patch.object(self.cli, "ESCAPE_GIVE_UP_AFTER", 99)
        patcher.start()
        self.addCleanup(patcher.stop)
        rows = [
            # Recorded by hand at merge time: a review that asked for changes.
            stored(
                201, "Requesting changes on two blockers before merge: the base branch and a test."
            ),
            # An approval that said "non-blocking": the old phrase match took it for a request.
            stored(
                202,
                "Approved with non-blocking notes.",
                auto_detected=True,
                detection="action_phrase",
            ),
            # An approval, then a commit.
            stored(
                203,
                "Approved. Zero blockers.",
                auto_detected=True,
                detection="action_phrase+comment_then_commit",
            ),
            # Feedback, then a commit.
            stored(
                204,
                "The legend overlaps the axis.",
                auto_detected=True,
                detection="comment_then_commit",
            ),
            # Only a worker's own review was stored.
            stored(
                205,
                "## Adversarial review, Round 3 (`abc1234`): LGTM\n\nNothing blocking.",
                auto_detected=True,
                detection="action_phrase",
            ),
        ]
        self.escapes.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        merged = [
            {"seq": i, "ts": at(i), "issue": 100 + i, "pr": 200 + i, "event": "MERGED"}
            for i in range(1, 11)
        ]
        (self.runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in merged), encoding="utf-8"
        )

    def rows(self) -> dict[int, dict[str, Any]]:
        lines = self.escapes.read_text(encoding="utf-8").splitlines()
        return {r["pr"]: r for r in map(json.loads, lines)}

    def run_reclassify(self, *flags: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), "escapes", "--reclassify", *flags])

    def test_dry_run_prints_what_would_change_and_writes_nothing(self) -> None:
        before = self.escapes.read_text(encoding="utf-8")
        code, out, _ = self.run_reclassify("--offline", "--dry-run", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), before)
        report = json.loads(out)
        self.assertTrue(report["dry_run"])
        by_pr = {r["pr"]: r for r in report["records"]}
        self.assertEqual(
            {pr: (r["before"], r["after"], r["rule"]) for pr, r in by_pr.items()},
            {
                201: ("unclassified", "escape", "recorded_changes_requested"),
                202: ("unclassified", "not_escape", "approval"),
                203: ("unclassified", "follow_up", "commit_after_approval"),
                204: ("unclassified", "escape", "comment_then_commit"),
                205: ("unclassified", "not_escape", "worker_comment_only"),
            },
        )
        self.assertTrue(all(r["basis"] == "stored record" for r in report["records"]))
        self.assertEqual(report["changed"], 5)
        self.assertEqual(
            report["rate"],
            {
                "escapes": 2,
                "escapes_not_merged": 0,
                "follow_ups": 1,
                "not_escapes": 2,
                "merged_prs": 10,
                "rate_pct": 20,
            },
        )

    def test_reclassify_saves_the_result_and_a_second_run_changes_nothing(self) -> None:
        code, out, _ = self.run_reclassify("--offline")
        self.assertEqual(code, 0)
        self.assertIn("PR #202: unclassified -> not_escape (approval)", out)
        self.assertIn("Human escapes: 2 of 10 merged PRs (20%)", out)
        self.assertIn("5 of 5 stored records changed.", out)
        rows = self.rows()
        self.assertEqual(len(rows), 5, "no record is ever removed")
        self.assertEqual(rows[202]["classification"], "not_escape")
        self.assertEqual(rows[203]["classification"], "follow_up")
        self.assertEqual(rows[204]["rule"], "comment_then_commit")
        self.assertEqual(rows[201]["classifier"], self.cli.ESCAPE_CLASSIFIER_VERSION)
        self.assertEqual(rows[201]["reviewer_comments"][0]["author"], "alice", "the rest is kept")
        saved = self.escapes.read_text(encoding="utf-8")
        code, out, _ = self.run_reclassify("--offline")
        self.assertEqual(code, 0)
        self.assertIn("0 of 5 stored records changed.", out)
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), saved)

    def test_reclassify_reads_the_pull_request_again_when_it_can(self) -> None:
        # The stored text of 201 reads like a request, but the review on the code host was
        # an approval. 204's comment was followed only by a merge of the base branch.
        facts = {
            201: {
                "reviews": [
                    review("alice", 20, "APPROVED", "Requesting changes ... never mind, approved.")
                ],
                "commits": [],
            },
            202: {
                "reviews": [review("alice", 20, "APPROVED", "Approved with non-blocking notes.")],
                "commits": [],
            },
            203: {
                "reviews": [review("alice", 20, "CHANGES_REQUESTED", "Wrong totals.")],
                "commits": [(dt(30), False)],
            },
            204: {
                "comments": [comment("alice", 20, "The legend overlaps the axis.")],
                "commits": [(dt(30), True)],
            },
        }

        def fake_fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num not in facts:
                return None
            f = facts[pr_num]
            return {
                "pr": {
                    "comments": {"nodes": f.get("comments", [])},
                    "reviews": {"nodes": f.get("reviews", [])},
                    "reviewThreads": {"nodes": []},
                },
                "author_login": "worker-bot-user",
                "ready_at": dt(10),
                "merged_at": dt(50),
                "commits": f["commits"],
            }

        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fake_fetch):
            code, out, _ = self.run_reclassify("--json")
        self.assertEqual(code, 3)
        report = json.loads(out)
        by_pr = {r["pr"]: (r["after"], r["rule"], r["basis"]) for r in report["records"]}
        self.assertEqual(by_pr[201], ("not_escape", "approval", "pull request"))
        self.assertEqual(by_pr[202], ("not_escape", "approval", "pull request"))
        self.assertEqual(by_pr[203], ("escape", "changes_requested", "pull request"))
        self.assertEqual(by_pr[204], ("not_escape", "no_feedback_led_to_work", "pull request"))
        # A pull request that could not be read falls back to the stored record and says so.
        self.assertEqual(by_pr[205], ("not_escape", "worker_comment_only", "stored record"))
        self.assertEqual(self.rows()[203]["evidence"][0]["state"], "CHANGES_REQUESTED")

        # With the evidence saved, the next run needs no network at all.
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=AssertionError):
            code, out, _ = self.run_reclassify("--offline")
        self.assertEqual(code, 0)
        self.assertIn("PR #203: escape (changes_requested), unchanged", out)

    def test_a_record_found_empty_on_the_code_host_stays_decided(self) -> None:
        # Nobody but workers wrote on 204: the re-check saves an empty evidence list. A later
        # run that cannot reach the code host must not fall back to the old detection.
        def no_people(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num != 204:
                return None
            empty = {
                "comments": {"nodes": []},
                "reviews": {"nodes": []},
                "reviewThreads": {"nodes": []},
            }
            return {
                "pr": empty,
                "author_login": "x",
                "ready_at": dt(10),
                "merged_at": dt(50),
                "commits": [],
            }

        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=no_people):
            self.assertEqual(self.run_reclassify()[0], 3)
        self.assertEqual(self.rows()[204]["classification"], "not_escape")
        self.assertEqual(self.run_reclassify("--offline")[0], 0)
        self.assertEqual(self.rows()[204]["classification"], "not_escape")

    def test_a_save_keeps_every_line_it_did_not_change(self) -> None:
        other = json.dumps(stored(900, "LGTM.", repo_slug="acme-org/other"), separators=(",", ":"))
        odd = json.dumps({**stored(206, "The legend overlaps."), "pr": "PR-206"})
        with self.escapes.open("a", encoding="utf-8") as fh:
            fh.write(other + "\n")
            fh.write('{"pr": 207, "repo_slug": "acme-org/widget-api", "reviewer_comm\n')
            fh.write("[1, 2]\n")
            fh.write(odd + "\n")
        before = self.escapes.read_text(encoding="utf-8")
        code, out, _ = self.run_reclassify("--offline", "--json")
        self.assertEqual(code, 0)
        report = json.loads(out)
        self.assertEqual(report["unreadable_lines"], 2)
        lines = self.escapes.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 9, "nothing is dropped, readable or not")
        self.assertIn(other, lines, "another project's row is kept byte for byte")
        self.assertIn('{"pr": 207, "repo_slug": "acme-org/widget-api", "reviewer_comm', lines)
        self.assertIn("[1, 2]", lines)
        backups = [
            p
            for p in self.runtime.iterdir()
            if p.name.startswith("human_escapes.jsonl.before-reclassify")
        ]
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding="utf-8"), before)

    def test_two_rows_for_one_pull_request_are_each_decided_on_their_own(self) -> None:
        extra = stored(204, "LGTM.", auto_detected=True, detection="action_phrase")
        with self.escapes.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(extra) + "\n")
        code, out, _ = self.run_reclassify("--offline", "--json")
        self.assertEqual(code, 0)
        both = [(r["after"], r["rule"]) for r in json.loads(out)["records"] if r["pr"] == 204]
        self.assertEqual(both, [("escape", "comment_then_commit"), ("not_escape", "approval")])
        lines = [json.loads(ln) for ln in self.escapes.read_text(encoding="utf-8").splitlines()]
        saved = [r["classification"] for r in lines if r["pr"] == 204]
        self.assertEqual(saved, ["escape", "not_escape"])
        code, out, _ = self.run_reclassify("--offline", "--json")
        self.assertEqual(json.loads(out)["changed"], 0)

    def test_every_save_keeps_its_own_backup_and_handled_records_stay_handled(self) -> None:
        rows = self.rows()
        rows[201]["distilled"] = True
        rows[201]["distilled_at"] = at(30)
        original = "".join(json.dumps(r) + "\n" for r in rows.values())
        self.escapes.write_text(original, encoding="utf-8")
        self.assertEqual(self.run_reclassify("--offline")[0], 0)
        after_first = self.escapes.read_text(encoding="utf-8")
        row = self.rows()[201]
        self.assertEqual((row["distilled"], row["distilled_at"]), (True, at(30)))
        self.assertEqual(row["classification"], "escape")

        def changed(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num != 201:
                return None
            node = {
                "comments": {"nodes": []},
                "reviews": {"nodes": [review("alice", 20, "APPROVED", "Approved.")]},
                "reviewThreads": {"nodes": []},
            }
            return {
                "pr": node,
                "author_login": "x",
                "ready_at": dt(10),
                "merged_at": dt(50),
                "commits": [],
            }

        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=changed):
            self.assertEqual(self.run_reclassify()[0], 3)
        self.assertTrue(self.rows()[201]["distilled"])
        backups = sorted(
            p
            for p in self.runtime.iterdir()
            if p.name.startswith("human_escapes.jsonl.before-reclassify")
        )
        self.assertEqual(len(backups), 2)
        texts = {p.read_text(encoding="utf-8") for p in backups}
        self.assertEqual(texts, {original, after_first})

    def test_a_record_decided_when_it_was_made_keeps_its_answer_offline(self) -> None:
        # `record-escape` saw a formal request for changes with no text. The row says so
        # and holds no comment to judge again.
        row = {**stored(208, ""), "reviewer_comments": [], "classification": "escape"}
        row.update({"rule": "changes_requested", "classifier": self.cli.ESCAPE_CLASSIFIER_VERSION})
        with self.escapes.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row) + "\n")
        code, out, _ = self.run_reclassify("--offline", "--json")
        self.assertEqual(code, 0)
        rec = next(r for r in json.loads(out)["records"] if r["pr"] == 208)
        self.assertEqual(
            (rec["after"], rec["rule"], rec["changed"]), ("escape", "changes_requested", False)
        )

    def sweep_facts(self) -> Any:
        """Merged pull requests 209 and 210 have no stored record; 210 had a change request."""

        def fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            reviews = {
                209: [review("alice", 20, "APPROVED", "Approved.")],
                210: [review("alice", 20, "CHANGES_REQUESTED", "The base branch is wrong.")],
            }.get(pr_num)
            if reviews is None:
                return None
            node = {
                "comments": {"nodes": []},
                "reviews": {"nodes": reviews},
                "reviewThreads": {"nodes": []},
            }
            return {
                "pr": node,
                "author_login": "worker-bot-user",
                "ready_at": dt(10),
                "merged_at": dt(50),
                "commits": [],
                "title": f"Ticket {pr_num}",
                "head_oid": "f" * 40,
            }

        return mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fetch)

    def test_the_sweep_adds_records_for_merged_pull_requests_that_have_none(self) -> None:
        before = self.escapes.read_text(encoding="utf-8")
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged", "--dry-run", "--json")
        self.assertEqual(code, 0)
        report = json.loads(out)
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), before)
        self.assertEqual(
            [(a["pr"], a["after"], a["rule"]) for a in report["added"]],
            [(210, "escape", "changes_requested")],
        )
        self.assertEqual(report["rate"]["escapes"], 3)
        self.assertEqual(report["rate"]["rate_pct"], 30)

        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged")
        self.assertEqual(code, 3)
        self.assertIn("Added by the sweep: PR #210: escape (changes_requested)", out)
        self.assertIn("Human escapes: 3 of 10 merged PRs (30%)", out)
        row = self.rows()[210]
        self.assertEqual((row["classification"], row["found_by"]), ("escape", "sweep"))
        self.assertEqual((row["issue"], row["title"]), (110, "Ticket 210"))
        self.assertEqual(row["human_reviewers"], ["alice"])
        self.assertTrue(row["distilled"], "an old pull request is not handed out for distilling")
        self.assertNotIn(209, self.rows(), "an approval makes no record")
        saved = self.escapes.read_text(encoding="utf-8")
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged", "--json")
        self.assertEqual(json.loads(out)["added"], [])
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), saved)

    def test_the_sweep_can_leave_its_records_to_be_handled(self) -> None:
        with self.sweep_facts():
            code, _, _ = self.run_reclassify("--all-merged", "--leave-unhandled")
        self.assertEqual(code, 3)
        row = self.rows()[210]
        self.assertFalse(row["distilled"])
        self.assertNotIn("distilled_at", row)

    def test_the_sweep_needs_the_code_host_and_reclassify(self) -> None:
        for flags in (
            ("--reclassify", "--all-merged", "--offline"),
            ("--all-merged",),
            ("--leave-unhandled",),
        ):
            code, _, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "escapes", *flags])
            self.assertNotEqual(code, 0, flags)
            self.assertTrue(err.strip(), flags)

    def every_pull_request_approved(self) -> Any:
        """Every pull request can be read, and each one was approved with no request."""

        def fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            node = {
                "comments": {"nodes": []},
                "reviews": {"nodes": [review("alice", 20, "APPROVED", "Approved.")]},
                "reviewThreads": {"nodes": []},
            }
            return {
                "pr": node,
                "author_login": "worker-bot-user",
                "ready_at": dt(10),
                "merged_at": dt(50),
                "commits": [],
                "title": f"Ticket {pr_num}",
                "head_oid": "",
            }

        return mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fetch)

    def test_a_finished_sweep_is_recorded_even_when_it_adds_nothing(self) -> None:
        marker = self.runtime / "escape_sweep.json"
        with self.every_pull_request_approved():
            code, out, _ = self.run_reclassify("--all-merged", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["added"], [])
        self.assertTrue(json.loads(out)["sweep_recorded"])
        saved = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(saved["repo_slug"], "acme-org/widget-api")
        self.assertEqual(saved["merged_prs"], 10)
        self.assertEqual(saved["classifier"], self.cli.ESCAPE_CLASSIFIER_VERSION)
        self.assertRegex(saved["swept_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

    def test_a_dry_run_or_a_run_without_the_sweep_is_not_recorded_as_one(self) -> None:
        marker = self.runtime / "escape_sweep.json"
        with self.every_pull_request_approved():
            code, out, _ = self.run_reclassify("--all-merged", "--dry-run", "--json")
            self.assertEqual(code, 0)
            self.assertFalse(json.loads(out)["sweep_recorded"])
            self.assertFalse(marker.exists(), "a dry run saves nothing")
            self.assertEqual(self.run_reclassify()[0], 0)
            self.assertFalse(marker.exists(), "re-checking stored records is not a sweep")
        self.assertEqual(self.run_reclassify("--offline")[0], 0)
        self.assertFalse(marker.exists())

    def test_a_sweep_that_could_not_read_every_pull_request_is_not_recorded(self) -> None:
        marker = self.runtime / "escape_sweep.json"
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged", "--json")
        self.assertEqual(code, 3)
        self.assertFalse(json.loads(out)["sweep_recorded"])
        self.assertFalse(marker.exists())
        # The run that finishes the job records it.
        with self.every_pull_request_approved():
            self.assertEqual(self.run_reclassify("--all-merged")[0], 0)
        self.assertTrue(marker.is_file())

    def test_a_dry_run_sweep_says_what_would_be_added(self) -> None:
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged", "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("Would be added by the sweep: PR #210: escape (changes_requested)", out)
        self.assertIn("1 record would be added by the sweep and marked as already handled.", out)
        self.assertIn("of 5 stored records would change (dry run: nothing was saved).", out)
        self.assertNotIn("Added by the sweep", out)
        self.assertNotIn("added by the sweep,", out)
        self.assertNotRegex(out, r"records? changed")
        self.assertNotIn(210, self.rows())
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged", "--dry-run", "--leave-unhandled")
        self.assertIn("1 record would be added by the sweep and left to be handled.", out)

    def test_a_real_sweep_says_what_was_added(self) -> None:
        with self.sweep_facts():
            code, out, _ = self.run_reclassify("--all-merged")
        self.assertEqual(code, 3)
        self.assertIn("Added by the sweep: PR #210: escape (changes_requested)", out)
        self.assertIn("1 record added by the sweep and marked as already handled.", out)
        self.assertIn("of 5 stored records changed.", out)
        self.assertNotIn("would", out)

    def test_feedback_before_the_first_hand_over_is_not_an_escape(self) -> None:
        # 209 was opened ready by hand and reviewed by a person before the swarm took it on
        # and handed it over (TAKEOVER at 12:30). 210 was reviewed after its hand-over.
        with (self.runtime / "transitions.jsonl").open("a", encoding="utf-8") as fh:
            for pr, minute in ((209, 30), (210, 15), (210, 45)):
                row = {
                    "seq": 50 + minute,
                    "ts": at(minute),
                    "issue": pr - 100,
                    "pr": pr,
                    "event": "TAKEOVER",
                }
                fh.write(json.dumps(row) + "\n")

        def fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num not in (209, 210):
                return None
            asked = review("alice", 20, "CHANGES_REQUESTED", "The base branch is wrong.")
            node = {
                "comments": {"nodes": []},
                "reviews": {"nodes": [asked]},
                "reviewThreads": {"nodes": []},
            }
            return {
                "pr": node,
                "author_login": "worker-bot-user",
                "ready_at": dt(5),
                "merged_at": dt(50),
                "commits": [],
                "title": "",
                "head_oid": "",
            }

        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fetch):
            code, out, _ = self.run_reclassify("--all-merged", "--dry-run", "--json")
        self.assertEqual(code, 0)
        self.assertEqual([a["pr"] for a in json.loads(out)["added"]], [210])

    def test_the_rate_counts_escapes_on_merged_pull_requests_only(self) -> None:
        # 204 is an escape but its merge is not on record; 201's merge is.
        merged = [
            {"seq": 1, "ts": at(1), "issue": 101, "pr": 201, "event": "MERGED"},
            {"seq": 2, "ts": at(2), "issue": 101, "pr": None, "event": "MERGED"},
            {"seq": 3, "ts": at(3), "issue": 150, "pr": None, "event": "MERGED"},
        ]
        (self.runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in merged), encoding="utf-8"
        )
        code, out, _ = self.run_reclassify("--offline", "--dry-run", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(
            json.loads(out)["rate"],
            {
                "escapes": 1,
                "escapes_not_merged": 1,
                "follow_ups": 1,
                "not_escapes": 2,
                "merged_prs": 2,
                "rate_pct": 50,
            },
        )
        code, out, _ = self.run_reclassify("--offline", "--dry-run")
        self.assertIn("Human escapes: 1 of 2 merged PRs (50%)", out)
        self.assertIn("1 more on a pull request with no merge on record", out)

    def test_dry_run_and_offline_need_reclassify(self) -> None:
        before = self.escapes.read_text(encoding="utf-8")
        for flag in ("--dry-run", "--offline"):
            argv = ["--repo-dir", str(self.repo), "escapes", "--mark-distilled", "201", flag]
            code, _, err = run_cli(self.cli, argv)
            self.assertNotEqual(code, 0)
            self.assertIn("--reclassify", err)
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), before)

    def test_a_recorded_escape_is_never_lowered_by_a_later_look(self) -> None:
        record = self.cli.auto_record_human_escape
        common: dict[str, Any] = {
            "pr_num": 301,
            "issue_num": 201,
            "title": "Ticket",
            "area": "area:billing",
            "head_oid": "a" * 40,
            "adv_lgtm_oid": "abc1234",
            "reviewers": ["alice"],
            "fix_files": ["src/app.py"],
            "detection": "comment_then_commit",
        }
        note = [{"author": "alice", "path": None, "line": None, "body": "Wrong totals."}]
        self.assertTrue(
            record(
                self.repo,
                SLUG,
                comments=note,
                classification="escape",
                rule="comment_then_commit",
                evidence=[],
                **common,
            )
        )
        # Later the same person approves and one more commit lands: by then it looks like a
        # follow-up, but the escape already happened.
        later = [{"author": "alice", "path": None, "line": None, "body": "Approved."}]
        record(
            self.repo,
            SLUG,
            comments=later,
            classification="follow_up",
            rule="commit_after_approval",
            evidence=[],
            **common,
        )
        row = self.rows()[301]
        self.assertEqual((row["classification"], row["rule"]), ("escape", "comment_then_commit"))
        self.assertEqual(len(row["reviewer_comments"]), 2)


class InitSweepFileTests(unittest.TestCase):
    """`init` notes a sweep for a project with no merged pull requests on record.

    Such a project has nothing to sweep: every merge from then on is watched as it
    happens, so the Scorecard never shows the dash for it.
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.marker = self.runtime / "escape_sweep.json"

    def init(self, *flags: str) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["init", "--repo", str(self.repo), "--json", *flags])
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_a_new_project_gets_the_sweep_file(self) -> None:
        payload = self.init()
        self.assertIn(".agents/coordinator/runtime/escape_sweep.json", payload["created"])
        saved = json.loads(self.marker.read_text(encoding="utf-8"))
        self.assertEqual(saved["repo_slug"], SLUG)
        self.assertEqual(saved["merged_prs"], 0)
        self.assertEqual(saved["written_by"], "init")
        self.assertEqual(saved["classifier"], self.cli.ESCAPE_CLASSIFIER_VERSION)
        self.assertRegex(saved["swept_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        # A second run leaves the file as it is and does not list it again.
        before = self.marker.read_text(encoding="utf-8")
        payload = self.init()
        self.assertNotIn(".agents/coordinator/runtime/escape_sweep.json", payload["created"])
        self.assertEqual(self.marker.read_text(encoding="utf-8"), before)

    def test_a_project_with_merged_pull_requests_gets_no_file(self) -> None:
        merged = {"seq": 1, "ts": at(1), "issue": 101, "pr": 201, "event": "MERGED"}
        for name, row in (
            ("transitions.jsonl", merged),
            ("archive.jsonl", {**merged, "archive_kind": "transition"}),
            # Merged with no pull request on record.
            ("transitions.jsonl", {**merged, "pr": None}),
        ):
            self.runtime.mkdir(parents=True, exist_ok=True)
            for old in self.runtime.glob("*.jsonl"):
                old.unlink()
            (self.runtime / name).write_text(json.dumps(row) + "\n", encoding="utf-8")
            payload = self.init()
            self.assertFalse(self.marker.exists(), name)
            self.assertNotIn(".agents/coordinator/runtime/escape_sweep.json", payload["created"])

    def test_a_merged_row_in_the_board_history_counts_as_a_merge(self) -> None:
        self.runtime.mkdir(parents=True, exist_ok=True)
        rows = [
            {"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": [SLUG]},
            {"key": f"{SLUG}#7", "repoSlug": SLUG, "issue": 7, "gate": 6, "merged": True},
        ]
        (self.runtime / "board_ledger.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )
        self.init()
        self.assertFalse(self.marker.exists())
        # A history with open tickets only is still a project with nothing merged.
        rows[1].update({"gate": 3, "merged": False})
        (self.runtime / "board_ledger.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )
        self.init()
        self.assertTrue(self.marker.is_file())

    def test_init_never_replaces_a_sweep_file_and_force_does_not_either(self) -> None:
        self.runtime.mkdir(parents=True, exist_ok=True)
        kept = json.dumps({"swept_at": at(5), "repo_slug": SLUG, "merged_prs": 9, "classifier": 3})
        self.marker.write_text(kept, encoding="utf-8")
        self.init("--force")
        self.assertEqual(self.marker.read_text(encoding="utf-8"), kept)

    def test_a_project_with_no_remote_yet_gets_a_file_that_names_no_project(self) -> None:
        # The address of the project is not known yet, so the file must not name a made-up
        # one: the board would then refuse it once the real address is set.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = Path(tmp.name) / "my-app"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        code, _, err = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
        self.assertEqual(code, 0, err)
        marker = repo / ".agents" / "coordinator" / "runtime" / "escape_sweep.json"
        self.assertEqual(json.loads(marker.read_text(encoding="utf-8"))["repo_slug"], "")

    def test_a_record_that_cannot_be_read_is_not_taken_for_no_merges(self) -> None:
        self.runtime.mkdir(parents=True, exist_ok=True)
        (self.runtime / "transitions.jsonl").mkdir()
        self.init()
        self.assertFalse(self.marker.exists())
        (self.runtime / "transitions.jsonl").rmdir()
        # A line that is cut short may have been a merge.
        (self.runtime / "transitions.jsonl").write_text(
            '{"seq": 1, "event": "MER', encoding="utf-8"
        )
        self.init()
        self.assertFalse(self.marker.exists())


class RecordEscapeTests(unittest.TestCase):
    """`record-escape`, run at merge time, on inline requests."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def record(
        self,
        node: dict[str, Any],
        *,
        issue_labels: list[str] | None = None,
    ) -> dict[str, Any]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        return self._record_in_repo(repo, node, issue_labels=issue_labels)

    def _record_in_repo(
        self,
        repo: Path,
        node: dict[str, Any],
        *,
        issue_labels: list[str] | None = None,
    ) -> dict[str, Any]:
        def fake_gql(query: str, **_: Any) -> dict[str, Any]:
            if "issue(number:" in query:
                return {
                    "data": {
                        "repository": {
                            "issue": {
                                "number": 2,
                                "labels": {
                                    "nodes": [{"name": lbl} for lbl in (issue_labels or [])]
                                },
                            }
                        }
                    }
                }
            return {"data": {"repository": {"pullRequest": node}}}

        with mock.patch.object(self.cli, "gql", side_effect=fake_gql):
            code, out, err = run_cli(
                self.cli, ["--repo-dir", str(repo), "record-escape", "--pr", "12", "--json"]
            )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def node(
        self,
        *,
        reviews: list[dict[str, Any]],
        threads: list[dict[str, Any]],
        head: str,
        commits: list[int] | None = None,
        files: list[str] | None = None,
    ) -> dict[str, Any]:
        lgtm = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified."
        extra: dict[str, Any] = {}
        if commits is not None:
            extra["mergedAt"] = at(55)
            extra["commits"] = {
                "nodes": [
                    {
                        "commit": {
                            "oid": f"c{m}",
                            "committedDate": at(m),
                            "parents": {"totalCount": 1},
                        }
                    }
                    for m in commits
                ]
            }
        return {
            **extra,
            "number": 12,
            "title": "Ticket 12",
            "body": "Closes #2",
            "state": "MERGED",
            "merged": True,
            "headRefName": "feat/2",
            "headRefOid": head,
            "author": {"login": "worker-bot-user"},
            "comments": {
                "nodes": [
                    comment("worker-bot-user", 0, lgtm.format(k=1, sha="aaa1111")),
                    comment("worker-bot-user", 40, lgtm.format(k=2, sha=head[:7])),
                ]
            },
            "reviews": {"nodes": reviews},
            "reviewThreads": {"nodes": threads},
            "files": {"nodes": [{"path": p} for p in (files or ["src/app.py"])]},
        }

    def test_an_inline_request_fixed_and_approved_again_is_recorded(self) -> None:
        # After the fix the new head gets its own adversarial approval, as the process
        # requires. The request still led to work.
        res = self.record(
            self.node(
                reviews=[],
                threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
                head="bbb2222" + "0" * 33,
            )
        )
        self.assertTrue(res["recorded"])
        self.assertEqual(res["escape"]["classification"], "escape")
        self.assertEqual(res["escape"]["rule"], "comment_then_commit")

    def test_with_commit_times_the_request_must_be_followed_by_a_commit(self) -> None:
        head = "bbb2222" + "0" * 33
        ask = thread("bob", 20, "The retry loop never backs off, please fix.")
        # Request, fix, then the same person approves: an escape.
        fixed = self.record(
            self.node(
                reviews=[review("bob", 50, "APPROVED", "Approved.")],
                threads=[ask],
                head=head,
                commits=[5, 30],
            )
        )
        self.assertTrue(fixed["recorded"])
        self.assertEqual(fixed["escape"]["rule"], "comment_then_commit")
        # A question with no commit after it led to no work, whatever was approved before.
        asked = self.record(self.node(reviews=[], threads=[ask], head=head, commits=[5, 8]))
        self.assertFalse(asked["recorded"])

    def test_recording_again_keeps_the_cause_and_unreadable_lines(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        runtime = repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        cut_short = '{"repo_slug": "acme-org/widget-api", "pr": 77, "iss'
        (runtime / "human_escapes.jsonl").write_text(cut_short + "\n", encoding="utf-8")
        node = self.node(
            reviews=[],
            threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
            head="bbb2222" + "0" * 33,
        )
        answer = {"data": {"repository": {"pullRequest": node}}}
        argv = ["--repo-dir", str(repo)]
        with mock.patch.object(self.cli, "gql", return_value=answer):
            self.assertEqual(run_cli(self.cli, [*argv, "record-escape", "--pr", "12"])[0], 0)
            set_cause = [*argv, "escapes", "--set-cause", "12", "--cause", "process"]
            self.assertEqual(run_cli(self.cli, set_cause)[0], 0)
            self.assertEqual(run_cli(self.cli, [*argv, "record-escape", "--pr", "12"])[0], 0)
        lines = (runtime / "human_escapes.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertIn(cut_short, lines, "a line that cannot be read is kept")
        rows = [json.loads(ln) for ln in lines if ln != cut_short]
        self.assertEqual([(r["pr"], r.get("cause")) for r in rows], [(12, "process")])

    def test_an_inline_note_with_no_commit_after_the_approval_is_not(self) -> None:
        res = self.record(
            self.node(
                reviews=[],
                threads=[thread("bob", 20, "Nit: this name could be shorter.")],
                head="aaa1111" + "0" * 33,
            )
        )
        self.assertFalse(res["recorded"])

    def test_notes_sent_with_an_approval_belong_to_it_but_later_ones_do_not(self) -> None:
        approved = review("bob", 20, "APPROVED", "Approved.")
        with_approval = self.record(
            self.node(
                reviews=[approved],
                threads=[thread("bob", 20, "Nit: this name could be shorter.")],
                head="bbb2222" + "0" * 33,
            )
        )
        self.assertFalse(with_approval["recorded"])
        later = self.record(
            self.node(
                reviews=[approved],
                threads=[thread("bob", 30, "On a second look the retry loop never backs off.")],
                head="bbb2222" + "0" * 33,
            )
        )
        self.assertTrue(later["recorded"])

    def test_two_area_labels_choose_the_label_matching_most_fix_files(self) -> None:
        # Both labels on the issue: area:docs matches docs/ and README.md; area:cli sorts
        # first lexicographically, so only changed-file matching can pick area:docs.
        res = self.record(
            self.node(
                reviews=[],
                threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
                head="bbb2222" + "0" * 33,
                files=["docs/triage.md", "README.md"],
            ),
            issue_labels=["area:cli", "area:docs"],
        )
        self.assertEqual(res["escape"]["area"], "area:docs")

        # Folder-segment match: area:billing matches server/billing/refund.py even though
        # infer_area_slug guesses "server" for .py files.
        res_folder = self.record(
            self.node(
                reviews=[],
                threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
                head="bbb2222" + "0" * 33,
                files=["server/billing/refund.py"],
            ),
            issue_labels=["area:alpha", "area:billing"],
        )
        self.assertEqual(res_folder["escape"]["area"], "area:billing")

        # Single-file infer_area_slug match (case-insensitive Area:*): web/src/App.tsx -> frontend.
        res_infer = self.record(
            self.node(
                reviews=[],
                threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
                head="bbb2222" + "0" * 33,
                files=["components/Button.tsx"],
            ),
            issue_labels=["area:alpha", "Area:Frontend"],
        )
        self.assertEqual(res_infer["escape"]["area"], "Area:Frontend")

        # Tie (1 match each) and no-match (0 matches each) fall back lexicographically.
        for files in (["docs/triage.md", "cli/main.py"], ["scripts/check.sh"]):
            res_tie = self.record(
                self.node(
                    reviews=[],
                    threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
                    head="bbb2222" + "0" * 33,
                    files=files,
                ),
                issue_labels=["area:docs", "area:cli"],
            )
            self.assertEqual(res_tie["escape"]["area"], "area:cli")

    def test_fix_files_subset_overrides_broader_pr_changed_files_for_area_choice(self) -> None:
        from _support import commit_file

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        adv_oid = commit_file(repo, "docs/guide.md", "# guide\n", "docs before lgtm")
        head_oid = commit_file(
            repo, "server/api/refund.py", "def refund():\n    pass\n", "fix server"
        )
        # area:docs sorts before area:server lexicographically, and PR changed_files has
        # two docs files vs one server file. Only fix_files (server/api/refund.py) picks
        # area:server.
        node = self.node(
            reviews=[],
            threads=[thread("bob", 20, "The retry loop never backs off, please fix.")],
            head=head_oid,
            files=["docs/guide.md", "docs/api.md", "server/api/refund.py"],
        )
        node["comments"]["nodes"][0]["body"] = (
            f"### Adversarial Review — Round 1 (`{adv_oid[:7]}`) — LGTM\n\nVerified."
        )
        res = self._record_in_repo(repo, node, issue_labels=["area:docs", "area:server"])
        self.assertEqual(res["escape"]["fix_files"], ["server/api/refund.py"])
        self.assertEqual(res["escape"]["area"], "area:server")


if __name__ == "__main__":
    unittest.main()


class ScorecardTextTests(unittest.TestCase):
    """The Scorecard command's text when there is no escape rate yet."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_empty_gate4_sample_never_prints_literal_none_percent(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        card = {
            "ok": True,
            "window": "all",
            "kpis": {
                "trackedTickets": 0,
                "cleanPassRatePct": None,
                "bounceRatePct": None,
                "humanEscapes": {"ratePct": 0, "escapes": 0, "mergedPrs": 0, "rateReason": ""},
            },
        }
        done = mock.Mock(returncode=0, stdout=json.dumps(card), stderr="")
        with mock.patch.object(self.cli.subprocess, "run", return_value=done):
            code, out, err = run_cli(self.cli, ["--repo-dir", str(repo), "scorecard"])
        self.assertEqual(code, 0, err)
        self.assertNotIn("None%", out)
        self.assertIn("clean first pass —, bounce —", out)

    def test_legacy_row_with_empty_repo_slug_updates_in_place_without_duplicating(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        runtime = repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        escapes = runtime / "human_escapes.jsonl"
        escapes.write_text(
            json.dumps({"repo_slug": "", "pr": 301, "issue": 201, "cause": "process"}) + "\n",
            encoding="utf-8",
        )
        self.cli.auto_record_human_escape(
            repo,
            SLUG,
            pr_num=301,
            issue_num=201,
            title="Ticket",
            area="area:billing",
            head_oid="a" * 40,
            adv_lgtm_oid="abc1234",
            reviewers=["alice"],
            comments=[{"author": "alice", "path": None, "line": None, "body": "Fix totals."}],
            fix_files=["src/app.py"],
            detection="comment_then_commit",
            classification="escape",
            rule="comment_then_commit",
            evidence=[],
        )
        lines = [ln for ln in escapes.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1, "legacy empty-slug row must be updated in place")
        self.assertEqual(json.loads(lines[0]).get("cause"), "process")

    def test_no_rate_is_printed_while_records_are_unclassified(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        reason = "45 escape records have not been re-checked, so there is no rate yet."
        card = {
            "ok": True,
            "window": "all",
            "kpis": {
                "trackedTickets": 3,
                "humanEscapes": {"ratePct": None, "unclassified": 45, "rateReason": reason},
                "humanEscapeRatePct": None,
            },
        }
        done = mock.Mock(returncode=0, stdout=json.dumps(card), stderr="")
        with (
            mock.patch.object(self.cli.subprocess, "run", return_value=done),
            mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
        ):
            code, out, _ = run_cli(self.cli, ["--repo-dir", str(repo), "scorecard"])
        self.assertEqual(code, 0)
        self.assertIn("human escapes: no rate yet", out)
        self.assertIn(reason, out)
        self.assertNotIn("0%", out.split("human escapes")[1].splitlines()[0])
