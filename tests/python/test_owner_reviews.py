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

"""Owner reviews on a single-owner project, and the evidence an escape record keeps.

Where the person who opened a pull request also reviews it, the code host stores every
review as a plain comment review. Five cases, with made-up names and numbers:

- 311 and 312: the review asked for a change and a fix followed. Escapes.
- 313: "ready to merge, one small correction", and a fix followed. An escape.
- 314: the title said "ready to merge" and nothing was asked for. An approval: a commit
  after it is a follow-up at most.
- 315: the only commits after the review were a merge of the base branch and commits that
  came in by merging the branch the pull request was stacked on. Not an escape.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

OWNER = "sam-owner"


def at(minute: int) -> str:
    return f"2026-11-09T15:{minute:02d}:00Z"


def dt(minute: int) -> datetime:
    return datetime(2026, 11, 9, 15, minute, tzinfo=timezone.utc)


def owner_review(minute: int, body: str) -> dict[str, Any]:
    """A review by the pull request's own author: the code host stores it as COMMENTED."""
    return {
        "author": {"login": OWNER},
        "state": "COMMENTED",
        "submittedAt": at(minute),
        "body": body,
    }


def commit_node(oid: str, minute: int, *parents: str) -> dict[str, Any]:
    return {
        "commit": {
            "oid": oid,
            "committedDate": at(minute),
            "parents": {"totalCount": len(parents), "nodes": [{"oid": p} for p in parents]},
        }
    }


# The pull request's own line before any review: two commits, the second is the head when
# the review was written at 15:20.
OWN_LINE = [commit_node("a1", 5, "base0"), commit_node("a2", 8, "a1")]

CASES: dict[int, dict[str, Any]] = {
    311: {
        "body": "The retry loop never backs off, so a dead host is hit in a tight loop. "
        "Please fix before this goes in.",
        "commits": [*OWN_LINE, commit_node("f311", 30, "a2")],
        "head": "f311",
    },
    312: {
        "body": "## Owner review: not ready\n\nThe totals are wrong for an empty cart.",
        "commits": [*OWN_LINE, commit_node("f312", 31, "a2")],
        "head": "f312",
    },
    313: {
        "body": "## Owner review: ready to merge, one small correction\n\n"
        "The docstring of `price_for` names the wrong unit.",
        "commits": [*OWN_LINE, commit_node("f313", 32, "a2")],
        "head": "f313",
    },
    314: {
        "body": "## Owner review: ready to merge\n\n"
        "Read the whole diff and ran the two new tests. Nothing to change.",
        "commits": [*OWN_LINE, commit_node("f314", 33, "a2")],
        "head": "f314",
    },
    315: {
        "body": "## Owner review\n\nThe cache key leaves out the region. Holding this one "
        "until the pull request under it lands.",
        # After the review: s1 and s2 were made on the branch this one is stacked on and
        # came in with the merge m1; m2 is a merge of the base branch.
        "commits": [
            *OWN_LINE,
            commit_node("s1", 25, "stack0"),
            commit_node("s2", 26, "s1"),
            commit_node("m1", 27, "a2", "s2"),
            commit_node("b9", 28, "base8"),
            commit_node("m2", 29, "m1", "b9"),
        ],
        "head": "m2",
    },
}


def pull_request(case: dict[str, Any]) -> dict[str, Any]:
    return {
        "title": "Made-up pull request",
        "headRefOid": case["head"],
        "createdAt": at(1),
        "mergedAt": at(50),
        "author": {"login": OWNER},
        "comments": {"nodes": []},
        "reviews": {"nodes": [owner_review(20, case["body"])]},
        "reviewThreads": {"nodes": []},
        "commits": {"nodes": case["commits"]},
        "timelineItems": {"nodes": [{"createdAt": at(10)}]},
    }


class OwnerReviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def facts(self, number: int) -> dict[str, Any]:
        resp = {"data": {"repository": {"pullRequest": pull_request(CASES[number])}}}
        facts = self.cli._escape_facts_from_response(resp)
        assert facts is not None
        return facts

    def classify(self, number: int, **over: Any) -> dict[str, Any]:
        facts = self.facts(number)
        kwargs: dict[str, Any] = {
            "author_login": facts["author_login"],
            "owner_login": OWNER,
            "bot_logins": set(),
            "ready_at": facts["ready_at"],
            "head_committed_at": None,
            "head_is_merge_sync": False,
            "commits": facts["commits"],
            "merged_at": facts["merged_at"],
        }
        kwargs.update(over)
        return self.cli.detect_post_ready_human_feedback(facts["pr"], **kwargs)

    def test_a_request_followed_by_a_fix_is_an_escape(self) -> None:
        for number in (311, 312):
            res = self.classify(number)
            self.assertEqual(
                (res["classification"], res["rule"]), ("escape", "comment_then_commit"), number
            )
            self.assertFalse(res["evidence"][0]["approval"])

    def test_ready_to_merge_with_a_correction_and_a_fix_is_an_escape(self) -> None:
        res = self.classify(313)
        self.assertEqual((res["classification"], res["rule"]), ("escape", "comment_then_commit"))
        self.assertFalse(res["evidence"][0]["approval"])

    def test_a_title_that_says_ready_to_merge_and_asks_for_nothing_is_an_approval(self) -> None:
        res = self.classify(314)
        self.assertEqual(
            (res["classification"], res["rule"]), ("follow_up", "commit_after_approval")
        )
        self.assertFalse(res["detected"])
        entry = res["evidence"][0]
        self.assertTrue(entry["approval"])
        self.assertEqual(entry["approval_basis"], "title says ready to merge")
        self.assertFalse(entry["asks_for_change"])
        # With no commit after it, it is not even a follow-up.
        case = {**CASES[314], "commits": OWN_LINE, "head": "a2"}
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        res = self.classify(314, commits=facts["commits"])
        self.assertEqual(res["classification"], "none")
        self.assertTrue(res["evidence"][0]["approval"])

    def test_ready_to_merge_wording_that_is_not_a_clean_approval(self) -> None:
        says_ready = self.cli._title_says_ready_to_merge
        for body in (
            "Ready to merge",
            "## Owner review: ready to merge",
            "**Ready for merge.**",
            "This is ready to merge.",
            "Review of #314: ready to merge (no changes needed)",
        ):
            self.assertTrue(says_ready(body), body)
        for body in (
            "Not ready to merge",
            "Almost ready to merge",
            "Ready to merge once the test is added",
            "Ready to merge, one small correction",
            "Ready to merge with two nits",
            "Ready to merge after the rename",
            "Good work overall.\n\nReady to merge",
            "> Ready to merge\n\nI do not agree.",
        ):
            self.assertFalse(says_ready(body), body)
        # A clean title does not outweigh a request in the text under it.
        case = {
            **CASES[314],
            "body": "## Owner review: ready to merge\n\nPlease fix the typo in the header first.",
        }
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        res = self.cli.detect_post_ready_human_feedback(
            facts["pr"],
            author_login=OWNER,
            owner_login=OWNER,
            bot_logins=set(),
            ready_at=facts["ready_at"],
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=facts["commits"],
            merged_at=facts["merged_at"],
        )
        self.assertEqual(res["classification"], "escape")

    def classify_body(self, body: str, **over: Any) -> dict[str, Any]:
        case = {**CASES[314], "body": body}
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        kwargs: dict[str, Any] = {
            "author_login": OWNER,
            "owner_login": OWNER,
            "bot_logins": set(),
            "ready_at": facts["ready_at"],
            "head_committed_at": None,
            "head_is_merge_sync": False,
            "commits": facts["commits"],
            "merged_at": facts["merged_at"],
        }
        kwargs.update(over)
        return self.cli.detect_post_ready_human_feedback(facts["pr"], **kwargs)

    def test_a_clean_title_over_a_request_in_other_words_is_still_an_escape(self) -> None:
        for text in (
            "Please add a test for an empty cart.",
            "Fix the typo in the header first.",
            "One small correction: the docstring of `price_for` names the wrong unit.",
            "The empty cart case needs a test.",
            "- Rename `tmp` to something that says what it holds.",
            "This must handle a zero price.",
            "Two nits in the docstring.",
            "Can you check the empty cart case?",
            "Test the empty cart case as well.",
        ):
            res = self.classify_body(f"## Owner review: ready to merge\n\n{text}")
            self.assertEqual(res["classification"], "escape", text)
            self.assertFalse(res["evidence"][0]["approval"], text)
        for text in (
            "Read the whole diff. Nothing to change.",
            "No nits. No changes needed.",
            "Ran the suite twice; both runs were green.",
            "Test suite passed locally.",
            "- Check results are all green.",
        ):
            res = self.classify_body(f"## Owner review: ready to merge\n\n{text}")
            self.assertEqual(res["classification"], "follow_up", text)

    def test_a_question_mark_in_code_or_in_a_web_address_is_not_a_question(self) -> None:
        for text in (
            # A query string in inline code.
            "The share link now keeps `?source=email` when it is copied.",
            "Checked that `GET /items?page=2` still answers and that ``a ? b : c`` is gone.",
            # A bare query string in a sentence.
            "The share link now keeps ?source= when it is copied.",
            # A web address with a query string.
            "Opened https://example.com/items?page=2&sort=asc by hand and it loads.",
            "Compared with <https://example.com/search?q=cart> and (www.example.com/a?b=c).",
        ):
            body = f"## Owner review: ready to merge\n\n{text}"
            self.assertFalse(self.cli._text_under_title_asks_for_work(body), text)
            res = self.classify_body(body)
            self.assertEqual(res["classification"], "follow_up", text)
            self.assertTrue(res["evidence"][0]["approval"], text)
        for text in (
            # A real question still holds the approval back.
            "Does the share link keep the source?",
            "Is `?source=email` still needed?",
            "Did you open https://example.com/items?page=2?",
            "Is this the same as https://example.com/items?",
            "Why (really?) is the cache skipped",
            'The note says "is this safe?" and nobody answered.',
            # Emphasis, or no space after the mark.
            "_Did you handle the empty cart?_",
            "Did we handle empty carts?Seems broken.",
            "Ready?/Not sure about empty carts.",
            # Backticks that do not pair up as the writer meant.
            "Why does `foo`` return null? See `bar`.",
            "Why does `price_for(0) return None? Check `total too.",
        ):
            body = f"## Owner review: ready to merge\n\n{text}"
            self.assertTrue(self.cli._text_under_title_asks_for_work(body), text)
            self.assertEqual(self.classify_body(body)["classification"], "escape", text)
        # The same reading of "?" in the title.
        says_ready = self.cli._title_says_ready_to_merge
        self.assertTrue(says_ready("Ready to merge (`?source=` kept)"))
        self.assertFalse(says_ready("Ready to merge?"))
        self.assertFalse(says_ready("Is this ready to merge?The totals are wrong."))
        # Words in inline code or in a web address still count against the verdict.
        for title in (
            "## Owner review: `not` ready to merge",
            "## Owner review: ready to merge (`1 nit`)",
            "## Owner review: ready to merge (`needs fix`)",
            "## Owner review: ready to merge (see https://example.com/acme/repo/pull/314/changes)",
        ):
            self.assertFalse(says_ready(title), title)

    def test_a_question_or_a_complaint_in_the_title_is_not_an_approval(self) -> None:
        for title in (
            "Is this ready to merge?",
            "Ready to merge?",
            "Marked ready to merge too early",
            "Ready to merge prematurely",
            "Not yet ready to merge",
            "Ready to merge yet",
        ):
            self.assertFalse(self.cli._title_says_ready_to_merge(title), title)
            res = self.classify_body(f"{title}\n\nThe totals are wrong for an empty cart.")
            self.assertEqual(res["classification"], "escape", title)

    def test_the_title_rule_is_for_a_review_by_the_author_who_is_the_owner(self) -> None:
        body = "## Review: ready to merge\n\nThe totals are wrong for an empty cart."
        # Another person's comment review on a project with several reviewers.
        res = self.classify_body(body, author_login="worker-bot-user")
        self.assertEqual(res["classification"], "escape")
        self.assertEqual(res["evidence"][0]["approval_basis"], "")
        # The author is not the configured owner.
        res = self.classify_body(body, owner_login="someone-else", workers_share_owner_login=False)
        self.assertEqual(
            res["classification"], "none", "an author who is not the owner is not read"
        )
        # An inline note is not a review with a title.
        case = {**CASES[314]}
        pr = pull_request(case)
        pr["reviews"] = {"nodes": []}
        pr["reviewThreads"] = {
            "nodes": [
                {
                    "path": "src/app.py",
                    "line": 3,
                    "comments": {
                        "nodes": [
                            {
                                "author": {"login": OWNER},
                                "createdAt": at(20),
                                "body": "Ready to merge\n\nThis line is wrong.",
                            }
                        ]
                    },
                }
            ]
        }
        facts = self.cli._escape_facts_from_response({"data": {"repository": {"pullRequest": pr}}})
        res = self.cli.detect_post_ready_human_feedback(
            facts["pr"],
            author_login=OWNER,
            owner_login=OWNER,
            bot_logins=set(),
            ready_at=facts["ready_at"],
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=facts["commits"],
            merged_at=facts["merged_at"],
        )
        self.assertEqual(res["classification"], "escape")

    def test_a_commit_behind_a_gap_in_the_list_is_not_called_merged_in(self) -> None:
        # The first parent of m1 is not in the list, so fix1 cannot be placed: it is
        # neither on the line that can be walked nor reachable through a merge.
        nodes = [
            commit_node("fix1", 30, "a2"),
            commit_node("s1", 31, "stack0"),
            commit_node("m1", 32, "gone", "s1"),
        ]
        lineage = {c["oid"]: c["via_merge"] for c in self.cli.pr_commit_facts(nodes, "m1")}
        self.assertEqual(lineage, {"fix1": None, "s1": True, "m1": False})

    def test_the_head_commit_alone_still_names_the_commit(self) -> None:
        facts = self.facts(311)
        res = self.cli.detect_post_ready_human_feedback(
            facts["pr"],
            author_login=OWNER,
            owner_login=OWNER,
            bot_logins=set(),
            ready_at=facts["ready_at"],
            head_committed_at=dt(30),
            head_is_merge_sync=False,
            head_oid="f311",
        )
        self.assertEqual(res["classification"], "escape")
        self.assertEqual(res["fix"], {"commit": "f311", "at": at(30), "checked": False})

    def test_the_review_looked_up_is_the_one_that_decided(self) -> None:
        # bob's friendly comment and approval came before the second agent approval;
        # alice's request for changes came after it.
        pr = {
            "comments": {
                "nodes": [
                    {"author": {"login": "bob"}, "createdAt": at(15), "body": "Nice cleanup."}
                ]
            },
            "reviews": {
                "nodes": [
                    {
                        "authorAssociation": "COLLABORATOR",
                        "author": {"login": "bob"},
                        "state": "APPROVED",
                        "submittedAt": at(18),
                        "body": "",
                    },
                    {
                        "authorAssociation": "COLLABORATOR",
                        "author": {"login": "alice"},
                        "state": "CHANGES_REQUESTED",
                        "submittedAt": at(30),
                        "body": "The totals are wrong.",
                    },
                ]
            },
            "reviewThreads": {"nodes": []},
        }
        res = self.cli.detect_post_ready_human_feedback(
            pr,
            author_login="worker-bot-user",
            owner_login=OWNER,
            bot_logins=set(),
            ready_at=dt(10),
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=[],
            workers_share_owner_login=False,
        )
        self.assertEqual(res["rule"], "changes_requested")
        self.assertEqual(res["review_at"], at(30))
        approvals = [
            {
                "event": "ADV_REVIEW_CLEAN",
                "at": at(12),
                "commit": "c1",
                "agent": "a",
                "_when": dt(12),
            },
            {
                "event": "ADV_REVIEW_CLEAN",
                "at": at(25),
                "commit": "c2",
                "agent": "a",
                "_when": dt(25),
            },
        ]
        extras = self.cli.escape_record_extras(res, approvals)
        self.assertEqual(extras["agent_approval"]["commit"], "c2")

    def test_commits_that_came_in_by_a_merge_are_not_a_following_commit(self) -> None:
        res = self.classify(315)
        self.assertEqual(res["classification"], "none")
        entry = res["evidence"][0]
        self.assertFalse(entry["approval"])
        self.assertFalse(entry["followed_by_fix"])
        self.assertNotIn("fix_commit", entry)
        lineage = {c["oid"]: c["via_merge"] for c in self.facts(315)["commits"]}
        self.assertEqual(
            lineage,
            {
                "a1": False,
                "a2": False,
                "s1": True,
                "s2": True,
                "m1": False,
                "b9": True,
                "m2": False,
            },
        )
        # A real fix on the pull request's own line after the merges still counts.
        case = {
            **CASES[315],
            "commits": [*CASES[315]["commits"], commit_node("f315", 35, "m2")],
            "head": "f315",
        }
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        res = self.classify(315, commits=facts["commits"])
        self.assertEqual(res["classification"], "escape")
        self.assertEqual(res["evidence"][0]["fix_commit"], "f315")

    def test_when_the_line_of_a_commit_cannot_be_told_it_counts_and_says_so(self) -> None:
        # No parent ids (an answer in the older shape): every one-parent commit counts, as
        # before, and the evidence says its line was not checked.
        case = json.loads(json.dumps(CASES[315]))
        for node in case["commits"]:
            del node["commit"]["parents"]["nodes"]
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        self.assertEqual({c["via_merge"] for c in facts["commits"]}, {None})
        res = self.classify(315, commits=facts["commits"])
        self.assertEqual(res["classification"], "escape")
        entry = res["evidence"][0]
        self.assertEqual(entry["fix_commit"], "s1")
        self.assertFalse(entry["fix_commit_checked"])
        # The head is not in the list: the same.
        case = {**CASES[315], "head": "zz"}
        resp = {"data": {"repository": {"pullRequest": pull_request(case)}}}
        facts = self.cli._escape_facts_from_response(resp)
        self.assertEqual({c["via_merge"] for c in facts["commits"]}, {None})
        # Commits given the old way, as (time, is a merge): the same.
        res = self.classify(315, commits=[(dt(30), False)])
        self.assertEqual(res["classification"], "escape")
        self.assertEqual(res["evidence"][0]["fix_commit"], "")
        self.assertFalse(res["evidence"][0]["fix_commit_checked"])

    def test_the_evidence_names_the_commit_that_decided(self) -> None:
        res = self.classify(311)
        entry = res["evidence"][0]
        self.assertEqual(
            (entry["fix_commit"], entry["fix_commit_at"], entry["fix_commit_checked"]),
            ("f311", at(30), True),
        )
        self.assertEqual(entry["approval_basis"], "")
        res = self.classify(314)
        entry = res["evidence"][0]
        self.assertEqual((entry["fix_commit"], entry["fix_commit_at"]), ("f314", at(33)))


class EvidenceInTheRecordTests(unittest.TestCase):
    """What the sweep and a re-check save, so a record can be checked from the file alone."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, owner_login=OWNER)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.escapes = self.runtime / "human_escapes.jsonl"
        rows: list[dict[str, Any]] = []
        seq = 0
        for number in CASES:
            seq += 1
            rows.append(
                {
                    "seq": seq,
                    "ts": at(12),
                    "issue": number - 200,
                    "pr": number,
                    "event": "ADV_REVIEW_CLEAN",
                    "head_oid": "a2",
                    "agent": f"adv-rev-{number - 200}",
                }
            )
            seq += 1
            rows.append(
                {"seq": seq, "ts": at(50), "issue": number - 200, "pr": number, "event": "MERGED"}
            )
        # An agent approval after the review is not the one that came before it.
        rows.append(
            {
                "seq": 90,
                "ts": at(40),
                "issue": 111,
                "pr": 311,
                "event": "ADV_REVIEW_CLEAN",
                "head_oid": "f311",
                "agent": "adv-rev-111",
            }
        )
        (self.runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )

    def fetch(self) -> Any:
        def fake(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num not in CASES:
                return None
            resp = {"data": {"repository": {"pullRequest": pull_request(CASES[pr_num])}}}
            return self.cli._escape_facts_from_response(resp)

        return mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fake)

    def sweep(self, *flags: str) -> tuple[int, str, str]:
        argv = ["--repo-dir", str(self.repo), "escapes", "--reclassify", "--all-merged", *flags]
        with self.fetch():
            return run_cli(self.cli, argv)

    def rows(self) -> dict[int, dict[str, Any]]:
        lines = self.escapes.read_text(encoding="utf-8").splitlines()
        return {r["pr"]: r for r in map(json.loads, lines)}

    def test_the_five_cases_through_the_sweep(self) -> None:
        code, out, err = self.sweep()
        self.assertEqual(code, 0, err)
        rows = self.rows()
        self.assertEqual(
            {n: r["classification"] for n, r in rows.items()},
            {311: "escape", 312: "escape", 313: "escape", 314: "follow_up"},
        )
        self.assertNotIn(315, rows, "nothing led to work, so there is no record")
        self.assertIn("Human escapes: 3 of 5 merged PRs (60%)", out)

    def test_a_record_keeps_the_deciding_commit_and_the_agent_approval(self) -> None:
        self.assertEqual(self.sweep()[0], 0)
        row = self.rows()[311]
        self.assertEqual(
            (row["fix_commit"], row["fix_commit_at"], row["fix_commit_checked"]),
            ("f311", at(30), True),
        )
        self.assertEqual(
            row["agent_approval"],
            {"event": "ADV_REVIEW_CLEAN", "at": at(12), "commit": "a2", "agent": "adv-rev-111"},
        )
        follow_up = self.rows()[314]
        self.assertEqual(follow_up["fix_commit"], "f314")
        self.assertEqual(follow_up["agent_approval"]["commit"], "a2")
        # The record is decided the same way from the file alone.
        for row in self.rows().values():
            self.assertEqual(
                self.cli.classify_stored_escape(row)[0], row["classification"], row["pr"]
            )

    def test_a_record_the_sweep_adds_says_which_version_swept(self) -> None:
        self.assertEqual(self.sweep()[0], 0)
        for row in self.rows().values():
            self.assertEqual(
                (row["found_by"], row["sweep_classifier"]),
                ("sweep", self.cli.ESCAPE_CLASSIFIER_VERSION),
            )

    def test_a_record_with_no_agent_approval_on_record_says_nothing_about_one(self) -> None:
        text = (self.runtime / "transitions.jsonl").read_text(encoding="utf-8")
        kept = [
            ln for ln in text.splitlines() if '"pr": 312, "event": "ADV_REVIEW_CLEAN"' not in ln
        ]
        (self.runtime / "transitions.jsonl").write_text("\n".join(kept) + "\n", encoding="utf-8")
        self.assertEqual(self.sweep()[0], 0)
        self.assertNotIn("agent_approval", self.rows()[312])

    def test_a_stored_record_gains_the_evidence_when_it_is_checked_again(self) -> None:
        # A record as 0.5.0 saved it: an owner review read as feedback, with a commit after.
        old = {
            "ts": at(51),
            "repo_slug": "acme-org/widget-api",
            "pr": 314,
            "issue": 114,
            "human_reviewers": [OWNER],
            "reviewer_comments": [{"author": OWNER, "path": None, "line": None, "body": "x"}],
            "distilled": False,
            "classification": "escape",
            "rule": "comment_then_commit",
            "classifier": 2,
            "evidence": [
                {
                    "kind": "review",
                    "author": OWNER,
                    "state": "COMMENTED",
                    "at": at(20),
                    "approval": False,
                    "asks_for_change": False,
                    "followed_by_fix": True,
                }
            ],
        }
        self.escapes.write_text(json.dumps(old) + "\n", encoding="utf-8")
        code, out, _ = self.sweep()
        self.assertEqual(code, 0)
        self.assertIn("PR #314: escape -> follow_up (commit_after_approval)", out)
        row = self.rows()[314]
        self.assertEqual(row["classification"], "follow_up")
        self.assertEqual(row["classifier"], self.cli.ESCAPE_CLASSIFIER_VERSION)
        self.assertEqual(row["fix_commit"], "f314")
        self.assertEqual(row["agent_approval"]["at"], at(12))
        self.assertTrue(row["evidence"][0]["approval"])
        # Offline, the old record keeps the answer its stored evidence gives.
        self.assertEqual(self.cli.classify_stored_escape(old), ("escape", "comment_then_commit"))


if __name__ == "__main__":
    unittest.main()
