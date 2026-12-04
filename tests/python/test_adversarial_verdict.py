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

"""How adversarial review verdict comments are read.

The rules under test: the newest verdict comment for the current commit wins, approval
needs an explicit approval line, quoted lines and code blocks are ignored, and every
comment on the pull request is read.
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    commit_file,
    enrich_rows,
    load_cli,
    make_repo,
    pr_node,
    review_comment,
)

LGTM = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
CHANGES = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: CODE_BUG\n\n**Blocking Issues**\n- **B1:** the retry path drops the last item.\n"
)


class OnHeadBase(unittest.TestCase):
    """A repository with one pull request head commit. Holds no tests of its own."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('hi')\n", "feat: app")
        self.short = self.head[:7]

    def _row(self, comments: list[dict]) -> dict[str, Any]:
        rows = enrich_rows(self.cli, self.repo, [pr_node(7, self.head, comments=comments)])
        return rows[0]


class VerdictOnHeadTests(OnHeadBase):
    def test_approval_on_head_is_read(self) -> None:
        row = self._row(
            [review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")]
        )
        self.assertTrue(row["adv_lgtm_on_head"])
        self.assertTrue(row["effective_adv_lgtm"])
        self.assertEqual(row["last_adv_review_verdict"], "LGTM")

    def test_approve_then_reject_on_same_commit_is_not_approved(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(CHANGES.format(k=2, sha=self.short), at="2026-11-07T12:30:00Z"),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["effective_adv_lgtm"])
        self.assertEqual(row["last_adv_review_verdict"], "CHANGES_NEEDED")

    def test_newest_comment_wins_even_when_listed_out_of_order(self) -> None:
        row = self._row(
            [
                review_comment(CHANGES.format(k=2, sha=self.short), at="2026-11-07T12:30:00Z"),
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_reject_then_approve_on_same_commit_is_approved(self) -> None:
        row = self._row(
            [
                review_comment(CHANGES.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(LGTM.format(k=2, sha=self.short), at="2026-11-07T12:30:00Z"),
            ]
        )
        self.assertTrue(row["adv_lgtm_on_head"])
        self.assertEqual(row["adv_consecutive_failures"], 0)

    def test_heading_with_no_verdict_is_not_approved(self) -> None:
        body = f"### Adversarial Review — Round 1 (`{self.short}`)\n\nStill reading the diff."
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["effective_adv_lgtm"])
        self.assertTrue(row["had_prior_adv_review"])
        self.assertFalse(row["had_prior_adv_lgtm"])
        self.assertEqual(row["last_adv_review_verdict"], "UNCLEAR")

    def test_quoted_approval_is_not_approved(self) -> None:
        body = (
            f"> ### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n"
            "> Verified all checks.\n\n"
            "Copying the template here so I remember the format."
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["had_prior_adv_review"])

    def test_approval_inside_a_code_block_is_not_approved(self) -> None:
        body = (
            "Use this format for the verdict:\n\n"
            "```markdown\n"
            f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n"
            "```\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["had_prior_adv_review"])

    def test_rejection_that_quotes_an_earlier_approval_stays_a_rejection(self) -> None:
        body = (
            f"### Adversarial Review — Round 2 (`{self.short}`)\n"
            f"> Round 1 said: Verdict: LGTM\n\n"
            "**Blocking Issues**\n- **B1:** the fix removed the bounds check.\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertEqual(row["last_adv_review_verdict"], "CHANGES_NEEDED")

    def test_later_rejection_that_names_no_commit_clears_the_approval(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "### Adversarial Review — Round 2 — Changes Needed\n"
                    "**Blocking Issues**\n- **B1:** missed a caller.\n",
                    at="2026-11-07T12:30:00Z",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_approval_for_an_older_commit_does_not_cover_head(self) -> None:
        row = self._row(
            [review_comment(LGTM.format(k=1, sha="9999999"), at="2026-11-07T12:00:00Z")]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertTrue(row["had_prior_adv_lgtm"])

    def test_verdict_in_comment_40_of_60_is_found(self) -> None:
        comments = [
            review_comment(f"progress note {i}", at=f"2026-11-07T12:{i:02d}:00Z", db_id=i)
            for i in range(60)
        ]
        comments[39] = review_comment(
            LGTM.format(k=1, sha=self.short), at="2026-11-07T12:39:00Z", db_id=39
        )
        row = self._row(comments)
        self.assertTrue(row["adv_lgtm_on_head"])


class ProseAndUnnamedVerdictTests(OnHeadBase):
    """Ordinary comments and verdicts that name no commit must never produce an approval."""

    def test_developer_prose_that_mentions_the_review_is_not_a_review(self) -> None:
        row = self._row(
            [
                review_comment(CHANGES.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    f"Addressed adversarial review findings in {self.short}; should be LGTM now.",
                    at="2026-11-07T12:30:00Z",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["effective_adv_lgtm"])
        self.assertEqual(row["adv_review_rounds"], 1)
        self.assertEqual(row["adv_consecutive_failures"], 1)

    def test_unmarked_first_line_cannot_approve(self) -> None:
        row = self._row(
            [
                review_comment(
                    f"Adversarial review of {self.short} looks fine to me, LGTM",
                    at="2026-11-07T12:00:00Z",
                )
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["had_prior_adv_lgtm"])

    def test_unmarked_first_line_rejection_still_clears_an_approval(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    f"Adversarial Review — Round 2 ({self.short}) — Changes Needed\n- B1: gap",
                    at="2026-11-07T12:30:00Z",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_rejection_then_approval_that_names_no_commit_is_not_approved(self) -> None:
        row = self._row(
            [
                review_comment(CHANGES.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "### Adversarial Review — Round 2 — LGTM\n\nAll fixed.",
                    at="2026-11-07T12:30:00Z",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["pure_main_merge_since_adv_lgtm"])
        self.assertFalse(row["effective_adv_lgtm"])
        self.assertEqual(row["adv_consecutive_failures"], 1)

    def test_approval_then_later_review_with_no_commit_and_no_verdict_is_not_approved(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "### Adversarial Review — Round 2\n\nFound a regression in total().",
                    at="2026-11-07T12:30:00Z",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertFalse(row["effective_adv_lgtm"])

    def test_approval_then_a_second_approval_that_names_no_commit_keeps_the_first(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "### Adversarial Review — Round 2 — LGTM", at="2026-11-07T12:30:00Z"
                ),
            ]
        )
        self.assertTrue(row["adv_lgtm_on_head"])

    def test_commit_id_written_in_capitals_is_matched(self) -> None:
        row = self._row(
            [review_comment(LGTM.format(k=1, sha=self.short.upper()), at="2026-11-07T12:00:00Z")]
        )
        self.assertTrue(row["adv_lgtm_on_head"])

    def test_carry_over_commit_is_cleared_by_a_later_review_that_is_not_an_approval(self) -> None:
        summary = self.cli.summarize_adversarial_reviews(
            [
                review_comment(LGTM.format(k=1, sha="aaaaaaa"), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "### Adversarial Review — Round 2\nStill reading.", at="2026-11-07T12:30:00Z"
                ),
            ],
            self.head,
        )
        self.assertIsNone(summary["carry_over_oid"])
        only_approval = self.cli.summarize_adversarial_reviews(
            [review_comment(LGTM.format(k=1, sha="aaaaaaa"), at="2026-11-07T12:00:00Z")], self.head
        )
        self.assertEqual(only_approval["carry_over_oid"], "aaaaaaa")

    def test_require_trusted_parameter_removed_from_verdict_summary_helpers(self) -> None:
        import inspect

        comments = [review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")]
        for flag in (True, False):
            with self.subTest(fn="summarize_adversarial_reviews", require_trusted=flag):
                with self.assertRaises(TypeError):
                    self.cli.summarize_adversarial_reviews(
                        comments,
                        self.head,
                        require_trusted=flag,
                    )
            with self.subTest(fn="_verdict_comments_in_order", require_trusted=flag):
                with self.assertRaises(TypeError):
                    self.cli._verdict_comments_in_order(
                        comments,
                        "adversarial",
                        require_trusted=flag,
                    )

        summary = self.cli.summarize_adversarial_reviews(comments, self.head)
        self.assertTrue(summary["adv_lgtm_on_head"])
        self.assertIn(
            "require_trusted",
            inspect.signature(self.cli.detect_post_ready_human_feedback).parameters,
        )


class VerdictParserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _verdict(self, body: str) -> str | None:
        parsed = self.cli.parse_adversarial_verdict(body)
        return None if parsed is None else parsed["verdict"]

    def test_documented_formats(self) -> None:
        cases = {
            "### Adversarial Review — Round 1 (`abc1234`) — LGTM\n\nAll good.": "LGTM",
            "### Adversarial Review (adv-rev-41)\nCommit: `abc1234`\nLGTM": "LGTM",
            "### Gate 4 Adversarial Review\n- Verdict: LGTM\n- Head SHA: `abc1234`": "LGTM",
            "### Adversarial Review — Round 3 (abc1234)\n**Verdict:** `LGTM`": "LGTM",
            "### Adversarial Review — Round 1 (`abc1234`) — Changes Needed\n- B1": "CHANGES_NEEDED",
            "### Adversarial Review — Round 1 (abc1234)\nVerdict: CHANGES_NEEDED": "CHANGES_NEEDED",
            "### Adversarial Review — Round 1 (abc1234)\n**Blocking Issues**": "CHANGES_NEEDED",
            "### Adversarial Review — Round 1 (abc1234)\nVerdict: not LGTM yet": "CHANGES_NEEDED",
            "### Adversarial Review — Round 1 (abc1234)\nNotes follow.": "UNCLEAR",
            "A plain comment that says LGTM in passing.": None,
        }
        for body, expected in cases.items():
            with self.subTest(body=body.splitlines()[0]):
                self.assertEqual(self._verdict(body), expected)

    def test_wording_that_withholds_or_conditions_approval_is_not_approval(self) -> None:
        head = "### Adversarial Review — Round 2 (abc1234)\n"
        for line in (
            "Verdict: cannot give LGTM, see B1",
            "Verdict: LGTM only after the two blockers are fixed",
            "Verdict: LGTM once CI is green",
            "Verdict: leaning LGTM",
        ):
            with self.subTest(line=line):
                self.assertNotEqual(self._verdict(head + line), "LGTM")

    def test_plain_verdict_values_are_approval(self) -> None:
        head = "### Adversarial Review — Round 2 (abc1234)\n"
        for line in (
            "Verdict: LGTM",
            "**Verdict:** `LGTM`",
            "- Verdict: LGTM ✅",
            "Verdict: LGTM.",
        ):
            with self.subTest(line=line):
                self.assertEqual(self._verdict(head + line), "LGTM")

    def test_a_blocking_section_beats_an_approving_heading(self) -> None:
        body = (
            "### Adversarial Review — Round 2 (`abc1234`) — LGTM\n\n"
            "### Blocking Issues\n- **B1:** the cache is never invalidated.\n"
        )
        self.assertEqual(self._verdict(body), "CHANGES_NEEDED")

    def test_an_empty_blocking_section_does_not_undo_an_approval(self) -> None:
        for tail in ("**Blocking Issues:** none", "**Blocking Issues**\n- None"):
            with self.subTest(tail=tail):
                body = f"### Adversarial Review — Round 2 (`abc1234`) — LGTM\n\n{tail}\n"
                self.assertEqual(self._verdict(body), "LGTM")

    def test_lgtm_must_be_the_verdict_at_the_end_of_the_heading(self) -> None:
        self.assertEqual(
            self._verdict("### Adversarial Review — fixes needed before LGTM (abc1234)"), "UNCLEAR"
        )
        self.assertEqual(self._verdict("## Adversarial Review (abc1234): LGTM ✅"), "LGTM")

    def test_a_heading_that_says_both_reads_as_rejection(self) -> None:
        body = "### Adversarial Review — Round 2 (abc1234) — Changes Needed\nVerdict: LGTM"
        self.assertEqual(self._verdict(body), "CHANGES_NEEDED")

    def test_lgtm_inside_a_sentence_is_not_an_approval_line(self) -> None:
        body = "### Adversarial Review — Round 1 (abc1234)\nI will post LGTM once B1 is fixed."
        self.assertEqual(self._verdict(body), "UNCLEAR")

    def test_commit_ids_come_from_unquoted_header_lines(self) -> None:
        parsed = self.cli.parse_adversarial_verdict(
            "> earlier head was `1111111`\n### Adversarial Review — Round 2 (`abc1234`) — LGTM"
        )
        self.assertEqual(parsed["shas"], ["abc1234"])


class AllCommentsAreReadTests(unittest.TestCase):
    """The verdict must be found wherever it sits in a long comment list."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('hi')\n", "feat: app")
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )

    def _rest_comments(self, total: int, verdict_at: int) -> list[dict]:
        items = []
        for i in range(1, total + 1):
            body = f"progress note {i}"
            if i == verdict_at:
                body = LGTM.format(k=1, sha=self.head[:7])
            items.append(
                {
                    "id": i,
                    "user": {"login": "leaddev"},
                    "author_association": "OWNER",
                    "created_at": f"2026-11-07T{10 + i // 60:02d}:{i % 60:02d}:00Z",
                    "body": body,
                }
            )
        return items

    def _router(self, all_comments: list[dict], calls: list[str]):
        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            calls.append(endpoint)
            if "/issues/7/comments" in endpoint:
                page = 1
                if "page=" in endpoint:
                    page = int(endpoint.split("page=")[-1].split("&")[0])
                per_page = 100
                return all_comments[(page - 1) * per_page : page * per_page]
            if endpoint.endswith("/pulls/7"):
                return {
                    "number": 7,
                    "title": "feat: change (#7)",
                    "draft": True,
                    "mergeable": True,
                    "mergeable_state": "clean",
                    "head": {"sha": self.head, "ref": "feat/7-change"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev", "type": "User"},
                }
            if "/pulls?state=open" in endpoint:
                return [
                    {
                        "number": 7,
                        "head": {"sha": self.head, "ref": "feat/7-change"},
                        "base": {"ref": "main"},
                    }
                ]
            if endpoint == "rate_limit":
                return {"resources": {"graphql": {"limit": 5000, "remaining": 4900, "reset": 0}}}
            if "/check-runs" in endpoint:
                return {"check_runs": []}
            if "/status" in endpoint:
                return {"statuses": []}
            if "/commits/" in endpoint:
                return {"commit": {"committer": {"date": "2026-11-07T09:00:00Z"}}}
            return []

        return fake_rest

    def _enrich(self, nodes: list[dict]) -> dict[str, Any]:
        return enrich_rows(self.cli, self.repo, nodes)[0]

    def test_rich_query_tops_up_comments_beyond_its_window(self) -> None:
        all_comments = self._rest_comments(60, verdict_at=5)
        newest_25 = [
            review_comment(c["body"], at=c["created_at"], db_id=c["id"]) for c in all_comments[-25:]
        ]
        node = pr_node(7, self.head, comments=newest_25)
        node["comments"]["totalCount"] = 60
        calls: list[str] = []
        gql_resp = {
            "data": {
                "rateLimit": {"limit": 5000, "remaining": 4900, "resetAt": "2026-11-07T13:00:00Z"},
                "repository": {
                    "pullRequests": {"pageInfo": {"hasNextPage": False}, "nodes": [node]}
                },
            }
        }
        with (
            mock.patch.object(
                self.cli, "gh_rest_json", side_effect=self._router(all_comments, calls)
            ),
            mock.patch.object(self.cli, "gql", return_value=gql_resp),
        ):
            nodes, _warn = self.cli._fetch_open_prs_with_fallback(
                self.remote, gh_cli="gh", repo_root=self.repo, use_cache=False
            )
        self.assertEqual(len(nodes[0]["comments"]["nodes"]), 60)
        self.assertTrue(self._enrich(nodes)["adv_lgtm_on_head"])

    def test_rich_query_makes_no_extra_call_when_all_comments_fit(self) -> None:
        all_comments = self._rest_comments(10, verdict_at=3)
        node = pr_node(
            7,
            self.head,
            comments=[
                review_comment(c["body"], at=c["created_at"], db_id=c["id"]) for c in all_comments
            ],
        )
        node["comments"]["totalCount"] = 10
        calls: list[str] = []
        gql_resp = {
            "data": {
                "repository": {
                    "pullRequests": {"pageInfo": {"hasNextPage": False}, "nodes": [node]}
                }
            }
        }
        with (
            mock.patch.object(
                self.cli, "gh_rest_json", side_effect=self._router(all_comments, calls)
            ),
            mock.patch.object(self.cli, "gql", return_value=gql_resp),
        ):
            self.cli._fetch_open_prs_with_fallback(
                self.remote, gh_cli="gh", repo_root=self.repo, use_cache=False
            )
        self.assertFalse([c for c in calls if "/comments" in c])

    def test_open_pr_query_asks_for_the_comment_count(self) -> None:
        query = " ".join(self.cli._OPEN_PRS_GQL_QUERY.split())
        self.assertRegex(query, r"comments\(last: \d+\) \{ totalCount")

    def test_fallback_path_reads_every_page_of_comments(self) -> None:
        all_comments = self._rest_comments(150, verdict_at=140)
        calls: list[str] = []
        with mock.patch.object(
            self.cli, "gh_rest_json", side_effect=self._router(all_comments, calls)
        ):
            nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        self.assertEqual(len(nodes[0]["comments"]["nodes"]), 150)
        self.assertTrue(self._enrich(nodes)["adv_lgtm_on_head"])


class ApprovalEndingTests(unittest.TestCase):
    """What may follow the approval word, on the title and on the Verdict line alike."""

    TITLE = "### Adversarial Review — Round 2 (`abc1234`) — LGTM"
    VERDICT_LINE = "### Adversarial Review — Round 2 (abc1234)\nVerdict: LGTM"
    ALLOWED = (
        "",
        " ✅",
        ".",
        " (abc1234)",
        " (`abc1234`)",
        " (round 2)",
        " (Round 2, abc1234)",
        " (2 nits logged)",
        " (0 nits)",
        " (no nits)",
        " (3 non-blocking nits)",
    )
    REFUSED = (
        " (once the null check is added)",
        " (pending CI)",
        " (with one blocker)",
        " (2 nits logged, fix B1 first)",
        " (see below)",
        " with nits",
        " once CI is green",
    )

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _verdict(self, body: str) -> str | None:
        parsed = self.cli.parse_adversarial_verdict(body)
        return None if parsed is None else parsed["verdict"]

    def test_title_bracket_may_hold_only_a_commit_a_round_or_a_nit_count(self) -> None:
        for tail in self.ALLOWED:
            with self.subTest(tail=tail):
                self.assertEqual(self._verdict(self.TITLE + tail), "LGTM")
        for tail in self.REFUSED:
            with self.subTest(tail=tail):
                self.assertNotEqual(self._verdict(self.TITLE + tail), "LGTM")

    def test_verdict_line_follows_the_same_rule_as_the_title(self) -> None:
        for tail in self.ALLOWED:
            with self.subTest(tail=tail):
                self.assertEqual(self._verdict(self.VERDICT_LINE + tail), "LGTM")
        for tail in self.REFUSED:
            with self.subTest(tail=tail):
                self.assertNotEqual(self._verdict(self.VERDICT_LINE + tail), "LGTM")

    def test_a_line_with_only_the_approval_word_follows_the_same_rule(self) -> None:
        head = "### Adversarial Review — Round 2 (abc1234)\n"
        self.assertEqual(self._verdict(head + "LGTM (2 nits logged)"), "LGTM")
        self.assertNotEqual(self._verdict(head + "LGTM (once the null check is added)"), "LGTM")

    def test_lgtm_on_a_commit_is_an_approval_ending(self) -> None:
        parsed = self.cli.parse_adversarial_verdict(
            "### Adversarial Review — Round 2 — LGTM on abc1234"
        )
        self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", ["abc1234"]))
        head = "### Adversarial Review — Round 2\n"
        self.assertEqual(self._verdict(head + "Verdict: LGTM on `abc1234`"), "LGTM")
        self.assertEqual(self._verdict(head + "Verdict: LGTM on head abc1234 (2 nits)"), "LGTM")

    def test_lgtm_on_something_else_is_not_an_approval(self) -> None:
        for title in (
            "### Adversarial Review — Round 2 — LGTM on the second try",
            "### Adversarial Review — Round 2 — LGTM on abc1234 once CI passes",
            "### Adversarial Review — Round 2 — LGTM on condition that B1 is fixed",
        ):
            with self.subTest(title=title):
                self.assertNotEqual(self._verdict(title), "LGTM")

    def test_non_lgtm_is_not_an_approval(self) -> None:
        self.assertNotEqual(
            self._verdict("### Adversarial Review — Round 2 (abc1234) — non-LGTM"), "LGTM"
        )
        self.assertNotEqual(
            self._verdict("### Adversarial Review — Round 2 (abc1234)\nVerdict: non-LGTM"), "LGTM"
        )

    def test_the_parser_reports_the_line_it_read(self) -> None:
        hedged = self.cli.parse_adversarial_verdict(
            "### Adversarial Review — Round 2 (abc1234)\nVerdict: LGTM once CI is green"
        )
        self.assertEqual(hedged["verdict"], "UNCLEAR")
        self.assertEqual(hedged["line"], "Verdict: LGTM once CI is green")
        bare = self.cli.parse_adversarial_verdict(
            "### Adversarial Review — Round 2 (abc1234)\nStill reading."
        )
        self.assertEqual(bare["line"], "### Adversarial Review — Round 2 (abc1234)")


class ReviewHeadingTests(unittest.TestCase):
    """Any Markdown heading that names the review opens a review comment."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _verdict(self, body: str) -> str | None:
        parsed = self.cli.parse_adversarial_verdict(body)
        return None if parsed is None else parsed["verdict"]

    def test_words_before_the_review_name_do_not_hide_the_review(self) -> None:
        cases = {
            "## Delta Adversarial Review — Round 2 (`abc1234`) — LGTM": "LGTM",
            "### Cross-family adversarial review of PR #12 (abc1234) — Changes Needed": (
                "CHANGES_NEEDED"
            ),
            "#### Post-bounce re-run: Adversarial Review (abc1234)\n**Blocking Issues**\n- B1": (
                "CHANGES_NEEDED"
            ),
            "# Second-pass ADVERSARIAL REVIEW (abc1234)\nVerdict: CHANGES_NEEDED": "CHANGES_NEEDED",
            "### Independent adversarial review (abc1234)\nNotes only.": "UNCLEAR",
        }
        for body, expected in cases.items():
            with self.subTest(body=body.splitlines()[0]):
                self.assertEqual(self._verdict(body), expected)

    def test_a_review_heading_below_a_preamble_is_found(self) -> None:
        body = (
            "@coordinator @dev-12 results below.\n\n"
            "Ran the suite twice and read the diff.\n\n"
            "## Re-run adversarial review (abc1234)\n"
            "Verdict: CHANGES_NEEDED\n"
        )
        self.assertEqual(self._verdict(body), "CHANGES_NEEDED")

    def test_prose_and_other_headings_are_still_not_reviews(self) -> None:
        for body in (
            "Addressed adversarial review findings in abc1234; should be LGTM now.",
            "### Fix Round 2 (abc1234)\n- B1: fixed",
            "### Test Review — Round 1 (abc1234) — LGTM",
        ):
            with self.subTest(body=body):
                self.assertIsNone(self._verdict(body))

    def test_bot_assessment_headings_follow_the_same_rule(self) -> None:
        parsed = self.cli.parse_review_verdict(
            "## Automated Bot PR Assessment (abc1234) — CONCERNS", "bot_pr"
        )
        self.assertEqual(parsed["verdict"], "CHANGES_NEEDED")


class VerdictAuthorTests(OnHeadBase):
    """Verdicts count whoever posts them: workers may all share one login."""

    def test_a_verdict_posted_under_the_pull_request_authors_login_counts(self) -> None:
        node = pr_node(
            7,
            self.head,
            author="shared-login",
            comments=[
                review_comment(
                    LGTM.format(k=1, sha=self.short),
                    at="2026-11-07T12:00:00Z",
                    author="shared-login",
                )
            ],
        )
        self.assertTrue(enrich_rows(self.cli, self.repo, [node])[0]["adv_lgtm_on_head"])

    def test_a_rejection_posted_under_a_bot_login_still_counts(self) -> None:
        row = self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    f"## Second-pass adversarial review ({self.short})\n"
                    "**Blocking Issues**\n- **B1:** a caller was missed.\n",
                    at="2026-11-07T12:30:00Z",
                    author="github-actions[bot]",
                ),
            ]
        )
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertEqual(row["adv_head_verdict"], "CHANGES_NEEDED")


class WhichCommitAVerdictIsAboutTests(OnHeadBase):
    """A rejection must not be lost because of other ids in its text, nor an approval gained."""

    def _after_approval(self, later_body: str) -> dict[str, Any]:
        return self._row(
            [
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(later_body, at="2026-11-07T12:30:00Z"),
            ]
        )

    def test_a_rejection_that_mentions_another_number_still_counts_against_head(self) -> None:
        for body in (
            "## Cross-Family Adversarial Review (Round 2 — second model)\n"
            "**Verdict: CHANGES NEEDED**\nCI run 19283746501 fails on the retry path.\n",
            "## Adversarial Review — Round 2 — Changes Needed\n"
            "The regression came in with abc1234 and is still there.\n",
            "### Adversarial Review — Round 2 — Changes Needed\nSee ticket 1234567890.\n",
        ):
            with self.subTest(body=body.splitlines()[0]):
                self.assertFalse(self._after_approval(body)["adv_lgtm_on_head"])

    def test_a_later_rejection_clears_the_approval_whatever_commit_it_names(self) -> None:
        # Working out which commit a rejection is "really" about is guesswork. A review
        # posted after the approval that is not itself an approval always clears it.
        for body in (
            CHANGES.format(k=2, sha="abc1234"),
            "## Adversarial Review — Round 2\nVerdict: Changes Needed (regression from abc1234)\n",
            "## Delta Adversarial Review since abc1234 — Changes Needed\n- B1: gap\n",
            "## Adversarial Review — Round 2 — Changes Needed (defaced fixture)\n",
        ):
            with self.subTest(body=body.splitlines()[0]):
                self.assertFalse(self._after_approval(body)["adv_lgtm_on_head"])

    def test_an_earlier_rejection_does_not_outlive_a_later_approval(self) -> None:
        row = self._row(
            [
                review_comment(CHANGES.format(k=1, sha="abc1234"), at="2026-11-07T12:00:00Z"),
                review_comment(LGTM.format(k=2, sha=self.short), at="2026-11-07T12:30:00Z"),
            ]
        )
        self.assertTrue(row["adv_lgtm_on_head"])

    def test_a_second_review_title_with_a_conditional_approval_is_not_skipped(self) -> None:
        for second in (
            f"## Adversarial Review Round 2 ({self.short}) — LGTM (once the null check is added)",
            f"## Adversarial Review Round 2 ({self.short})\nVerdict: LGTM once CI is green",
        ):
            with self.subTest(second=second.splitlines()[-1]):
                body = f"## Adversarial Review Round 1 ({self.short}) — LGTM\n\nok\n\n{second}\n"
                row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
                self.assertFalse(row["adv_lgtm_on_head"])

    def test_a_second_review_title_with_a_round_or_commit_is_read_even_without_a_verdict(
        self,
    ) -> None:
        body = (
            f"## Adversarial Review Round 1 ({self.short}) — LGTM\n\nok\n\n"
            f"## Adversarial Review Round 2 ({self.short})\nFound a null deref; fix required.\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_a_sub_heading_under_an_approval_does_not_undo_it(self) -> None:
        body = (
            f"## Adversarial Review Round 1 ({self.short}) — LGTM\n\n"
            "#### Adversarial review checklist\n- callers checked\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertTrue(row["adv_lgtm_on_head"])

    def test_a_commit_id_in_a_sentence_below_the_title_is_not_the_approved_commit(self) -> None:
        body = (
            "## Adversarial Review — Round 2\nVerdict: LGTM\n"
            f"Note: {self.short} was pushed afterwards and is not reviewed.\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_a_labelled_commit_line_below_the_title_names_the_approved_commit(self) -> None:
        for label in ("Commit: `{sha}`", "- Head SHA: {sha}", "**Reviewed commit:** `{sha}`"):
            with self.subTest(label=label):
                body = "## Adversarial Review — Round 2\nVerdict: LGTM\n" + label.format(
                    sha=self.short
                )
                row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
                self.assertTrue(row["adv_lgtm_on_head"])

    def test_an_approval_with_two_commit_ids_under_it_names_neither(self) -> None:
        body = (
            "## Adversarial Review — Round 2\nVerdict: LGTM\n"
            f"Reviewed abc1234. Note: {self.short} was pushed afterwards and is not reviewed.\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        self.assertEqual(row["adv_verdict_issue"]["kind"], "no_commit")

    def test_two_reviews_in_one_comment_are_read_in_order(self) -> None:
        rejected_last = (
            "## Adversarial Review Round 1 (abc1234) — LGTM\n\nfine\n\n"
            f"## Adversarial Review Round 2 ({self.short}) — Changes Needed\n- B1: gap\n"
        )
        row = self._row([review_comment(rejected_last, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])
        approved_last = (
            "## Adversarial Review Round 1 (abc1234) — Changes Needed\n- B1: gap\n\n"
            f"## Adversarial Review Round 2 ({self.short}) — LGTM\n"
        )
        row = self._row([review_comment(approved_last, at="2026-11-07T12:00:00Z")])
        self.assertTrue(row["adv_lgtm_on_head"])

    def test_an_approval_covers_only_the_commit_its_own_line_names(self) -> None:
        body = (
            "## Adversarial Review — LGTM on abc1234\n\n"
            f"Note: {self.short} was pushed afterwards and is not reviewed yet.\n"
        )
        row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
        self.assertFalse(row["adv_lgtm_on_head"])

    def test_a_reply_heading_does_not_undo_an_approval(self) -> None:
        row = self._after_approval("## Response to Adversarial Review\n\nThanks, nits logged.")
        self.assertTrue(row["adv_lgtm_on_head"])


class ApprovalMarkupTests(unittest.TestCase):
    """Markup around the approval word, and words between the review name and the verdict."""

    HEAD = "### Adversarial Review — Round 2 (abc1234)\n"

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _verdict(self, body: str, kind: str = "adversarial") -> str | None:
        parsed = self.cli.parse_review_verdict(body, kind)
        return None if parsed is None else parsed["verdict"]

    def test_struck_out_unticked_or_negated_words_do_not_approve(self) -> None:
        for line in (
            "Verdict: ~~LGTM~~",
            "~~LGTM~~",
            "- [ ] LGTM",
            "Verdict: !LGTM",
            "Verdict: ❌ LGTM",
            "<!-- LGTM -->",
            "Verdict: LGTM?",
            "Verdict: LGTM ❌",
            "Verdict: -LGTM",
            "-LGTM",
        ):
            with self.subTest(line=line):
                self.assertNotEqual(self._verdict(self.HEAD + line), "LGTM")
        self.assertNotEqual(
            self._verdict("### Adversarial Review — Round 2 (abc1234) — ~~LGTM~~"), "LGTM"
        )

    def test_a_ticked_change_request_beside_an_unticked_approval_is_a_rejection(self) -> None:
        body = self.HEAD + "- [x] Changes Needed\n- [ ] LGTM\n"
        self.assertEqual(self._verdict(body), "CHANGES_NEEDED")

    def test_list_table_and_emphasis_marks_before_the_word_are_fine(self) -> None:
        for line in (
            "- Verdict: LGTM",
            "| Verdict | LGTM |",
            "**Verdict:** **LGTM**",
            "- **LGTM**",
            "Verdict — LGTM",
            "### Verdict: LGTM",
            "**Verdict:** ✅ LGTM",
            "✅ LGTM",
        ):
            with self.subTest(line=line):
                self.assertEqual(self._verdict(self.HEAD + line), "LGTM")

    def test_negation_or_condition_words_before_the_verdict_stop_a_title_approval(self) -> None:
        for title in (
            "## Adversarial Review (abc1234): cannot give — LGTM",
            "### Adversarial Review (abc1234) — conditional: LGTM",
            "### Adversarial Review — Round 2 (abc1234) — not yet — LGTM",
            "### Adversarial Review — Round 2 (abc1234) — pending CI — LGTM",
            "### Adversarial Review — Round 2 (abc1234) — if tests pass: LGTM",
            "## Adversarial Review (abc1234) - withholding: LGTM",
            "## Adversarial Review (abc1234) awaiting fixes — LGTM",
            "## Adversarial Review (abc1234) — needs fixes — LGTM",
            "## Adversarial Review (abc1234) — after fixes: LGTM",
            "## Adversarial Review (abc1234) — subject to CI — LGTM",
            "## Adversarial Review (abc1234) — when CI is green: LGTM",
            "## Adversarial Review (abc1234) — unable to give: LGTM",
            "## Adversarial Review (abc1234) — revoked: LGTM",
            "## Adversarial Review (abc1234) — doesn't get: LGTM",
            "## Adversarial Review (abc1234) — 2 blocking issues: LGTM",
            "## Adversarial Review — Round 2 — zebra (abc1234) — LGTM",
            "## Adversarial Review (abc1234) — fix first: LGTM",
            "## Adversarial Review (abc1234) — fix B1 first — LGTM",
            "## Adversarial Review (abc1234) — 1 issue — LGTM",
            "## Adversarial Review (abc1234) — not/yet: LGTM",
            "## Adversarial Review (abc1234) — blocked/pending — LGTM",
        ):
            with self.subTest(title=title):
                self.assertNotEqual(self._verdict(title), "LGTM")
        self.assertNotEqual(
            self._verdict("### Bot PR Assessment (abc1234) — do not: APPROVE_AND_MERGE", "bot_pr"),
            "LGTM",
        )

    def test_an_unknown_word_is_fine_in_brackets_or_before_the_review_name(self) -> None:
        for title in (
            "## Adversarial Review (Round 2 — zebra) (abc1234) — LGTM",
            "## Zebra Adversarial Review — Round 2 (abc1234) — LGTM",
        ):
            with self.subTest(title=title):
                self.assertEqual(self._verdict(title), "LGTM")
        self.assertNotEqual(
            self._verdict(
                "### Bot PR Assessment (abc1234) — awaiting CI: APPROVE_AND_MERGE", "bot_pr"
            ),
            "LGTM",
        )

    def test_a_verdict_heading_with_the_word_on_the_next_line_approves(self) -> None:
        self.assertEqual(self._verdict(self.HEAD + "## Verdict\nLGTM"), "LGTM")
        self.assertEqual(self._verdict(self.HEAD + "**Verdict:**\n\nLGTM ✅"), "LGTM")
        self.assertNotEqual(self._verdict(self.HEAD + "## Verdict\nLGTM once CI passes"), "LGTM")
        self.assertNotEqual(self._verdict(self.HEAD + "Verdict:\nnot\nLGTM"), "LGTM")

    def test_plain_words_names_and_numbers_in_the_title_are_fine(self) -> None:
        for title in (
            "### Adversarial Review — Delta Round 2 re-review of PR #12 (abc1234) — LGTM",
            "### Adversarial Review (adv-rev-41) — Round 3 — LGTM (abc1234)",
            "## Gate 4 Adversarial Review — final pass (abc1234): LGTM",
            "## Adversarial Review — Verdict: LGTM (abc1234)",
            "## Adversarial Review Result (abc1234): LGTM",
            "### Adversarial Review — Round 2 — second model (abc1234) — LGTM",
            "### Adversarial Review by adv-rev-12 for feat/12-slug (abc1234) — LGTM",
            "### Adversarial Review — Re-run, iteration 2, PR #12 (abc1234) — LGTM",
            "### Adversarial Review (abc1234) — no blocking issues — LGTM",
            "### Adversarial Review — Round 2 (abc1234) — ✅ LGTM",
        ):
            with self.subTest(title=title):
                self.assertEqual(self._verdict(title), "LGTM")

    def test_a_reply_heading_is_not_a_review_unless_it_rejects(self) -> None:
        self.assertIsNone(
            self._verdict("## Response to Adversarial Review\n\nThanks, nits logged.")
        )
        self.assertIsNone(
            self._verdict("## Addressed Adversarial Review findings (abc1234)\n\nLGTM")
        )
        self.assertEqual(
            self._verdict("## Reply to adversarial review (abc1234)\nVerdict: CHANGES_NEEDED"),
            "CHANGES_NEEDED",
        )

    def test_only_real_markdown_headings_count_as_headings(self) -> None:
        self.assertNotEqual(self._verdict("####### Adversarial Review (abc1234) — LGTM"), "LGTM")
        self.assertNotEqual(self._verdict("#Adversarial Review (abc1234) — LGTM"), "LGTM")
        self.assertIsNone(self._verdict("intro\n####### Second adversarial review — LGTM"))

    def test_a_review_heading_far_down_a_long_comment_is_found(self) -> None:
        body = "\n".join(f"log line {n}" for n in range(60))
        body += "\n\n## Adversarial Review — Round 2 (abc1234) — Changes Needed\n- B1: gap\n"
        self.assertEqual(self._verdict(body), "CHANGES_NEEDED")


class MeasuredTitleTests(unittest.TestCase):
    """Title shapes taken from real review comments, and the ones left unclear on purpose."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _parsed(self, body: str) -> dict[str, Any]:
        parsed = self.cli.parse_adversarial_verdict(body)
        assert parsed is not None, body
        return parsed

    def test_round_n_of_m_in_the_bracket_after_the_approval_word(self) -> None:
        cases = {
            "### Adversarial Review — LGTM (Round 2/3) on `1a2b3c4`": "1a2b3c4",
            "### Adversarial Review — LGTM (Round 2/3) (`b2c3d4e`)": "b2c3d4e",
            "### Adversarial Review — LGTM (Round 3/3, `0c1d2e3`)": "0c1d2e3",
            "### Adversarial Review — LGTM (round 2 of 3) (`b2c3d4e`)": "b2c3d4e",
            "### Adversarial Review (`b2c3d4e`)\nVerdict: LGTM (Round 2/3)": "b2c3d4e",
        }
        for body, sha in cases.items():
            with self.subTest(body=body):
                parsed = self._parsed(body)
                self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", [sha]))

    def test_a_round_bracket_with_a_condition_stays_unclear(self) -> None:
        for body in (
            "### Adversarial Review (`b2c3d4e`) — LGTM (round 2/3, once fixed)",
            "### Adversarial Review (`b2c3d4e`) — LGTM (1/2 done)",
            "### Adversarial Review (`b2c3d4e`) — LGTM (round 2 of 3 pending)",
            "### Adversarial Review (`b2c3d4e`)\nVerdict: LGTM (round 2/3, once fixed)",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._parsed(body)["verdict"], "UNCLEAR")

    def test_post_ready_bounce_re_review_title_approves(self) -> None:
        parsed = self._parsed(
            "### Adversarial Review: Post-Ready Bounce Re-Review 1 (`a4b5c6d`): LGTM"
        )
        self.assertEqual((parsed["verdict"], parsed["shas"]), ("LGTM", ["a4b5c6d"]))

    def test_not_ready_before_the_verdict_stays_unclear(self) -> None:
        for body in (
            "### Adversarial Review (`a4b5c6d`) — not ready — LGTM",
            "### Adversarial Review: Not Ready (`a4b5c6d`): LGTM",
        ):
            with self.subTest(body=body):
                self.assertEqual(self._parsed(body)["verdict"], "UNCLEAR")

    def test_shapes_left_unclear_on_purpose(self) -> None:
        # "CLEAN" is not the approval word.
        self.assertEqual(
            self._parsed("### Adversarial Review — Round 2 (`a4b5c6d`) — CLEAN")["verdict"],
            "UNCLEAR",
        )
        # A bare approval word further down than the first eight lines, and not last.
        far = "### Adversarial Review — Round 2 (`a4b5c6d`)\n" + "\n".join(
            f"- checked item {n}" for n in range(12)
        )
        self.assertEqual(self._parsed(far + "\nLGTM\nOne more note.")["verdict"], "UNCLEAR")
        # A Verdict line is read wherever it stands in the review.
        self.assertEqual(self._parsed(far + "\nVerdict: LGTM")["verdict"], "LGTM")
        # A commit named only inside a prose range is not the approved commit.
        ranged = self._parsed(
            "### Adversarial Review — Round 2 — LGTM\nReviewed the range 1a2b3c4..a4b5c6d."
        )
        self.assertEqual((ranged["verdict"], ranged["shas"]), ("LGTM", []))


class CollapsibleDetailsVerdictTests(OnHeadBase):
    """Tests for Issue #153 AC3: verdicts inside/around <details> collapsible blocks."""

    def test_153_ac3_valid_lgtm_with_verified_and_review_notes_in_details_approves(self) -> None:
        prior_reject = review_comment(
            CHANGES.format(k=1, sha=self.short),
            at="2026-11-07T12:00:00Z",
        )
        folded_lgtm = review_comment(
            f"### Adversarial Review — Round 2 (`{self.short}`) — LGTM\n\n"
            f"All blocking findings are verified fixed on `{self.short}`, "
            "spec and repository invariants hold.\n\n"
            "<details>\n"
            "<summary>Verified (2 checks) & Review notes</summary>\n\n"
            "**Verified**\n"
            "- Check 1: boundary guard handles empty input.\n"
            "- Repro command: `pytest tests/python/test_app.py` (pass).\n\n"
            "### Review notes\n"
            "Summary: Retry path preserves final item.\n"
            "- `src/app.py`: Double-check boundary clamp.\n"
            "- Round 1 fix: Preserved final item on retry.\n\n"
            "</details>\n",
            at="2026-11-07T12:30:00Z",
        )
        row = self._row([prior_reject, folded_lgtm])
        self.assertTrue(row["adv_lgtm_on_head"])
        self.assertTrue(row["effective_adv_lgtm"])
        self.assertEqual(row["last_adv_review_verdict"], "LGTM")
        self.assertEqual(row["adv_bounce_origins"], ["CODE_BUG"])

        parsed = self.cli.parse_adversarial_verdict(folded_lgtm["body"])
        assert parsed is not None
        self.assertEqual(parsed["verdict"], "LGTM")
        self.assertEqual(parsed["shas"], [self.short])

    def test_153_ac3_blocking_issues_and_rejections_inside_details_fail_closed(self) -> None:
        cases = [
            (
                "multiline_bold_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Findings</summary>\n\n"
                "**Blocking Issues**\n"
                "- **B1 (`src/app.py:L1`):** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "single_line_summary_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details><summary>Blocking Issues</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "own_line_summary_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Blocking Issues</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "details_open_summary_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details open><summary>Blocking Issues</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "heading_blocking_issues_in_details",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Audit log</summary>\n\n"
                "### Blocking Issues\n"
                "- **B1:** broken edge case.\n\n"
                "</details>\n",
            ),
            (
                "verdict_changes_needed_in_details",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict</summary>\n\n"
                "Verdict: CHANGES_NEEDED\n\n"
                "</details>\n",
            ),
            (
                "own_line_summary_verdict_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict: CHANGES_NEEDED</summary>\n\n"
                "</details>\n",
            ),
            (
                "inline_summary_verdict_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details><summary>Verdict: CHANGES_NEEDED</summary></details>\n",
            ),
            (
                "full_rejection_review_inside_details",
                "<details>\n<summary>Round 2 Audit</summary>\n\n"
                f"### Adversarial Review — Round 2 (`{self.short}`) — Changes Needed\n"
                "ORIGIN: CODE_BUG\n\n"
                "**Blocking Issues**\n"
                "- **B1:** regression on retry.\n\n"
                "</details>\n",
            ),
            (
                "b2_summary_verdict_next_line_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict</summary>\n\n"
                "Changes Needed\n\n"
                "</details>\n",
            ),
            (
                "b2_summary_verdict_colon_next_line_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict:</summary>\n\n"
                "Changes Needed\n\n"
                "</details>\n",
            ),
            (
                "b2_summary_h2_verdict_next_line_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>## Verdict</summary>\n\n"
                "Changes Needed\n\n"
                "</details>\n",
            ),
            (
                "b2_summary_bold_html_verdict_next_line_changes_needed",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary><b>Verdict</b></summary>\n\n"
                "Changes Needed\n\n"
                "</details>\n",
            ),
            (
                "b3_summary_html_b_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary><b>Blocking Issues</b></summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "b3_summary_html_strong_blockers",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary><strong>Blockers</strong></summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "b3_summary_plain_blockers",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Blockers</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "b3_summary_blocking_findings_with_count",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Blocking findings (2)</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
            (
                "r2_b1_summary_verdict_followed_by_bold_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict</summary>\n\n"
                "**Blocking Issues**\n"
                "- B1: broken\n\n"
                "</details>\n",
            ),
            (
                "r2_b1_summary_verdict_followed_by_heading_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details>\n<summary>Verdict:</summary>\n\n"
                "### Blocking Issues\n"
                "- B1: broken\n\n"
                "</details>\n",
            ),
            (
                "r2_b1_summary_verdict_below_header_followed_by_blockers",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                + "\n".join(f"- checked item {i}" for i in range(9))
                + "\n\n<details>\n<summary>## Verdict</summary>\n\n"
                "**Blockers**\n"
                "- B1: broken\n\n"
                "</details>\n",
            ),
            (
                "r2_b2_single_line_summary_blocking_issues_with_inline_text",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details><summary>Blocking Issues</summary>1. broken</details>\n",
            ),
            (
                "r2_b2_emoji_prefixed_summary_blocking_issues",
                f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
                "<details><summary>\U0001f6ab Blocking Issues</summary>\n\n"
                "- **B1:** missing guard.\n\n"
                "</details>\n",
            ),
        ]
        for name, body in cases:
            with self.subTest(case=name):
                parsed = self.cli.parse_adversarial_verdict(body)
                assert parsed is not None, name
                self.assertEqual(parsed["verdict"], "CHANGES_NEEDED", name)
                row = self._row([review_comment(body, at="2026-11-07T12:00:00Z")])
                self.assertFalse(row["adv_lgtm_on_head"], name)
                self.assertFalse(row["effective_adv_lgtm"], name)
                self.assertEqual(row["last_adv_review_verdict"], "CHANGES_NEEDED", name)

        # Round 2 B2: single-line and emoji-prefixed Blocking Concerns in bot_pr summaries reject,
        # while inline "None." after Blocking Issues stays approved.
        for bot_case in (
            f"### Bot PR Assessment — Round 1 (`{self.short}`) — LGTM\n\n"
            "<details><summary>Blocking Concerns</summary>1. bad</details>\n",
            f"### Bot PR Assessment — Round 1 (`{self.short}`) — LGTM\n\n"
            "<details><summary>\U0001f6ab Blocking Concerns</summary>\n- bad\n</details>\n",
        ):
            parsed_bot = self.cli.parse_review_verdict(bot_case, "bot_pr")
            assert parsed_bot is not None
            self.assertEqual(parsed_bot["verdict"], "CHANGES_NEEDED")
        none_inline = self.cli.parse_adversarial_verdict(
            f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
            "<details><summary>Blocking Issues</summary>None.</details>\n"
        )
        assert none_inline is not None
        self.assertEqual(none_inline["verdict"], "LGTM")

        # An LGTM title or Verdict: LGTM inside <summary> must never manufacture an approval.
        spoof_cases = [
            (
                "inline_summary_heading_lgtm",
                f"<details><summary>### Adversarial Review — Round 1 (`{self.short}`) — LGTM"
                "</summary>\n\nStill reviewing.\n\n</details>\n",
            ),
            (
                "own_line_summary_heading_lgtm",
                f"<details>\n<summary>### Adversarial Review — Round 1 (`{self.short}`) — LGTM"
                "</summary>\n\nStill reviewing.\n\n</details>\n",
            ),
            (
                "own_line_summary_verdict_lgtm",
                f"### Adversarial Review — Round 1 (`{self.short}`)\n\n"
                "<details>\n<summary>Verdict: LGTM</summary>\n\nStill checking.\n\n</details>\n",
            ),
            (
                "b2_summary_verdict_next_line_lgtm",
                f"### Adversarial Review — Round 1 (`{self.short}`)\n\n"
                "<details>\n<summary>Verdict</summary>\n\nLGTM\n\n</details>\n",
            ),
        ]
        for name, spoof_body in spoof_cases:
            with self.subTest(spoof=name):
                parsed_summary = self.cli.parse_adversarial_verdict(spoof_body)
                self.assertTrue(parsed_summary is None or parsed_summary["verdict"] != "LGTM", name)
                row_summary = self._row([review_comment(spoof_body, at="2026-11-07T12:00:00Z")])
                self.assertFalse(row_summary["adv_lgtm_on_head"], name)
                self.assertFalse(row_summary["effective_adv_lgtm"], name)

        # Real HTML wrapper <code>Blocking Issues</code> inside <summary> still fails closed.
        html_code_summary = (
            f"### Adversarial Review — Round 1 (`{self.short}`) — LGTM\n\n"
            "<details><summary><code>Blocking Issues</code></summary>\n\n"
            "- **B1:** missing guard.\n\n</details>\n"
        )
        parsed_html_code = self.cli.parse_adversarial_verdict(html_code_summary)
        assert parsed_html_code is not None
        self.assertEqual(parsed_html_code["verdict"], "CHANGES_NEEDED")

        # Round 3 B1: Valid LGTM comments quoting <summary>Blocking Issues</summary> mid-sentence
        # (with or without inline backticks) stay LGTM.
        for label, bullet in (
            ("backtick_quoted", "- Confirmed `<summary>Blocking Issues</summary>` fails closed."),
            (
                "unquoted_mid_sentence",
                "- Confirmed <summary>Blocking Issues</summary> fails closed.",
            ),
        ):
            with self.subTest(verified_mention=label):
                lgtm_mention = (
                    f"### Adversarial Review — Round 2 (`{self.short}`) — LGTM\n\n"
                    f"Verified on `{self.short}`.\n\n"
                    "<details>\n<summary>Verified (2 checks)</summary>\n\n"
                    "**Verified**\n"
                    f"{bullet}\n\n"
                    "</details>\n"
                )
                parsed_mention = self.cli.parse_adversarial_verdict(lgtm_mention)
                assert parsed_mention is not None, label
                self.assertEqual(parsed_mention["verdict"], "LGTM", label)
                row_mention = self._row([review_comment(lgtm_mention, at="2026-11-07T12:00:00Z")])
                self.assertTrue(row_mention["adv_lgtm_on_head"], label)

        # Non-review comments with fix-round summaries, <code> tags, or backticked tags stay None.
        for non_review in (
            f"### Fix Round 1 ({self.short})\n"
            "Fixed all items from Round 1.\n\n"
            "<details>\n<summary>Blocking issues fixed (2 items)</summary>\n\n"
            "- B1 fixed.\n\n</details>\n",
            f"### Fix Round 2 ({self.short})\n"
            "- Fixed `<details><summary>Blocking Issues</summary>1. broken</details>` "
            "regression.\n",
            "`<summary>Blocking Issues</summary>` is handled.\n",
            "<code>Blocking Issues</code> is checked by the parser.\n",
        ):
            self.assertIsNone(self.cli.parse_adversarial_verdict(non_review))


if __name__ == "__main__":
    unittest.main()
