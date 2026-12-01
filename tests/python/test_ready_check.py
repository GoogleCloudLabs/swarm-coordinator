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

"""The Ready check: what stops a pull request from being marked ready for human review.

Covers the named blockers of `promote-ready`, the same check on `board --event TAKEOVER`,
and pull request data that could not be read in full.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    REPO_ROOT,
    check_run,
    commit_file,
    enrich_rows,
    load_cli,
    make_repo,
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    write_config,
)

LGTM = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
CHANGES = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: CODE_BUG\n\n**Blocking Issues**\n- **B1:** the retry path drops the last item.\n"
)


class ReadyCheckBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('hi')\n", "feat: app")
        self.short = self.head[:7]
        record_gate_pass(self.repo, self.head, issue=7)

    def clean_node(self, **overrides: Any) -> dict:
        comments = overrides.pop(
            "comments",
            [review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")],
        )
        return pr_node(7, self.head, comments=comments, **overrides)

    def codes(self, node: dict, **cfg: Any) -> list[str]:
        row = enrich_rows(self.cli, self.repo, [node], **cfg)[0]
        return [b["code"] for b in self.cli.promote_ready_blockers(row)]


class NamedBlockerTests(ReadyCheckBase):
    def test_a_clean_pull_request_has_no_blockers(self) -> None:
        self.assertEqual(self.codes(self.clean_node()), [])

    def test_bot_findings_in_the_review_summary_block(self) -> None:
        review = {
            "databaseId": 91,
            "state": "COMMENTED",
            "submittedAt": "2026-11-07T12:10:00Z",
            "author": {"login": "code-review[bot]"},
            "commit": {"oid": self.head},
            "body": "## Review summary\n\n### Inline Comments\n\n🔴 src/app.py: unchecked None",
        }
        self.assertIn("BOT_REVIEW_SUMMARY_FINDINGS", self.codes(self.clean_node(reviews=[review])))

    def test_bot_summary_on_an_older_commit_does_not_block(self) -> None:
        review = {
            "databaseId": 91,
            "state": "COMMENTED",
            "submittedAt": "2026-11-07T10:10:00Z",
            "author": {"login": "code-review[bot]"},
            "commit": {"oid": "0" * 40},
            "body": "### Inline Comments\n\n🔴 src/app.py: unchecked None",
        }
        self.assertEqual(self.codes(self.clean_node(reviews=[review])), [])

    def test_merge_conflict_blocks(self) -> None:
        self.assertIn("MERGE_CONFLICT", self.codes(self.clean_node(merge_state="DIRTY")))

    def _human_review(self, at: str, oid: str | None = None) -> dict:
        return {
            "databaseId": 55,
            "state": "CHANGES_REQUESTED",
            "submittedAt": at,
            "authorAssociation": "COLLABORATOR",
            "author": {"login": "maintainer"},
            "commit": {"oid": oid or self.head},
            "body": "Please handle the empty list.",
        }

    def test_human_change_request_with_nothing_after_it_blocks(self) -> None:
        node = self.clean_node(reviews=[self._human_review("2026-11-07T12:20:00Z")])
        self.assertIn("HUMAN_CHANGES_REQUESTED", self.codes(node))

    def test_human_change_request_followed_by_a_reply_does_not_block(self) -> None:
        node = self.clean_node(
            reviews=[self._human_review("2026-11-07T12:20:00Z")],
            comments=[
                review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z"),
                review_comment(
                    "The empty list is rejected one level up, see `validate()`.",
                    at="2026-11-07T12:40:00Z",
                ),
            ],
        )
        self.assertNotIn("HUMAN_CHANGES_REQUESTED", self.codes(node))

    def test_a_review_verdict_posted_later_is_not_a_reply_to_the_human(self) -> None:
        node = self.clean_node(
            reviews=[self._human_review("2026-11-07T11:50:00Z")],
            comments=[review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")],
        )
        self.assertIn("HUMAN_CHANGES_REQUESTED", self.codes(node))

    def test_human_change_request_followed_by_a_commit_does_not_block(self) -> None:
        old_head = self.head
        new_head = commit_file(self.repo, "src/app.py", "print('fixed')\n", "fix: empty list")
        record_gate_pass(self.repo, new_head, issue=7)
        node = pr_node(
            7,
            new_head,
            committed_at="2026-11-07T13:00:00Z",
            reviews=[self._human_review("2026-11-07T12:20:00Z", oid=old_head)],
            comments=[
                review_comment(LGTM.format(k=2, sha=new_head[:7]), at="2026-11-07T13:10:00Z")
            ],
        )
        self.assertNotIn("HUMAN_CHANGES_REQUESTED", self.codes(node))

    def test_base_branch_other_than_configured_main_blocks(self) -> None:
        self.assertIn("BASE_NOT_MAIN", self.codes(self.clean_node(base="feat/6-parent")))

    def test_base_branch_follows_the_configured_main_branch(self) -> None:
        self.assertNotIn(
            "BASE_NOT_MAIN", self.codes(self.clean_node(base="develop"), base_branch="develop")
        )
        self.assertIn(
            "BASE_NOT_MAIN", self.codes(self.clean_node(base="main"), base_branch="develop")
        )

    def test_fix_round_limit_blocks(self) -> None:
        comments = [
            review_comment(CHANGES.format(k=k, sha=self.short), at=f"2026-11-07T12:{k}0:00Z")
            for k in (1, 2, 3)
        ]
        codes = self.codes(self.clean_node(comments=comments))
        self.assertIn("FIX_ROUND_LIMIT_REACHED", codes)

    def test_conflict_on_a_draft_is_seen_through_the_mergeable_field(self) -> None:
        # The code host reports the merge state of every draft as DRAFT, so only the
        # mergeable field can show a conflict before the pull request is marked ready.
        node = self.clean_node(merge_state="DRAFT", extra={"mergeable": "CONFLICTING"})
        self.assertIn("MERGE_CONFLICT", self.codes(node))

    def test_mergeable_draft_has_no_conflict_blocker(self) -> None:
        node = self.clean_node(merge_state="DRAFT", extra={"mergeable": "MERGEABLE"})
        self.assertEqual(self.codes(node), [])

    def test_mergeability_still_being_worked_out_blocks_with_its_own_name(self) -> None:
        node = self.clean_node(merge_state="DRAFT", extra={"mergeable": "UNKNOWN"})
        self.assertEqual(self.codes(node), ["MERGEABILITY_UNKNOWN"])

    def test_open_pr_query_asks_for_the_mergeable_field(self) -> None:
        self.assertRegex(" ".join(self.cli._OPEN_PRS_GQL_QUERY.split()), r"\bmergeable\b ")

    def _blockers(self, node: dict) -> dict[str, str]:
        row = enrich_rows(self.cli, self.repo, [node])[0]
        return {b["code"]: b["detail"] for b in self.cli.promote_ready_blockers(row)}

    def test_unclear_verdict_has_its_own_blocker_that_quotes_the_line(self) -> None:
        body = (
            f"### Adversarial Review — Round 1 (`{self.short}`)\nVerdict: LGTM once CI is green\n"
        )
        blockers = self._blockers(
            self.clean_node(comments=[review_comment(body, at="2026-11-07T12:00:00Z")])
        )
        self.assertIn("ADV_VERDICT_UNCLEAR", blockers)
        self.assertNotIn("ADV_LGTM_MISSING", blockers)
        self.assertIn("Verdict: LGTM once CI is green", blockers["ADV_VERDICT_UNCLEAR"])

    def test_an_approval_that_names_no_commit_is_explained(self) -> None:
        title = "### Adversarial Review — Round 1 — LGTM"
        blockers = self._blockers(
            self.clean_node(comments=[review_comment(title, at="2026-11-07T12:00:00Z")])
        )
        self.assertIn("ADV_VERDICT_UNCLEAR", blockers)
        self.assertIn(title, blockers["ADV_VERDICT_UNCLEAR"])
        self.assertIn("commit", blockers["ADV_VERDICT_UNCLEAR"])

    def test_no_review_comment_at_all_reads_as_missing(self) -> None:
        blockers = self._blockers(self.clean_node(comments=[]))
        self.assertIn("ADV_LGTM_MISSING", blockers)
        self.assertNotIn("ADV_VERDICT_UNCLEAR", blockers)

    def test_a_rejection_is_not_reported_as_unclear(self) -> None:
        blockers = self._blockers(
            self.clean_node(
                comments=[
                    review_comment(CHANGES.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")
                ]
            )
        )
        self.assertIn("ADV_LGTM_MISSING", blockers)
        self.assertNotIn("ADV_VERDICT_UNCLEAR", blockers)

    def test_each_blocker_has_its_own_code_and_detail(self) -> None:
        node = self.clean_node(merge_state="DIRTY", base="feat/6-parent")
        row = enrich_rows(self.cli, self.repo, [node])[0]
        blockers = self.cli.promote_ready_blockers(row)
        codes = [b["code"] for b in blockers]
        self.assertEqual(len(codes), len(set(codes)))
        for blocker in blockers:
            self.assertTrue(blocker["detail"].strip())


class IncompleteDataTests(ReadyCheckBase):
    """A pull request that could not be read in full must never look ready."""

    def setUp(self) -> None:
        super().setUp()
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )

    def _router(self, *, review_comments: list[dict] | None = None, fail: tuple[str, ...] = ()):
        lgtm = LGTM.format(k=1, sha=self.short)

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            for needle in fail:
                if needle in endpoint:
                    raise RuntimeError("simulated code-host outage")
            if "/pulls/7/comments" in endpoint:
                return list(review_comments or []) if "page=1" in endpoint else []
            if "/issues/7/comments" in endpoint:
                if "page=1" not in endpoint:
                    return []
                return [
                    {
                        "id": 1,
                        "user": {"login": "leaddev"},
                        "author_association": "OWNER",
                        "created_at": "2026-11-07T12:00:00Z",
                        "body": lgtm,
                    }
                ]
            if "/pulls/7/reviews" in endpoint or "/pulls/7/files" in endpoint:
                return [{"filename": "src/app.py"}] if "files" in endpoint else []
            if endpoint.endswith("/pulls/7"):
                return {
                    "number": 7,
                    "title": "feat: change (#7)",
                    "body": "Closes #7",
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
            if "/check-runs" in endpoint:
                return {
                    "check_runs": [
                        {
                            "name": "ci",
                            "status": "completed",
                            "conclusion": "success",
                            "started_at": "2026-11-07T11:00:00Z",
                            "completed_at": "2026-11-07T11:05:00Z",
                        }
                    ]
                }
            if "/status" in endpoint:
                return {"statuses": []}
            if "/commits/" in endpoint:
                return {"commit": {"committer": {"date": "2026-11-07T09:00:00Z"}}}
            return []

        return fake_rest

    def _fallback_row(self, **router_kwargs: Any) -> dict[str, Any]:
        cfg = router_kwargs.pop("cfg", {})
        with mock.patch.object(self.cli, "gh_rest_json", side_effect=self._router(**router_kwargs)):
            nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        return enrich_rows(self.cli, self.repo, nodes, **cfg)[0]

    def _codes(self, row: dict[str, Any]) -> list[str]:
        return [b["code"] for b in self.cli.promote_ready_blockers(row)]

    def test_fallback_with_no_review_comments_is_complete(self) -> None:
        row = self._fallback_row()
        self.assertEqual(row["data_gaps"], [])
        self.assertEqual(self._codes(row), [])

    def test_fallback_with_review_comments_cannot_tell_if_threads_are_resolved(self) -> None:
        row = self._fallback_row(
            review_comments=[{"id": 5, "user": {"login": "maintainer"}, "body": "nit"}]
        )
        self.assertIn("review_threads", row["data_gaps"])
        self.assertIn("REVIEW_THREADS_UNKNOWN", self._codes(row))

    def test_failed_review_comment_call_is_unknown_not_empty(self) -> None:
        row = self._fallback_row(fail=("/pulls/7/comments",))
        self.assertIn("review_threads", row["data_gaps"])
        self.assertIn("REVIEW_THREADS_UNKNOWN", self._codes(row))

    def test_failed_check_results_call_reads_as_unknown_not_green(self) -> None:
        row = self._fallback_row(fail=("/check-runs",))
        self.assertIn("checks", row["data_gaps"])
        self.assertTrue(row["checks_unknown"])
        self.assertFalse(row["ci_settled_5m"])
        self.assertIn("CHECKS_UNKNOWN", self._codes(row))

    def test_failed_check_results_call_is_not_read_as_a_project_without_checks(self) -> None:
        row = self._fallback_row(fail=("/check-runs", "/status"), cfg={"ci": "none"})
        self.assertFalse(row["ci_not_required"])
        self.assertIn("CHECKS_UNKNOWN", self._codes(row))
        self.assertFalse(row["next_action"].startswith(("READY", "DRY_RUN_HOLD")))

    def test_a_ready_pull_request_with_unknown_threads_is_not_offered_for_merge(self) -> None:
        with mock.patch.object(
            self.cli,
            "gh_rest_json",
            side_effect=self._router(
                review_comments=[{"id": 5, "user": {"login": "maintainer"}, "body": "nit"}]
            ),
        ):
            nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        nodes[0]["isDraft"] = False
        nodes[0]["reviewDecision"] = "APPROVED"
        row = enrich_rows(self.cli, self.repo, nodes)[0]
        self.assertTrue(row["next_action"].startswith("WAITING_COMPLETE_DATA"))

    def test_rich_query_reports_review_threads_it_could_not_page(self) -> None:
        node = self.clean_node()
        node["reviewThreads"]["pageInfo"] = {"hasNextPage": True}
        row = enrich_rows(self.cli, self.repo, [self.cli._mark_truncated_connections(node)])[0]
        self.assertIn("review_threads", row["data_gaps"])
        self.assertIn("REVIEW_THREADS_UNKNOWN", self._codes(row))

    def test_rich_query_reports_checks_it_could_not_page(self) -> None:
        node = self.clean_node(contexts=[check_run()])
        rollup = node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]
        rollup["contexts"]["pageInfo"] = {"hasNextPage": True}
        row = enrich_rows(self.cli, self.repo, [self.cli._mark_truncated_connections(node)])[0]
        self.assertIn("checks", row["data_gaps"])
        self.assertIn("CHECKS_UNKNOWN", self._codes(row))

    def _thread(self, n: int, resolved: bool) -> dict:
        return {
            "id": f"T{n}",
            "isResolved": resolved,
            "isOutdated": False,
            "path": "src/app.py",
            "line": n,
            "comments": {
                "nodes": [
                    {
                        "databaseId": n,
                        "authorAssociation": "COLLABORATOR",
                        "author": {"login": "maintainer"},
                        "body": f"thread {n}",
                        "createdAt": "2026-11-07T12:10:00Z",
                    }
                ]
            },
        }

    def test_rich_query_pages_the_rest_of_the_review_threads(self) -> None:
        node = self.clean_node(threads=[self._thread(n, True) for n in range(30)])
        node["reviewThreads"]["pageInfo"] = {"hasNextPage": True}
        all_threads = [self._thread(n, True) for n in range(34)] + [self._thread(34, False)]
        asked: list[Any] = []

        def fake_gql(_query: str, **variables: Any) -> dict:
            asked.append(variables.get("after"))
            start = 0 if not variables.get("after") else int(variables["after"])
            page = all_threads[start : start + 20]
            more = start + 20 < len(all_threads)
            return {
                "data": {
                    "repository": {
                        "pullRequest": {
                            "reviewThreads": {
                                "pageInfo": {
                                    "hasNextPage": more,
                                    "endCursor": str(start + 20) if more else None,
                                },
                                "nodes": page,
                            }
                        }
                    }
                }
            }

        with mock.patch.object(self.cli, "gql", side_effect=fake_gql):
            done = self.cli._complete_rich_pr_node(node, self.remote, gh_cli="gh")
        self.assertEqual(len(done["reviewThreads"]["nodes"]), 35)
        self.assertEqual(len(asked), 2)
        row = enrich_rows(self.cli, self.repo, [done])[0]
        self.assertEqual(row["data_gaps"], [])
        self.assertIn("UNRESOLVED_HUMAN_THREADS", self._codes(row))

    def test_review_threads_stay_unknown_when_paging_them_fails(self) -> None:
        node = self.clean_node(threads=[self._thread(n, True) for n in range(30)])
        node["reviewThreads"]["pageInfo"] = {"hasNextPage": True}
        with mock.patch.object(self.cli, "gql", side_effect=RuntimeError("paused")):
            done = self.cli._complete_rich_pr_node(node, self.remote, gh_cli="gh")
        row = enrich_rows(self.cli, self.repo, [done])[0]
        self.assertIn("REVIEW_THREADS_UNKNOWN", self._codes(row))

    def test_rich_query_reads_the_rest_of_the_checks_over_rest(self) -> None:
        node = self.clean_node(contexts=[check_run(name=f"ci-{n}") for n in range(50)])
        rollup = node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]
        rollup["contexts"]["pageInfo"] = {"hasNextPage": True}
        runs = [
            {"name": f"ci-{n}", "status": "completed", "conclusion": "success"} for n in range(60)
        ]
        runs[55]["conclusion"] = "failure"

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            if "/check-runs" in endpoint:
                page = int(endpoint.split("&page=")[1]) if "&page=" in endpoint else 1
                return {"total_count": 60, "check_runs": runs[(page - 1) * 100 : page * 100]}
            if "/status" in endpoint:
                return {"total_count": 0, "statuses": []}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            done = self.cli._complete_rich_pr_node(node, self.remote, gh_cli="gh")
        row = enrich_rows(self.cli, self.repo, [done])[0]
        self.assertEqual(row["data_gaps"], [])
        self.assertEqual(row["failing_checks"], ["ci-55:FAILURE"])

    def _ready_check_during_a_pause(self, gql_effect: Any) -> list[str]:
        """Run the Ready check on a pull request whose data came over REST."""
        with mock.patch.object(
            self.cli,
            "gh_rest_json",
            side_effect=self._router(
                review_comments=[{"id": 5, "user": {"login": "maintainer"}, "body": "nit"}]
            ),
        ):
            nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        cfg = dict(self.cli.DEFAULT_CONFIG)
        cfg.update({"settle_seconds": 0, "default_reviewers": []})
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, "paused")
            ),
            mock.patch.object(self.cli, "gql", side_effect=gql_effect),
        ):
            _row, blockers = self.cli.run_ready_check(
                self.repo, cfg, self.remote, "gh", self.repo, 7
            )
        return [b["code"] for b in blockers]

    def _threads_answer(self, threads: list[dict]) -> dict:
        return {
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewThreads": {"pageInfo": {"hasNextPage": False}, "nodes": threads}
                    }
                }
            }
        }

    def test_ready_check_reads_the_thread_state_that_the_fallback_cannot(self) -> None:
        resolved = self._threads_answer([self._thread(1, True)])
        self.assertEqual(self._ready_check_during_a_pause(lambda *_a, **_k: resolved), [])

    def test_ready_check_sees_an_unresolved_thread_during_a_pause(self) -> None:
        unresolved = self._threads_answer([self._thread(1, False)])
        self.assertEqual(
            self._ready_check_during_a_pause(lambda *_a, **_k: unresolved),
            ["UNRESOLVED_HUMAN_THREADS"],
        )

    def test_ready_check_quarantines_untrusted_thread_during_a_pause(self) -> None:
        untrusted = self._thread(2, False)
        untrusted["comments"]["nodes"][0]["authorAssociation"] = "NONE"
        untrusted["comments"]["nodes"][0]["author"] = {"login": "stranger"}
        self.assertEqual(
            self._ready_check_during_a_pause(lambda *_a, **_k: self._threads_answer([untrusted])),
            ["UNRESOLVED_UNTRUSTED_THREADS"],
        )

    def test_ready_check_refuses_when_the_thread_state_still_cannot_be_read(self) -> None:
        codes = self._ready_check_during_a_pause(RuntimeError("rate limit"))
        self.assertEqual(codes, ["REVIEW_THREADS_UNKNOWN"])

    def test_unread_data_is_not_a_bot_concern(self) -> None:
        concerns = self.cli.bot_pr_state_concerns(
            {"data_gaps": ["checks"], "merge_state_status": "CLEAN", "failing_checks": []}, 31
        )
        self.assertEqual(concerns, [])
        conflict = self.cli.bot_pr_state_concerns(
            {"mergeable": "CONFLICTING", "merge_state_status": "DRAFT", "base_branch": "main"}, 31
        )
        self.assertEqual([c["code"] for c in conflict], ["MERGE_CONFLICT"])

    def test_bot_assessment_with_unread_data_says_later_and_records_nothing(self) -> None:
        node = pr_node(
            31,
            self.head,
            author="dependabot[bot]",
            branch="dependabot/pip/urllib3-2.2.3",
            title="Bump urllib3 from 2.2.2 to 2.2.3",
            files=["requirements.txt"],
            extra={"fetchGaps": ["checks"]},
        )
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], "paused")
            ),
            mock.patch.object(
                self.cli, "_fetch_pr_unified_diff", side_effect=AssertionError("no diff read")
            ),
        ):
            code, out, _err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "assess-bot-pr",
                    "--pr",
                    "31",
                    "--record",
                    "--post",
                    "--json",
                ],
            )
        self.assertEqual(code, 3)
        payload = json.loads(out)
        self.assertEqual(payload["verdict"], "INCOMPLETE")
        self.assertEqual(payload["recommended_action"], "ASSESS_AGAIN_LATER")
        self.assertEqual(payload["data_gaps"], ["checks"])
        self.assertIsNone(payload["recorded_transition"])
        runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.assertFalse((runtime / "transitions.jsonl").exists())
        self.assertFalse((runtime / "board.jsonl").exists())

    def test_open_pr_query_asks_whether_threads_and_checks_were_cut_off(self) -> None:
        query = " ".join(self.cli._OPEN_PRS_GQL_QUERY.split())
        self.assertRegex(query, r"reviewThreads\(first: \d+\) \{ pageInfo \{ hasNextPage \}")
        self.assertRegex(query, r"contexts\(first: \d+\) \{ pageInfo \{ hasNextPage \}")


class BoardTakeoverPreflightTests(ReadyCheckBase):
    """`board --post --event TAKEOVER` must pass the same check as `promote-ready`."""

    def _post(self, nodes: list[dict], *extra: str) -> tuple[int, str, str]:
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
        ):
            return run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "board",
                    "--post",
                    "--author",
                    "coordinator",
                    "--message",
                    "TAKEOVER PR #7 @pr-mgr",
                    "--issue",
                    "7",
                    "--pr",
                    "7",
                    "--event",
                    "TAKEOVER",
                    "--json",
                    *extra,
                ],
            )

    def _runtime_lines(self, name: str) -> list[dict]:
        path = self.repo / ".agents" / "coordinator" / "runtime" / name
        if not path.is_file():
            return []
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln]

    def test_takeover_is_refused_when_the_ready_check_fails(self) -> None:
        node = self.clean_node(comments=[])
        code, _out, err = self._post([node])
        self.assertNotEqual(code, 0)
        self.assertIn("ADV_LGTM_MISSING", err)
        self.assertEqual(self._runtime_lines("transitions.jsonl"), [])
        self.assertEqual(self._runtime_lines("board.jsonl"), [])

    def test_takeover_is_refused_for_an_unknown_pull_request(self) -> None:
        code, _out, err = self._post([])
        self.assertNotEqual(code, 0)
        self.assertIn("PR_NOT_OPEN", err)
        self.assertEqual(self._runtime_lines("transitions.jsonl"), [])

    def test_takeover_is_recorded_when_the_ready_check_passes(self) -> None:
        code, out, _err = self._post([self.clean_node()])
        self.assertEqual(code, 0)
        events = [row["event"] for row in self._runtime_lines("transitions.jsonl")]
        self.assertEqual(events, ["TAKEOVER"])
        self.assertEqual(json.loads(out)["transition"]["event"], "TAKEOVER")

    def test_takeover_needs_a_pull_request_number_when_delivery_uses_pull_requests(self) -> None:
        code, _out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "board",
                "--post",
                "--author",
                "coordinator",
                "--message",
                "TAKEOVER",
                "--issue",
                "7",
                "--event",
                "TAKEOVER",
            ],
        )
        self.assertNotEqual(code, 0)
        self.assertIn("--pr", err)
        self.assertEqual(self._runtime_lines("transitions.jsonl"), [])

    def test_announcing_a_takeover_that_is_already_recorded_adds_no_second_record(self) -> None:
        first, _out, _err = self._post([self.clean_node()])
        self.assertEqual(first, 0)
        # The pull request is now Ready and its checks are re-running. The announcement
        # for the same commit must still go through and must not record a duplicate.
        rerunning = self.clean_node(
            is_draft=False, contexts=[check_run(status="IN_PROGRESS", conclusion="")]
        )
        second, _out, _err = self._post([rerunning], "--head", self.head)
        self.assertEqual(second, 0)
        events = [row["event"] for row in self._runtime_lines("transitions.jsonl")]
        self.assertEqual(events, ["TAKEOVER"])
        self.assertEqual(len(self._runtime_lines("board.jsonl")), 2)

    def test_naming_the_default_transitions_file_does_not_skip_the_check(self) -> None:
        default_file = self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
        code, _out, err = self._post(
            [self.clean_node(comments=[])], "--transitions-file", str(default_file)
        )
        self.assertNotEqual(code, 0)
        self.assertIn("ADV_LGTM_MISSING", err)
        self.assertEqual(self._runtime_lines("transitions.jsonl"), [])

    def test_a_short_head_value_cannot_match_an_earlier_takeover(self) -> None:
        first, _out, _err = self._post([self.clean_node()])
        self.assertEqual(first, 0)
        # The pull request has a new head commit that nobody reviewed. One character of
        # the old commit id must not be taken as "already recorded".
        new_head = commit_file(self.repo, "src/app.py", "print('changed')\n", "fix: late change")
        moved = pr_node(
            7,
            new_head,
            comments=[review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T12:00:00Z")],
        )
        second, _out, err = self._post([moved], "--head", self.head[:1])
        self.assertNotEqual(second, 0)
        self.assertIn("LOCAL_GATE_NOT_VERIFIED_ON_HEAD", err)
        self.assertEqual(len(self._runtime_lines("transitions.jsonl")), 1)

    def test_other_events_are_not_slowed_by_the_ready_check(self) -> None:
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", side_effect=AssertionError("no fetch")
        ):
            code, _out, _err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "board",
                    "--post",
                    "--author",
                    "dev-7",
                    "--message",
                    "DRAFT_PR_OPEN #7",
                    "--issue",
                    "7",
                    "--pr",
                    "7",
                    "--event",
                    "DRAFT_PR_OPEN",
                ],
            )
        self.assertEqual(code, 0)


class TransitionTakeoverTests(ReadyCheckBase):
    """`transition --event TAKEOVER` runs the same live check, or records that it was forced."""

    def _transition(self, nodes: list[dict] | None, *extra: str) -> tuple[int, str, str]:
        fetch = (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", side_effect=AssertionError("no fetch")
            )
            if nodes is None
            else mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            )
        )
        with fetch:
            return run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "transition",
                    "--issue",
                    "7",
                    "--pr",
                    "7",
                    "--event",
                    "TAKEOVER",
                    "--json",
                    *extra,
                ],
            )

    def _records(self) -> list[dict]:
        path = self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
        if not path.is_file():
            return []
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln]

    def test_takeover_runs_the_full_ready_check(self) -> None:
        # A blocker that the old cached check could not see.
        code, _out, err = self._transition([self.clean_node(base="feat/6-parent")])
        self.assertNotEqual(code, 0)
        self.assertIn("BASE_NOT_MAIN", err)
        self.assertEqual(self._records(), [])

    def test_takeover_for_a_pull_request_missing_from_the_last_snapshot_is_refused(self) -> None:
        code, _out, err = self._transition([])
        self.assertNotEqual(code, 0)
        self.assertIn("PR_NOT_OPEN", err)
        self.assertEqual(self._records(), [])

    def test_takeover_with_no_snapshot_is_checked_live_and_recorded_when_clean(self) -> None:
        code, out, err = self._transition([self.clean_node()])
        self.assertEqual(code, 0, err)
        records = self._records()
        self.assertEqual([r["event"] for r in records], ["TAKEOVER"])
        self.assertEqual(records[0]["head_oid"], self.head)
        self.assertNotIn("forced", records[0])
        self.assertEqual(json.loads(out)["event"], "TAKEOVER")

    def test_takeover_without_a_pull_request_number_is_refused(self) -> None:
        code, _out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "transition", "--issue", "7", "--event", "TAKEOVER"],
        )
        self.assertNotEqual(code, 0)
        self.assertIn("--pr", err)
        self.assertEqual(self._records(), [])

    def test_a_second_takeover_for_the_same_commit_adds_no_record(self) -> None:
        self.assertEqual(self._transition([self.clean_node()])[0], 0)
        rerunning = self.clean_node(
            is_draft=False, contexts=[check_run(status="IN_PROGRESS", conclusion="")]
        )
        code, out, err = self._transition([rerunning])
        self.assertEqual(code, 0, err)
        self.assertEqual(len(self._records()), 1)
        self.assertEqual(json.loads(out)["seq"], 1)

    def test_forced_takeover_needs_a_reason(self) -> None:
        code, _out, err = self._transition(None, "--force")
        self.assertNotEqual(code, 0)
        self.assertIn("--reason", err)
        self.assertEqual(self._records(), [])

    def test_forced_takeover_records_that_it_was_forced_and_why(self) -> None:
        why = "code host is down; gate and review checked by hand"
        code, _out, err = self._transition(None, "--force", "--reason", why)
        self.assertEqual(code, 0, err)
        record = self._records()[0]
        self.assertIs(record["forced"], True)
        self.assertEqual(record["reason"], why)
        self.assertIn("forced", err.lower())

    def test_a_forced_record_does_not_let_a_later_takeover_skip_the_check(self) -> None:
        forced, _out, err = self._transition(
            None, "--force", "--reason", "manual recovery", "--head", self.head
        )
        self.assertEqual(forced, 0, err)
        code, _out, err = self._transition([self.clean_node(comments=[])])
        self.assertNotEqual(code, 0)
        self.assertIn("ADV_LGTM_MISSING", err)
        self.assertEqual(len(self._records()), 1)

    def _local_takeover(self, *extra: str) -> tuple[int, str, str]:
        write_config(self.repo, delivery_mode="local_branch")
        return run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "transition",
                "--issue",
                "7",
                "--event",
                "TAKEOVER",
                *extra,
            ],
        )

    def test_local_branch_takeover_needs_a_head_commit(self) -> None:
        code, _out, err = self._local_takeover()
        self.assertNotEqual(code, 0)
        self.assertIn("--head", err)
        self.assertEqual(self._records(), [])

    def test_local_branch_takeover_matches_a_short_commit_id_to_its_receipt(self) -> None:
        code, _out, err = self._local_takeover("--head", self.short)
        self.assertEqual(code, 0, err)
        self.assertEqual(self._records()[0]["head_oid"], self.head)

    def test_local_branch_takeover_without_a_receipt_is_refused(self) -> None:
        code, _out, err = self._local_takeover("--head", "abc1234")
        self.assertNotEqual(code, 0)
        self.assertIn("LOCAL_GATE_NOT_VERIFIED_ON_HEAD", err)
        self.assertEqual(self._records(), [])

    def test_forced_board_takeover_records_it_too(self) -> None:
        base = [
            "--repo-dir",
            str(self.repo),
            "board",
            "--post",
            "--author",
            "coordinator",
            "--message",
            "TAKEOVER PR #7 @pr-mgr",
            "--issue",
            "7",
            "--pr",
            "7",
            "--event",
            "TAKEOVER",
            "--force",
        ]
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", side_effect=AssertionError("no fetch")
        ):
            refused, _out, err = run_cli(self.cli, base)
            self.assertNotEqual(refused, 0)
            self.assertIn("--reason", err)
            self.assertEqual(self._records(), [])
            code, _out, err = run_cli(self.cli, [*base, "--reason", "recovering a lost record"])
        self.assertEqual(code, 0, err)
        record = self._records()[0]
        self.assertIs(record["forced"], True)
        self.assertEqual(record["reason"], "recovering a lost record")

    def test_other_transitions_are_not_checked_and_not_marked_forced(self) -> None:
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", side_effect=AssertionError("no fetch")
        ):
            code, _out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "transition",
                    "--issue",
                    "7",
                    "--pr",
                    "7",
                    "--event",
                    "DRAFT_PR_OPEN",
                    "--force",
                ],
            )
        self.assertEqual(code, 0, err)
        self.assertNotIn("forced", self._records()[0])


class MergeabilityRetryTests(ReadyCheckBase):
    """Unknown mergeability is read again for about ten seconds, in the Ready check only."""

    def setUp(self) -> None:
        super().setUp()
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )
        self.rest_calls: list[str] = []
        self.sleeps: list[float] = []

    def _unknown_node(self) -> dict:
        return self.clean_node(merge_state="DRAFT", extra={"mergeable": "UNKNOWN"})

    def _patches(self, answers: list[Any], head: str | None = None) -> Any:
        import contextlib

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            self.rest_calls.append(endpoint)
            answer = answers.pop(0) if answers else None
            if isinstance(answer, Exception):
                raise answer
            return {"number": 7, "mergeable": answer, "head": {"sha": head or self.head}}

        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest))
        stack.enter_context(
            mock.patch.object(self.cli.time, "sleep", side_effect=self.sleeps.append)
        )
        return stack

    def _ready_check(self, answers: list[Any], head: str | None = None) -> tuple[dict, list[str]]:
        cfg = dict(self.cli.DEFAULT_CONFIG)
        cfg.update({"settle_seconds": 0, "default_reviewers": []})
        with (
            mock.patch.object(
                self.cli,
                "_fetch_open_prs_with_fallback",
                return_value=([self._unknown_node()], None),
            ),
            self._patches(answers, head),
        ):
            row, blockers = self.cli.run_ready_check(
                self.repo, cfg, self.remote, "gh", self.repo, 7
            )
        return row, [b["code"] for b in blockers]

    def test_unknown_mergeability_is_read_again_until_it_is_known(self) -> None:
        row, codes = self._ready_check([None, True])
        self.assertEqual(codes, [])
        self.assertEqual(row["mergeable"], "MERGEABLE")
        self.assertEqual(self.rest_calls, ["repos/acme-org/widget-api/pulls/7"] * 2)

    def test_a_conflict_found_on_a_later_read_blocks(self) -> None:
        _row, codes = self._ready_check([False])
        self.assertEqual(codes, ["MERGE_CONFLICT"])

    def test_a_failed_read_is_tried_again(self) -> None:
        _row, codes = self._ready_check([RuntimeError("timeout"), True])
        self.assertEqual(codes, [])

    def test_reading_stops_after_about_ten_seconds(self) -> None:
        _row, codes = self._ready_check([])
        self.assertEqual(codes, ["MERGEABILITY_UNKNOWN"])
        self.assertGreaterEqual(sum(self.sleeps), 8)
        self.assertLessEqual(sum(self.sleeps), 12)
        self.assertLessEqual(len(self.rest_calls), 6)

    def test_an_answer_for_a_different_head_commit_is_not_used(self) -> None:
        _row, codes = self._ready_check([True], head="f" * 40)
        self.assertEqual(codes, ["MERGEABILITY_UNKNOWN"])

    def test_no_waiting_when_something_else_blocks_anyway(self) -> None:
        cfg = dict(self.cli.DEFAULT_CONFIG)
        cfg.update({"settle_seconds": 0, "default_reviewers": []})
        node = self.clean_node(
            merge_state="DRAFT", base="feat/6-parent", extra={"mergeable": "UNKNOWN"}
        )
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
            ),
            self._patches([True]),
        ):
            _row, blockers = self.cli.run_ready_check(
                self.repo, cfg, self.remote, "gh", self.repo, 7
            )
        self.assertEqual(
            sorted(b["code"] for b in blockers), ["BASE_NOT_MAIN", "MERGEABILITY_UNKNOWN"]
        )
        self.assertEqual(self.rest_calls, [])
        self.assertEqual(self.sleeps, [])

    def test_listing_pull_requests_never_reads_again(self) -> None:
        with self._patches([True]):
            row = enrich_rows(self.cli, self.repo, [self._unknown_node()])[0]
        self.assertEqual(row["mergeable"], "UNKNOWN")
        self.assertEqual(self.rest_calls, [])
        self.assertEqual(self.sleeps, [])

    def test_the_takeover_path_reads_again_too(self) -> None:
        with (
            mock.patch.object(
                self.cli,
                "_fetch_open_prs_with_fallback",
                return_value=([self._unknown_node()], None),
            ),
            self._patches([None, True]),
        ):
            code, _out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "transition",
                    "--issue",
                    "7",
                    "--pr",
                    "7",
                    "--event",
                    "TAKEOVER",
                ],
            )
        self.assertEqual(code, 0, err)
        self.assertEqual(len(self.rest_calls), 2)


class MissingBaseBranchTests(ReadyCheckBase):
    """A pull request with no base branch on record must never pass in silence."""

    def _run_promote(
        self,
        nodes: list[dict],
        *,
        rest_effect: Any = None,
        cfg: dict[str, Any] | None = None,
        repo: Path | None = None,
    ) -> tuple[int, dict[str, Any], list[str]]:
        target_repo = repo or self.repo
        if cfg is not None:
            write_config(target_repo, **cfg)
        else:
            write_config(target_repo, settle_seconds=0, default_reviewers=[])
        rest_calls: list[str] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            rest_calls.append(endpoint)
            if callable(rest_effect):
                return rest_effect(endpoint)
            if isinstance(rest_effect, BaseException):
                raise rest_effect
            return rest_effect

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", return_value=""),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(target_repo),
                    "promote-ready",
                    "--pr",
                    "7",
                    "--issue",
                    "7",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertTrue(out.strip(), err)
        return code, json.loads(out), rest_calls

    def _missing_base_node(self, *, omit_key: bool = False) -> dict:
        node = self.clean_node(base="")
        if omit_key:
            node.pop("baseRefName", None)
        return node

    def _run_prs(
        self,
        nodes: list[dict],
        *,
        rest_effect: Any = None,
        cfg: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        if cfg is not None:
            write_config(self.repo, **cfg)
        else:
            write_config(self.repo, settle_seconds=0, default_reviewers=[])

        def fake_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            if callable(rest_effect):
                return rest_effect(endpoint)
            if isinstance(rest_effect, BaseException):
                raise rest_effect
            return rest_effect

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
        ):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache", "--json"],
            )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_missing_base_reads_from_code_host_and_passes_when_base_matches(self) -> None:
        for omit_key in (False, True):
            with self.subTest(omit_key=omit_key):
                node = self._missing_base_node(omit_key=omit_key)
                code, out, calls = self._run_promote(
                    [node],
                    rest_effect={"number": 7, "base": {"ref": "main"}},
                )
                self.assertEqual(code, 0)
                self.assertTrue(out["promoted"])
                self.assertEqual(out["blockers"], [])
                self.assertIn("repos/acme-org/widget-api/pulls/7", calls)

        custom_node = self._missing_base_node()
        code, out, calls = self._run_promote(
            [custom_node],
            rest_effect={"number": 7, "base": {"ref": "develop"}},
            cfg={"base_branch": "develop", "settle_seconds": 0, "default_reviewers": []},
        )
        self.assertEqual(code, 0)
        self.assertTrue(out["promoted"])
        self.assertEqual(out["blockers"], [])
        self.assertIn("repos/acme-org/widget-api/pulls/7", calls)

    def test_missing_base_reports_base_not_main_when_code_host_returns_other_branch(self) -> None:
        code, out, calls = self._run_promote(
            [self._missing_base_node()],
            rest_effect={"number": 7, "base": {"ref": "feat/6-parent"}},
        )
        self.assertEqual(code, 1)
        self.assertFalse(out["promoted"])
        self.assertEqual([b["code"] for b in out["blockers"]], ["BASE_NOT_MAIN"])
        self.assertIn("repos/acme-org/widget-api/pulls/7", calls)

    def test_unreadable_base_reports_named_blocker_distinct_from_base_not_main(self) -> None:
        for failure in (
            RuntimeError("simulated code-host outage"),
            {"number": 7, "base": {}},
            {"number": 7},
        ):
            with self.subTest(failure=failure):
                code, out, calls = self._run_promote(
                    [self._missing_base_node()],
                    rest_effect=failure,
                )
                self.assertEqual(code, 1)
                self.assertFalse(out["promoted"])
                codes = [b["code"] for b in out["blockers"]]
                self.assertEqual(codes, ["BASE_BRANCH_UNKNOWN"])
                self.assertNotIn("BASE_NOT_MAIN", codes)
                self.assertIn("repos/acme-org/widget-api/pulls/7", calls)

        # Listing pull requests does not invent a base branch when none is on record.
        rows = self._run_prs(
            [self._missing_base_node()],
            rest_effect=RuntimeError("simulated code-host outage"),
        )
        self.assertEqual(len(rows), 1)
        self.assertNotEqual(rows[0]["base_branch"], "main")
        self.assertNotIn(
            rows[0]["next_action"],
            {"READY_TO_MERGE", "STACKED_BASE_WAIT_OR_RETARGET"},
        )

    def test_project_without_configured_main_branch_uses_default_and_docs_state_it(self) -> None:
        # With no base_branch in coordinator.json (or empty/whitespace), "main" is used as today.
        for cfg in (
            {"settle_seconds": 0, "default_reviewers": [], "auto_merge": True},
            {"base_branch": "", "settle_seconds": 0, "default_reviewers": [], "auto_merge": True},
            {
                "base_branch": "   ",
                "settle_seconds": 0,
                "default_reviewers": [],
                "auto_merge": True,
            },
        ):
            with self.subTest(cfg=cfg):
                code, out, _ = self._run_promote([self.clean_node(base="main")], cfg=cfg)
                self.assertEqual(code, 0)
                self.assertEqual(out["blockers"], [])
                code_bad, out_bad, _ = self._run_promote([self.clean_node(base="develop")], cfg=cfg)
                self.assertEqual(code_bad, 1)
                self.assertEqual([b["code"] for b in out_bad["blockers"]], ["BASE_NOT_MAIN"])
                rows = self._run_prs([self.clean_node(base="main", is_draft=False)], cfg=cfg)
                self.assertEqual(rows[0]["configured_base_branch"], "main")
                self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")

        tdd_lines = (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8").splitlines()
        self.assertTrue(
            any(
                "base_branch" in ln.lower()
                and "main" in ln.lower()
                and any(kw in ln.lower() for kw in ("unset", "empty", "not set", "missing"))
                for ln in tdd_lines
            ),
            "docs/TDD.md should state what base_branch defaults to when unset or empty",
        )
        self.assertTrue(
            any(
                ("base branch" in ln.lower() or "base_branch_unknown" in ln.lower())
                and any(
                    kw in ln.lower()
                    for kw in ("could not", "cannot", "can't", "unknown", "base_branch_unknown")
                )
                for ln in tdd_lines
            ),
            "docs/TDD.md should state that promote-ready refuses an unreadable base branch",
        )

    def test_promote_ready_transition_and_board_give_same_answer_on_missing_base(self) -> None:
        scenarios = (
            ("unreadable", RuntimeError("code host down"), False, "BASE_BRANCH_UNKNOWN"),
            ("stacked", {"number": 7, "base": {"ref": "feat/6-parent"}}, False, "BASE_NOT_MAIN"),
            ("main", {"number": 7, "base": {"ref": "main"}}, True, ""),
        )
        for label, rest_effect, should_pass, expected_code in scenarios:
            for cmd in ("promote-ready", "transition", "board"):
                with self.subTest(scenario=label, cmd=cmd):
                    tmp = tempfile.TemporaryDirectory()
                    self.addCleanup(tmp.cleanup)
                    repo = make_repo(Path(tmp.name) / "repo")
                    head = commit_file(repo, "src/app.py", "print('hi')\n", "feat: app")
                    record_gate_pass(repo, head, issue=7)
                    write_config(repo, settle_seconds=0, default_reviewers=[])
                    node = pr_node(
                        7,
                        head,
                        base="",
                        comments=[
                            review_comment(
                                LGTM.format(k=1, sha=head[:7]), at="2026-11-07T12:00:00Z"
                            )
                        ],
                    )
                    argv_by_cmd = {
                        "promote-ready": [
                            "--repo-dir",
                            str(repo),
                            "promote-ready",
                            "--pr",
                            "7",
                            "--issue",
                            "7",
                            "--no-fetch",
                            "--json",
                        ],
                        "transition": [
                            "--repo-dir",
                            str(repo),
                            "transition",
                            "--issue",
                            "7",
                            "--pr",
                            "7",
                            "--event",
                            "TAKEOVER",
                            "--json",
                        ],
                        "board": [
                            "--repo-dir",
                            str(repo),
                            "board",
                            "--post",
                            "--author",
                            "coordinator",
                            "--message",
                            "TAKEOVER PR #7 @pr-mgr",
                            "--issue",
                            "7",
                            "--pr",
                            "7",
                            "--event",
                            "TAKEOVER",
                            "--json",
                        ],
                    }

                    def fake_rest(_gh_cli: str, _ep: str, eff=rest_effect, **_kw: Any) -> Any:
                        if isinstance(eff, BaseException):
                            raise eff
                        return eff

                    with (
                        mock.patch.object(
                            self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
                        ),
                        mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                        mock.patch.object(self.cli, "run_gh_cli", return_value=""),
                    ):
                        code, out, err = run_cli(self.cli, argv_by_cmd[cmd])

                    tx_file = repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
                    if should_pass:
                        self.assertEqual(code, 0, err)
                        self.assertTrue(tx_file.is_file())
                    else:
                        self.assertNotEqual(code, 0)
                        combined = out + "\n" + err
                        self.assertIn(expected_code, combined)
                        if expected_code != "BASE_NOT_MAIN":
                            self.assertNotIn("BASE_NOT_MAIN", combined)
                        self.assertFalse(tx_file.exists())


if __name__ == "__main__":
    unittest.main()
