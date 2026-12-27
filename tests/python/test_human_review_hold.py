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

"""Behavioral tests for Issue #290: hold labeled PRs and waves for human review.

Covers AC1..AC7 through public CLI entrypoints (`info`, `prs`, `promote-ready`,
`wave-review`, `watch`, `assess-bot-pr`) and documentation contracts.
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
    commit_file,
    git,
    load_cli,
    make_repo,
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    write_config,
)

LGTM = "### Adversarial Review — Round 1 (`{sha}`) — LGTM\n\nAll checks verified."


def _labels_conn(names: list[str], *, has_next_page: bool = False) -> dict[str, Any]:
    return {
        "pageInfo": {"hasNextPage": has_next_page},
        "nodes": [{"name": n} for n in names],
    }


def _closing_issues_conn(
    issues: list[tuple[int, list[str] | None]],
    *,
    has_next_page: bool = False,
    issue_has_next_page: bool = False,
) -> dict[str, Any]:
    nodes: list[dict[str, Any]] = []
    for num, lbls in issues:
        if lbls is None:
            nodes.append({"number": num, "labels": None})
        else:
            nodes.append(
                {
                    "number": num,
                    "labels": _labels_conn(lbls, has_next_page=issue_has_next_page),
                }
            )
    return {"pageInfo": {"hasNextPage": has_next_page}, "nodes": nodes}


def _review_node(
    login: str,
    state: str,
    commit_oid: str,
    *,
    submitted_at: str = "2026-11-07T11:30:00Z",
    author_association: str = "COLLABORATOR",
    author_type: str = "User",
    body: str = "",
) -> dict[str, Any]:
    return {
        "id": f"PRR_{login}_{state}_{commit_oid[:7]}",
        "databaseId": 100,
        "state": state,
        "submittedAt": submitted_at,
        "authorAssociation": author_association,
        "author": {"__typename": author_type, "login": login},
        "commit": {"oid": commit_oid},
        "body": body,
    }


def _gql_open_prs(nodes: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "data": {
            "rateLimit": {"limit": 5000, "remaining": 4990, "resetAt": "2099-01-01T00:00:00Z"},
            "repository": {
                "pullRequests": {
                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                    "nodes": nodes,
                }
            },
        }
    }


class HumanReviewHoldBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('v1')\n", "feat: v1")
        self.short = self.head[:7]
        record_gate_pass(self.repo, self.head, issue=42)

    def _ready_pr(
        self,
        number: int = 10,
        *,
        head_oid: str | None = None,
        is_draft: bool = False,
        branch: str = "feat/42-change",
        body: str = "Closes #42",
        author: str = "leaddev",
        author_type: str = "User",
        labels: Any = None,
        closing_issues: Any = None,
        reviews: list[dict[str, Any]] | None = None,
        review_decision: str | None = None,
        requested_reviewers: list[str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        oid = head_oid or self.head
        node = pr_node(
            number,
            oid,
            is_draft=is_draft,
            branch=branch,
            author=author,
            comments=[review_comment(LGTM.format(sha=oid[:7]), at="2026-11-07T11:06:00Z", db_id=1)],
            reviews=reviews or [],
        )
        node["body"] = body
        node["author"] = {"__typename": author_type, "login": author}
        node["reviewDecision"] = review_decision
        node["reviewRequests"] = {
            "nodes": [{"requestedReviewer": {"login": u}} for u in (requested_reviewers or [])]
        }
        node["labels"] = _labels_conn([]) if labels is None else labels
        node["closingIssuesReferences"] = (
            _closing_issues_conn([(42, [])]) if closing_issues is None else closing_issues
        )
        if extra:
            node.update(extra)
        return node

    def _run_prs_gql(
        self,
        nodes: list[dict[str, Any]],
        *,
        cfg: dict[str, Any] | None = None,
        rest_side_effect: Any = None,
        as_json: bool = True,
    ) -> tuple[int, Any, str]:
        settings: dict[str, Any] = {
            "owner_login": "leaddev",
            "default_reviewers": [],
            "settle_seconds": 0,
            "dry_run": False,
            "auto_merge": True,
        }
        if cfg:
            settings.update(cfg)
        write_config(self.repo, **settings)

        def default_rest(_gh_cli: str, endpoint: str, **_kwargs: Any) -> Any:
            if "/pulls?state=open" in endpoint:
                return [
                    {
                        "number": n["number"],
                        "head": {"sha": n.get("headRefOid", "")},
                        "base": {"ref": n.get("baseRefName", "main")},
                    }
                    for n in nodes
                ]
            if "/events" in endpoint:
                return []
            if rest_side_effect is not None:
                return rest_side_effect(_gh_cli, endpoint, **_kwargs)
            return []

        argv = ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache"]
        if as_json:
            argv.append("--json")
        with (
            mock.patch.object(self.cli, "gql", return_value=_gql_open_prs(nodes)),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=default_rest),
        ):
            code, out, err = run_cli(self.cli, argv)
        return code, (json.loads(out) if as_json and out.strip() else out), err


class TestAC1HumanReviewLabelsConfigAndHold(HumanReviewHoldBase):
    """AC1: human_review_labels default and case-insensitive PR/issue hold under auto_merge."""

    def test_default_human_review_labels_in_info_and_template(self) -> None:
        write_config(self.repo)
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        info = json.loads(out)
        self.assertEqual(info.get("human_review_labels"), ["needs-human-review"])
        self.assertIs(info.get("auto_merge"), False)

        tpl = json.loads(
            (
                REPO_ROOT / "skills" / "coordinator" / "templates" / "coordinator.example.json"
            ).read_text(encoding="utf-8")
        )
        self.assertEqual(tpl.get("human_review_labels"), ["needs-human-review"])

    def test_open_pr_graphql_query_selects_pr_and_closing_issue_labels(self) -> None:
        query = " ".join(self.cli._OPEN_PRS_GQL_QUERY.split())
        self.assertRegex(
            query,
            r"labels\(first:\s*\d+\)\s*\{\s*pageInfo\s*\{\s*hasNextPage\s*\}\s*nodes\s*\{\s*name\s*\}\s*\}",
        )
        self.assertRegex(
            query,
            r"closingIssuesReferences\(first:\s*\d+\)\s*\{\s*pageInfo\s*\{\s*hasNextPage\s*\}\s*nodes\s*\{\s*number\s+labels\(first:\s*\d+\)\s*\{\s*pageInfo\s*\{\s*hasNextPage\s*\}\s*nodes\s*\{\s*name\s*\}\s*\}\s*\}\s*\}",
        )

    def test_pr_label_holds_under_auto_merge_case_insensitively(self) -> None:
        node = self._ready_pr(
            10,
            labels=_labels_conn(["area:cli", "NEEDS-HUMAN-REVIEW"]),
            closing_issues=_closing_issues_conn([(42, [])]),
        )
        code, rows, err = self._run_prs_gql([node])
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(row.get("human_review_hold"), True)

    def test_closing_issue_label_holds_under_auto_merge(self) -> None:
        node = self._ready_pr(
            11,
            labels=_labels_conn(["area:cli"]),
            closing_issues=_closing_issues_conn([(42, ["Needs-Human-Review"])]),
        )
        code, rows, err = self._run_prs_gql([node])
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(row.get("human_review_hold"), True)

    def test_custom_human_review_labels_and_bot_pr_hold(self) -> None:
        bot_node = self._ready_pr(
            12,
            author="dependabot[bot]",
            author_type="Bot",
            labels=_labels_conn(["Security-Signoff"]),
            closing_issues=_closing_issues_conn([]),
            body="Bump deps",
        )
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {
                    "seq": 1,
                    "ts": "2026-11-07T11:10:00Z",
                    "issue": 12,
                    "pr": 12,
                    "event": "BOT_PR_APPROVED",
                    "head_oid": self.head,
                    "agent": "coordinator",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        code, rows, err = self._run_prs_gql(
            [bot_node],
            cfg={"human_review_labels": ["security-signoff"]},
        )
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(row.get("human_review_hold"), True)

    def test_local_ticket_label_holds_pr_under_auto_merge(self) -> None:
        tdir = self.repo / ".agents" / "coordinator" / "tickets"
        tdir.mkdir(parents=True, exist_ok=True)
        (tdir / "42-feature.md").write_text(
            "---\nnumber: 42\ntitle: Feature 42\nstate: open\n"
            "labels: [Needs-Human-Review]\n---\n\nDetails.\n",
            encoding="utf-8",
        )
        node = self._ready_pr(
            13,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([]),
            body="Closes #42",
        )
        code, rows, err = self._run_prs_gql(
            [node],
            cfg={"backlog_source": "local"},
        )
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(row.get("human_review_hold"), True)
        self.assertIn("42", str(row.get("human_review_hold_reason") or ""))

    def test_b2_local_ticket_checked_even_when_pr_num_equals_ticket_num_or_github_cir_present(
        self,
    ) -> None:
        tdir = self.repo / ".agents" / "coordinator" / "tickets"
        tdir.mkdir(parents=True, exist_ok=True)
        # Local ticket #13 shares the same number as PR #13 and has the hold label even though
        # GitHub closingIssuesReferences listed #13 with empty labels.
        (tdir / "13-same-num.md").write_text(
            "---\nnumber: 13\ntitle: Ticket 13\nstate: open\n"
            "labels: [needs-human-review]\n---\n\nDetails.\n",
            encoding="utf-8",
        )
        node = self._ready_pr(
            13,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(13, [])]),
            body="Closes #13",
        )
        code, rows, err = self._run_prs_gql([node], cfg={"backlog_source": "local"})
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)
        self.assertIn("#13", str(rows[0].get("human_review_hold_reason") or ""))

        # Missing/unreadable local ticket (#999 not on disk) fails closed with labels gap.
        missing_node = self._ready_pr(
            14,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([]),
            body="Closes #999",
        )
        code_m, rows_m, err_m = self._run_prs_gql([missing_node], cfg={"backlog_source": "local"})
        self.assertEqual(code_m, 0, err_m)
        self.assertIn("labels", rows_m[0]["data_gaps"])
        self.assertTrue(rows_m[0]["next_action"].startswith("WAITING_COMPLETE_DATA"))

    def test_rest_fallback_positive_hold_and_release_parity(self) -> None:
        write_config(
            self.repo,
            owner_login="leaddev",
            teammate_logins=["teammate"],
            default_reviewers=[],
            settle_seconds=0,
            dry_run=False,
            auto_merge=True,
        )

        def run_rest_prs(
            *,
            pr_labels: list[dict[str, str]],
            issue_labels: list[dict[str, str]],
            reviews: list[dict[str, Any]] | None = None,
        ) -> dict[str, Any]:
            def fake_rest(_gh: str, endpoint: str, **_kwargs: Any) -> Any:
                if "/pulls?state=open" in endpoint:
                    return [{"number": 14, "head": {"sha": self.head}, "base": {"ref": "main"}}]
                if endpoint.endswith("/pulls/14"):
                    return {
                        "number": 14,
                        "title": "feat: change (#42)",
                        "body": "Closes #42",
                        "draft": False,
                        "mergeable": True,
                        "mergeable_state": "clean",
                        "labels": pr_labels,
                        "head": {"sha": self.head, "ref": "feat/42-change"},
                        "base": {"ref": "main"},
                        "user": {"login": "leaddev", "type": "User"},
                    }
                if "/issues/42/labels" in endpoint:
                    return issue_labels if "page=1" in endpoint else []
                if "/pulls/14/reviews" in endpoint:
                    return (reviews or []) if "page=1" in endpoint else []
                if "/issues/14/comments" in endpoint:
                    return (
                        [
                            {
                                "id": 1,
                                "user": {"login": "leaddev"},
                                "author_association": "OWNER",
                                "created_at": "2026-11-07T11:06:00Z",
                                "body": LGTM.format(sha=self.short),
                            }
                        ]
                        if "page=1" in endpoint
                        else []
                    )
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
                    return {"commit": {"committer": {"date": "2026-11-07T11:00:00Z"}}}
                return []

            with (
                mock.patch.object(
                    self.cli,
                    "gql",
                    side_effect=self.cli.GraphQLRateLimitError("rate limited"),
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            ):
                code, out, err = run_cli(
                    self.cli,
                    ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache", "--json"],
                )
            self.assertEqual(code, 0, err)
            return json.loads(out)[0]

        # (a1) PR label in /pulls/14 holds at WAITING_HUMAN_REVIEW with reason naming PR #14.
        held_pr = run_rest_prs(pr_labels=[{"name": "Needs-Human-Review"}], issue_labels=[])
        self.assertEqual(held_pr["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(held_pr.get("human_review_hold"), True)
        self.assertIn("#14", str(held_pr.get("human_review_hold_reason") or ""))
        self.assertIn(
            "needs-human-review", str(held_pr.get("human_review_hold_reason") or "").lower()
        )

        # (a2) Closing-issue label in /issues/42/labels holds at WAITING_HUMAN_REVIEW naming #42.
        held_issue = run_rest_prs(pr_labels=[], issue_labels=[{"name": "needs-human-review"}])
        self.assertEqual(held_issue["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(held_issue.get("human_review_hold"), True)
        self.assertIn("#42", str(held_issue.get("human_review_hold_reason") or ""))

        # (b1) No matching label clears the hold.
        clear_unlabeled = run_rest_prs(pr_labels=[], issue_labels=[])
        self.assertEqual(clear_unlabeled["next_action"], "READY_TO_MERGE")
        self.assertIs(clear_unlabeled.get("human_review_hold"), False)

        # (b2) Trusted non-author human approving head_oid via REST /reviews clears the hold.
        clear_approved = run_rest_prs(
            pr_labels=[{"name": "needs-human-review"}],
            issue_labels=[],
            reviews=[
                {
                    "id": 99,
                    "node_id": "PRR_rest_approved",
                    "state": "APPROVED",
                    "submitted_at": "2026-11-07T11:20:00Z",
                    "author_association": "NONE",
                    "user": {"login": "teammate", "type": "User"},
                    "commit_id": self.head,
                    "body": "LGTM",
                }
            ],
        )
        self.assertEqual(clear_approved["next_action"], "READY_TO_MERGE")
        self.assertIs(clear_approved.get("human_review_hold"), False)


class TestAC2WaitingHumanReviewReasonReporting(HumanReviewHoldBase):
    """AC2: WAITING_HUMAN_REVIEW reports matched label & PR/issue in JSON, text, and watch."""

    def test_held_pr_reports_matched_label_and_source_in_json_text_and_watch(self) -> None:
        node = self._ready_pr(
            15,
            labels=_labels_conn(["needs-human-review"]),
            closing_issues=_closing_issues_conn([(42, ["Needs-Human-Review"])]),
        )
        code, rows, err = self._run_prs_gql([node])
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(row.get("human_review_hold"), True)
        matches = row.get("human_review_hold_matches") or []
        self.assertEqual(
            {(m["source"], m["number"], m["label"].lower()) for m in matches},
            {("pr", 15, "needs-human-review"), ("issue", 42, "needs-human-review")},
        )
        reason = str(row.get("human_review_hold_reason") or "")
        self.assertIn("needs-human-review", reason.lower())
        self.assertIn("#15", reason)
        self.assertIn("#42", reason)

        code_txt, text_out, err_txt = self._run_prs_gql([node], as_json=False)
        self.assertEqual(code_txt, 0, err_txt)
        self.assertIn("WAITING_HUMAN_REVIEW", text_out)
        self.assertIn("needs-human-review", text_out.lower())
        self.assertIn("#42", text_out)

        # watch wakes when PR labels change and surfaces hold reason in compact rows.
        state_file = self.repo / ".agents" / "coordinator" / "runtime" / "watch_state.json"
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "initialized": True,
                    "http": {},
                    "prs": {
                        "15": {
                            "head_oid": self.head,
                            "is_draft": False,
                            "title": "feat: change (#15)",
                            "labels": [],
                            "checks": {
                                "total": 1,
                                "pending": 0,
                                "failed": 0,
                                "passed": 1,
                                "latest_completed_at": "2026-11-07T11:05:00Z",
                            },
                            "status": {"state": "", "count": 0},
                            "reviews": {"count": 0, "latest_id": 0, "latest_state": ""},
                            "inline_comments": {"count": 0, "latest_id": 0},
                            "issue_comments": {"count": 0, "latest_id": 0},
                            "settle_expires_at": "",
                            "settle_fired": "",
                            "next_action": "READY_TO_MERGE",
                        }
                    },
                }
            ),
            encoding="utf-8",
        )

        def fake_watch_get(_gh: str, endpoint: str, **_kwargs: Any) -> tuple[int, str, Any]:
            if "/pulls?state=open" in endpoint:
                return (
                    200,
                    "etag-1",
                    [
                        {
                            "number": 15,
                            "draft": False,
                            "title": "feat: change (#15)",
                            "head": {"sha": self.head},
                            "labels": [{"name": "needs-human-review"}],
                        }
                    ],
                )
            if "/check-runs" in endpoint:
                return (
                    200,
                    "etag-2",
                    {
                        "check_runs": [
                            {
                                "name": "ci",
                                "status": "completed",
                                "conclusion": "success",
                                "completed_at": "2026-11-07T11:05:00Z",
                            }
                        ]
                    },
                )
            if "/status" in endpoint:
                return 200, "etag-3", {"state": "", "statuses": []}
            return 200, "etag-x", []

        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=fake_watch_get),
            mock.patch.object(self.cli, "_git_fetch_origin"),
            mock.patch.object(self.cli, "gql", return_value=_gql_open_prs([node])),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=lambda _gh, ep, **_kw: (
                    [{"number": 15, "head": {"sha": self.head}, "base": {"ref": "main"}}]
                    if "/pulls?state=open" in ep
                    else []
                ),
            ),
        ):
            w_code, w_out, w_err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "watch", "--once", "--json"],
            )
        self.assertEqual(w_code, 0, w_err)
        w_payload = json.loads(w_out)
        self.assertEqual(w_payload["reason"], "changed")
        self.assertTrue(
            any(ch["kind"] == "labels_changed" for ch in w_payload["changes"]),
            w_payload["changes"],
        )
        self.assertEqual(w_payload["prs"][0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(w_payload["prs"][0].get("human_review_hold"), True)
        self.assertIn(
            "needs-human-review", str(w_payload["prs"][0].get("human_review_hold_reason"))
        )


class TestAC3HoldReleaseConditions(HumanReviewHoldBase):
    """AC3: Hold clears on label removal, trusted head approval, or Wave Review APPROVED at head."""

    def test_removing_label_from_pr_and_closing_issues_releases_hold(self) -> None:
        node = self._ready_pr(
            20,
            labels=_labels_conn(["area:cli"]),
            closing_issues=_closing_issues_conn([(42, ["area:cli"])]),
        )
        code, rows, err = self._run_prs_gql([node])
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertEqual(row["next_action"], "READY_TO_MERGE")
        self.assertIs(row.get("human_review_hold"), False)
        self.assertEqual(row.get("human_review_hold_matches"), [])
        self.assertIsNone(row.get("human_review_hold_reason"))

    def test_trusted_head_approval_clears_hold_but_stale_author_bot_untrusted_do_not(self) -> None:
        old_sha = git(self.repo, "rev-parse", "HEAD~1")

        # 1. Trusted human reviewer approves head commit -> hold ends -> READY_TO_MERGE.
        approved_node = self._ready_pr(
            21,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[_review_node("teammate", "APPROVED", self.head)],
            review_decision=None,
        )
        code, rows, err = self._run_prs_gql([approved_node], cfg={"teammate_logins": ["teammate"]})
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")
        self.assertIs(rows[0].get("human_review_hold"), False)

        # 2. Stale approval on an older commit (even if GitHub reviewDecision == APPROVED) -> holds.
        stale_node = self._ready_pr(
            22,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[_review_node("teammate", "APPROVED", old_sha)],
            review_decision="APPROVED",
        )
        code, rows, err = self._run_prs_gql([stale_node], cfg={"teammate_logins": ["teammate"]})
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # 3. Author self-approval on head commit -> still held.
        author_node = self._ready_pr(
            23,
            author="leaddev",
            labels=_labels_conn(["needs-human-review"]),
            reviews=[_review_node("leaddev", "APPROVED", self.head, author_association="OWNER")],
            review_decision="APPROVED",
        )
        code, rows, err = self._run_prs_gql([author_node])
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # 4. Bot approval on head commit -> still held.
        bot_rev_node = self._ready_pr(
            24,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[
                _review_node(
                    "code-review[bot]",
                    "APPROVED",
                    self.head,
                    author_type="Bot",
                    author_association="MEMBER",
                )
            ],
            review_decision="APPROVED",
        )
        code, rows, err = self._run_prs_gql([bot_rev_node])
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # 5. Untrusted reviewer approval on head commit -> still held.
        untrusted_node = self._ready_pr(
            25,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[_review_node("stranger", "APPROVED", self.head, author_association="NONE")],
            review_decision=None,
        )
        code, rows, err = self._run_prs_gql([untrusted_node])
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # 6. Trusted teammate_logins approves with author_association="NONE" -> clears hold.
        teammate_none_assoc = self._ready_pr(
            27,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[_review_node("teammate", "APPROVED", self.head, author_association="NONE")],
            review_decision=None,
        )
        code, rows, err = self._run_prs_gql(
            [teammate_none_assoc], cfg={"teammate_logins": ["teammate"]}
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")
        self.assertIs(rows[0].get("human_review_hold"), False)

        # 7. Withdrawn head approval (APPROVED then DISMISSED on head_oid) -> remains held.
        dismissed_node = self._ready_pr(
            28,
            labels=_labels_conn(["needs-human-review"]),
            reviews=[
                _review_node(
                    "teammate",
                    "APPROVED",
                    self.head,
                    submitted_at="2026-11-07T11:20:00Z",
                ),
                _review_node(
                    "teammate",
                    "DISMISSED",
                    self.head,
                    submitted_at="2026-11-07T11:25:00Z",
                ),
            ],
            review_decision=None,
        )
        code, rows, err = self._run_prs_gql([dismissed_node], cfg={"teammate_logins": ["teammate"]})
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # 8. Multiple closing issues in github_pr mode: one clean, one still labeled -> stays held.
        multi_issue_node = self._ready_pr(
            29,
            body="Closes #42\nCloses #43",
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, []), (43, ["needs-human-review"])]),
        )
        code, rows, err = self._run_prs_gql([multi_issue_node])
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)
        self.assertIn("#43", str(rows[0].get("human_review_hold_reason") or ""))

    def test_wave_review_approved_at_head_releases_hold_but_stale_or_fixes_do_not(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "preview/wave-1")
        wave_head = commit_file(self.repo, "src/wave.py", "x = 1\n", "feat: wave 1")
        record_gate_pass(self.repo, wave_head, issue=42)
        wave_cfg = {
            "delivery_mode": "wave_preview",
            "review_surface": "coordinator_ui",
            "auto_merge": True,
        }
        node = self._ready_pr(
            26,
            head_oid=wave_head,
            branch="preview/wave-1",
            labels=_labels_conn(["needs-human-review"]),
            closing_issues=_closing_issues_conn([(42, [])]),
        )

        # Before Wave Review approval -> held at AWAITING_WAVE_REVIEW.
        code, rows, err = self._run_prs_gql([node], cfg=wave_cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "AWAITING_WAVE_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

        # Request fixes in Wave Review -> still held at AWAITING_WAVE_REVIEW.
        rc, _, rerr = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "wave-review",
                "--request-fixes",
                "--wave",
                "1",
                "--summary",
                "Tighten edge case",
                "--json",
            ],
        )
        self.assertEqual(rc, 0, rerr)
        code, rows, err = self._run_prs_gql([node], cfg=wave_cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "AWAITING_WAVE_REVIEW")

        # Approve at head_oid -> hold ends -> READY_TO_MERGE.
        rc, _, rerr = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "wave-review",
                "--approve",
                "--wave",
                "1",
                "--reviewer",
                "alice",
                "--json",
            ],
        )
        self.assertEqual(rc, 0, rerr)
        code, rows, err = self._run_prs_gql([node], cfg=wave_cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")
        self.assertIs(rows[0].get("human_review_hold"), False)

        # Move preview/wave-1 to a newer commit -> approval is STALE_HEAD -> held again.
        new_wave_head = commit_file(self.repo, "src/wave.py", "x = 2\n", "fix: follow up")
        record_gate_pass(self.repo, new_wave_head, issue=42)
        stale_wave_node = self._ready_pr(
            26,
            head_oid=new_wave_head,
            branch="preview/wave-1",
            labels=_labels_conn(["needs-human-review"]),
            closing_issues=_closing_issues_conn([(42, [])]),
            reviews=[_review_node("teammate", "APPROVED", new_wave_head)],
        )
        code, rows, err = self._run_prs_gql(
            [stale_wave_node],
            cfg={**wave_cfg, "teammate_logins": ["teammate"]},
        )
        self.assertEqual(code, 0, err)
        # B4: GitHub head approval must NOT clear a wave_preview + coordinator_ui wave hold.
        self.assertEqual(rows[0]["next_action"], "AWAITING_WAVE_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)

    def test_b3_head_approval_does_not_bypass_requested_or_configured_reviewers(self) -> None:
        # Unlabeled PR with reviewDecision=None, reviewer-a still requested, reviewer-b approved:
        # must stay WAITING_HUMAN_REVIEW (never bypass requested_reviewers to READY_TO_MERGE).
        node = self._ready_pr(
            2901,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, [])]),
            requested_reviewers=["reviewer-a"],
            review_decision=None,
            reviews=[_review_node("reviewer-b", "APPROVED", self.head)],
        )
        code, rows, err = self._run_prs_gql(
            [node],
            cfg={"teammate_logins": ["reviewer-a", "reviewer-b"], "auto_merge": True},
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "WAITING_HUMAN_REVIEW")

        # Also when default_reviewers is configured and review_decision is empty.
        node2 = self._ready_pr(
            2902,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, [])]),
            requested_reviewers=[],
            review_decision=None,
            reviews=[_review_node("reviewer-b", "APPROVED", self.head)],
        )
        code2, rows2, err2 = self._run_prs_gql(
            [node2],
            cfg={
                "default_reviewers": ["reviewer-a"],
                "teammate_logins": ["reviewer-a", "reviewer-b"],
                "auto_merge": True,
            },
        )
        self.assertEqual(code2, 0, err2)
        self.assertNotEqual(rows2[0]["next_action"], "READY_TO_MERGE")


class TestAC4ChangesRequestedAlwaysHolds(HumanReviewHoldBase):
    """AC4: Trusted reviewer CHANGES_REQUESTED always blocks READY_TO_MERGE."""

    def test_changes_requested_blocks_ready_to_merge_even_with_approval_and_rerequest(self) -> None:
        old_sha = git(self.repo, "rev-parse", "HEAD~1")
        # Reviewer A requested changes on old_sha, fix was pushed (self.head), Reviewer A was
        # re-requested, AND Reviewer B approved self.head with GitHub reviewDecision == APPROVED.
        node = self._ready_pr(
            30,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, [])]),
            requested_reviewers=["reviewer-a"],
            review_decision="APPROVED",
            reviews=[
                _review_node(
                    "reviewer-a",
                    "CHANGES_REQUESTED",
                    old_sha,
                    submitted_at="2026-11-07T10:30:00Z",
                ),
                _review_node(
                    "reviewer-b",
                    "APPROVED",
                    self.head,
                    submitted_at="2026-11-07T11:20:00Z",
                ),
            ],
        )
        code, rows, err = self._run_prs_gql(
            [node],
            cfg={"teammate_logins": ["reviewer-a", "reviewer-b"], "auto_merge": True},
        )
        self.assertEqual(code, 0, err)
        self.assertNotEqual(rows[0]["next_action"], "READY_TO_MERGE")
        self.assertEqual(rows[0]["next_action"], "WAITING_REREVIEW (reviewer-a)")

        # Once reviewer-a approves self.head, READY_TO_MERGE is allowed.
        node["reviews"]["nodes"].append(
            _review_node(
                "reviewer-a",
                "APPROVED",
                self.head,
                submitted_at="2026-11-07T11:40:00Z",
            )
        )
        node["reviewRequests"] = {"nodes": []}
        code, rows, err = self._run_prs_gql(
            [node],
            cfg={"teammate_logins": ["reviewer-a", "reviewer-b"], "auto_merge": True},
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")

    def test_changes_requested_blocks_bot_pr_auto_merge(self) -> None:
        old_sha = git(self.repo, "rev-parse", "HEAD~1")
        bot_node = self._ready_pr(
            31,
            author="dependabot[bot]",
            author_type="Bot",
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([]),
            body="Bump deps",
            requested_reviewers=["reviewer-a"],
            reviews=[
                _review_node(
                    "reviewer-a",
                    "CHANGES_REQUESTED",
                    old_sha,
                    submitted_at="2026-11-07T10:30:00Z",
                )
            ],
        )
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {
                    "seq": 1,
                    "ts": "2026-11-07T11:10:00Z",
                    "issue": 31,
                    "pr": 31,
                    "event": "BOT_PR_APPROVED",
                    "head_oid": self.head,
                    "agent": "coordinator",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        code, rows, err = self._run_prs_gql(
            [bot_node],
            cfg={"teammate_logins": ["reviewer-a"], "auto_merge": True},
        )
        self.assertEqual(code, 0, err)
        self.assertNotIn(
            rows[0]["next_action"],
            {"READY_TO_MERGE", "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"},
        )

    def test_changes_requested_holds_even_with_label_and_multiple_head_approvals(self) -> None:
        old_sha = git(self.repo, "rev-parse", "HEAD~1")
        # Both on-head CHANGES_REQUESTED and re-requested prior-commit CHANGES_REQUESTED hold even
        # when needs-human-review is present and two other trusted reviewers approve self.head.
        for name, cr_sha, reqs in (
            ("on_head_cr", self.head, []),
            ("rerequested_old_sha_cr", old_sha, ["reviewer-a"]),
        ):
            with self.subTest(case=name):
                node = self._ready_pr(
                    32,
                    labels=_labels_conn(["needs-human-review"]),
                    closing_issues=_closing_issues_conn([(42, [])]),
                    requested_reviewers=reqs,
                    review_decision="APPROVED",
                    reviews=[
                        _review_node(
                            "reviewer-a",
                            "CHANGES_REQUESTED",
                            cr_sha,
                            submitted_at="2026-11-07T10:30:00Z",
                        ),
                        _review_node(
                            "reviewer-b",
                            "APPROVED",
                            self.head,
                            submitted_at="2026-11-07T11:20:00Z",
                        ),
                        _review_node(
                            "reviewer-c",
                            "APPROVED",
                            self.head,
                            submitted_at="2026-11-07T11:25:00Z",
                        ),
                    ],
                )
                code, rows, err = self._run_prs_gql(
                    [node],
                    cfg={
                        "teammate_logins": ["reviewer-a", "reviewer-b", "reviewer-c"],
                        "auto_merge": True,
                    },
                )
                self.assertEqual(code, 0, err)
                self.assertNotEqual(rows[0]["next_action"], "READY_TO_MERGE")


class TestAC5WavePreviewCoordinatorUiHold(HumanReviewHoldBase):
    """AC5: wave_preview + coordinator_ui holds labeled batch PR/ticket at AWAITING_WAVE_REVIEW."""

    def test_wave_preview_coordinator_ui_holds_labeled_batch_pr_or_ticket_and_passes_unlabeled(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "-b", "preview/wave-2")
        wave_head = commit_file(self.repo, "src/wave2.py", "y = 1\n", "feat: wave 2")
        record_gate_pass(self.repo, wave_head, issue=42)
        wave_cfg = {
            "delivery_mode": "wave_preview",
            "review_surface": "coordinator_ui",
            "auto_merge": True,
        }

        # 1. Label on one closing wave ticket -> holds at AWAITING_WAVE_REVIEW.
        ticket_labeled = self._ready_pr(
            40,
            head_oid=wave_head,
            branch="preview/wave-2",
            body="Closes #42\nCloses #43",
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, []), (43, ["needs-human-review"])]),
        )
        code, rows, err = self._run_prs_gql([ticket_labeled], cfg=wave_cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "AWAITING_WAVE_REVIEW")
        self.assertIs(rows[0].get("human_review_hold"), True)
        self.assertIn("#43", str(rows[0].get("human_review_hold_reason") or ""))

        # promote-ready also refuses a Draft batch PR held at AWAITING_WAVE_REVIEW.
        draft_wave = self._ready_pr(
            40,
            head_oid=wave_head,
            is_draft=True,
            branch="preview/wave-2",
            body="Closes #42\nCloses #43",
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, []), (43, ["needs-human-review"])]),
        )
        write_config(
            self.repo,
            owner_login="leaddev",
            default_reviewers=[],
            settle_seconds=0,
            dry_run=False,
            **wave_cfg,
        )
        with (
            mock.patch.object(self.cli, "gql", return_value=_gql_open_prs([draft_wave])),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=lambda _gh, ep, **_kw: (
                    [{"number": 40, "head": {"sha": wave_head}, "base": {"ref": "main"}}]
                    if "/pulls?state=open" in ep
                    else []
                ),
            ),
        ):
            p_code, p_out, _ = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "40",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(p_code, 1)
        p_payload = json.loads(p_out)
        self.assertIn("AWAITING_WAVE_REVIEW", [b["code"] for b in p_payload["blockers"]])

        # 2. Without any matching label -> automatic merging stays READY_TO_MERGE.
        unlabeled_wave = self._ready_pr(
            41,
            head_oid=wave_head,
            branch="preview/wave-2",
            body="Closes #42\nCloses #43",
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, []), (43, [])]),
        )
        code, rows, err = self._run_prs_gql([unlabeled_wave], cfg=wave_cfg)
        self.assertEqual(code, 0, err)
        self.assertEqual(rows[0]["next_action"], "READY_TO_MERGE")
        self.assertIs(rows[0].get("human_review_hold"), False)


class TestAC6UnreadableLabelsFailClosed(HumanReviewHoldBase):
    """AC6: Unreadable or incomplete labels always fail closed and never merge."""

    def test_graphql_null_or_truncated_labels_fail_closed(self) -> None:
        cases = [
            ("null_pr_labels", self._ready_pr(50, labels=None, extra={"labels": None})),
            (
                "truncated_pr_labels",
                self._ready_pr(51, labels=_labels_conn([], has_next_page=True)),
            ),
            (
                "null_issue_labels",
                self._ready_pr(52, closing_issues=_closing_issues_conn([(42, None)])),
            ),
            (
                "truncated_closing_issues",
                self._ready_pr(
                    53,
                    closing_issues=_closing_issues_conn([(42, [])], has_next_page=True),
                ),
            ),
            (
                "truncated_issue_labels",
                self._ready_pr(
                    56,
                    closing_issues=_closing_issues_conn([(42, [])], issue_has_next_page=True),
                ),
            ),
            (
                "null_closing_issues_references",
                self._ready_pr(57, extra={"closingIssuesReferences": None}),
            ),
            (
                "unlinked_body_closing_issue_rest_labels_fail",
                self._ready_pr(
                    58,
                    body="Closes #42\nCloses #43",
                    closing_issues=_closing_issues_conn([(42, [])]),
                ),
            ),
            (
                "malformed_empty_dict_label_node",
                self._ready_pr(
                    581,
                    labels={"pageInfo": {"hasNextPage": False}, "nodes": [{}]},
                ),
            ),
            (
                "malformed_null_name_label_node",
                self._ready_pr(
                    582,
                    labels={"pageInfo": {"hasNextPage": False}, "nodes": [{"name": None}]},
                ),
            ),
            (
                "missing_pr_labels_key_and_rest_fail",
                {k: v for k, v in self._ready_pr(583).items() if k != "labels"},
            ),
            (
                "missing_closing_issues_key",
                {k: v for k, v in self._ready_pr(584).items() if k != "closingIssuesReferences"},
            ),
            (
                "missing_pr_labels_page_info",
                self._ready_pr(585, labels={"nodes": []}),
            ),
            (
                "missing_closing_issues_page_info",
                self._ready_pr(
                    586,
                    closing_issues={
                        "nodes": [
                            {
                                "number": 42,
                                "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                            }
                        ]
                    },
                ),
            ),
            (
                "non_bool_has_next_page",
                self._ready_pr(587, labels={"pageInfo": {"hasNextPage": None}, "nodes": []}),
            ),
        ]

        def fail_labels(_gh: str, endpoint: str, **_kwargs: Any) -> Any:
            if "/labels" in endpoint:
                raise RuntimeError("simulated label fetch failure")
            return []

        for name, node in cases:
            with self.subTest(case=name):
                code, rows, err = self._run_prs_gql([node], rest_side_effect=fail_labels)
                self.assertEqual(code, 0, err)
                row = rows[0]
                self.assertIn("labels", row["data_gaps"])
                self.assertTrue(row["next_action"].startswith("WAITING_COMPLETE_DATA"))
                self.assertNotEqual(row["next_action"], "READY_TO_MERGE")
                blocker_codes = [b["code"] for b in self.cli.promote_ready_blockers(row)]
                self.assertIn("LABELS_UNKNOWN", blocker_codes)

    def test_b1_rest_non_dict_labels_and_unnumbered_closing_issue_via_prs(self) -> None:
        # 1. Missing PR labels key with REST returning [None] -> fail closed with labels gap.
        node_null = {k: v for k, v in self._ready_pr(588).items() if k != "labels"}
        code, rows, err = self._run_prs_gql(
            [node_null],
            rest_side_effect=lambda _gh, ep, **_kw: [None] if "/labels" in ep else [],
        )
        self.assertEqual(code, 0, err)
        self.assertIn("labels", rows[0]["data_gaps"])
        self.assertTrue(rows[0]["next_action"].startswith("WAITING_COMPLETE_DATA"))

        # 2. Missing PR labels with REST returning ["needs-human-review"] -> WAITING_HUMAN_REVIEW.
        node_str = {k: v for k, v in self._ready_pr(589).items() if k != "labels"}
        code2, rows2, err2 = self._run_prs_gql(
            [node_str],
            rest_side_effect=lambda _gh, ep, **_kw: (
                ["needs-human-review"] if "/labels" in ep else []
            ),
        )
        self.assertEqual(code2, 0, err2)
        self.assertEqual(rows2[0]["data_gaps"], [])
        self.assertEqual(rows2[0]["next_action"], "WAITING_HUMAN_REVIEW")
        self.assertIs(rows2[0]["human_review_hold"], True)

        # 3. Closing issue node missing `number` emits labels gap AND still scans valid labels.
        node_no_num = self._ready_pr(
            590,
            closing_issues={
                "pageInfo": {"hasNextPage": False},
                "nodes": [
                    {
                        "labels": {
                            "pageInfo": {"hasNextPage": False},
                            "nodes": [{"name": "needs-human-review"}],
                        }
                    }
                ],
            },
        )
        code3, rows3, err3 = self._run_prs_gql([node_no_num])
        self.assertEqual(code3, 0, err3)
        self.assertIn("labels", rows3[0]["data_gaps"])
        self.assertTrue(rows3[0]["next_action"].startswith("WAITING_COMPLETE_DATA"))
        self.assertIs(rows3[0]["human_review_hold"], True)
        self.assertIn("needs-human-review", str(rows3[0].get("human_review_hold_reason") or ""))

    def test_rest_fallback_label_fetch_failure_fails_closed(self) -> None:
        write_config(
            self.repo,
            owner_login="leaddev",
            default_reviewers=[],
            settle_seconds=0,
            dry_run=False,
            auto_merge=True,
        )

        def rest_with_failing_issue_labels(_gh: str, endpoint: str, **_kwargs: Any) -> Any:
            if "/issues/42/labels" in endpoint:
                raise RuntimeError("simulated GitHub 503 on issue labels")
            if "/pulls?state=open" in endpoint:
                return [{"number": 54, "head": {"sha": self.head}, "base": {"ref": "main"}}]
            if endpoint.endswith("/pulls/54"):
                return {
                    "number": 54,
                    "title": "feat: change (#42)",
                    "body": "Closes #42",
                    "draft": False,
                    "mergeable": True,
                    "mergeable_state": "clean",
                    "labels": [],
                    "head": {"sha": self.head, "ref": "feat/42-change"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev", "type": "User"},
                }
            if "/issues/54/comments" in endpoint:
                return (
                    [
                        {
                            "id": 1,
                            "user": {"login": "leaddev"},
                            "author_association": "OWNER",
                            "created_at": "2026-11-07T11:06:00Z",
                            "body": LGTM.format(sha=self.short),
                        }
                    ]
                    if "page=1" in endpoint
                    else []
                )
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
                return {"commit": {"committer": {"date": "2026-11-07T11:00:00Z"}}}
            return []

        with (
            mock.patch.object(
                self.cli,
                "gql",
                side_effect=self.cli.GraphQLRateLimitError("rate limited"),
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=rest_with_failing_issue_labels),
        ):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache", "--json"],
            )
        self.assertEqual(code, 0, err)
        row = json.loads(out)[0]
        self.assertIn("labels", row["data_gaps"])
        self.assertTrue(row["next_action"].startswith("WAITING_COMPLETE_DATA"))
        self.assertNotEqual(row["next_action"], "READY_TO_MERGE")

    def test_local_ticket_load_failure_fails_closed(self) -> None:
        node = self._ready_pr(
            55,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([]),
            body="Closes #42",
        )
        with mock.patch.object(
            self.cli, "load_local_markdown_tickets", side_effect=OSError("unreadable tickets dir")
        ):
            code, rows, err = self._run_prs_gql([node], cfg={"backlog_source": "local"})
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertIn("labels", row["data_gaps"])
        self.assertTrue(row["next_action"].startswith("WAITING_COMPLETE_DATA"))
        self.assertNotEqual(row["next_action"], "READY_TO_MERGE")

    def test_command_ticket_load_failure_and_assess_bot_pr_fail_closed(self) -> None:
        node = self._ready_pr(
            59,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([]),
            body="Closes #42",
        )
        with mock.patch.object(
            self.cli, "load_command_tickets", side_effect=RuntimeError("backlog command failed")
        ):
            code, rows, err = self._run_prs_gql(
                [node],
                cfg={"backlog_source": "command", "backlog_command": "echo []"},
            )
        self.assertEqual(code, 0, err)
        row = rows[0]
        self.assertIn("labels", row["data_gaps"])
        self.assertTrue(row["next_action"].startswith("WAITING_COMPLETE_DATA"))

        # assess-bot-pr must return exit 3 / ASSESS_AGAIN_LATER when labels fail to load.
        bot_node = self._ready_pr(
            61,
            author="dependabot[bot]",
            author_type="Bot",
            body="Bump deps",
            closing_issues=_closing_issues_conn([]),
            extra={"labels": None},
        )
        write_config(
            self.repo,
            owner_login="leaddev",
            default_reviewers=[],
            settle_seconds=0,
            dry_run=False,
            auto_merge=True,
        )
        with (
            mock.patch.object(self.cli, "gql", return_value=_gql_open_prs([bot_node])),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=lambda _gh, ep, **_kw: (
                    [{"number": 61, "head": {"sha": self.head}, "base": {"ref": "main"}}]
                    if "/pulls?state=open" in ep
                    else []
                ),
            ),
        ):
            a_code, a_out, a_err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "assess-bot-pr",
                    "--pr",
                    "61",
                    "--no-cache",
                    "--json",
                ],
            )
        self.assertEqual(a_code, 3, a_err)
        a_payload = json.loads(a_out)
        self.assertIn("labels", a_payload.get("data_gaps") or [])
        self.assertEqual(a_payload.get("recommended_action"), "ASSESS_AGAIN_LATER")

    def test_b5_assess_bot_pr_separates_cleanliness_from_merge_hold(self) -> None:
        held_bot_node = self._ready_pr(
            62,
            author="dependabot[bot]",
            author_type="Bot",
            body="Bump urllib3 from 2.2.2 to 2.2.3",
            labels=_labels_conn(["needs-human-review"]),
            closing_issues=_closing_issues_conn([]),
            extra={
                "title": "Bump urllib3 from 2.2.2 to 2.2.3",
                "files": {
                    "pageInfo": {"hasNextPage": False},
                    "nodes": [{"path": "requirements.txt"}],
                },
            },
        )
        write_config(
            self.repo,
            owner_login="leaddev",
            default_reviewers=[],
            settle_seconds=0,
            dry_run=False,
            auto_merge=True,
        )
        with (
            mock.patch.object(self.cli, "gql", return_value=_gql_open_prs([held_bot_node])),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=lambda _gh, ep, **_kw: (
                    [{"number": 62, "head": {"sha": self.head}, "base": {"ref": "main"}}]
                    if "/pulls?state=open" in ep
                    else []
                ),
            ),
            mock.patch.object(
                self.cli,
                "_fetch_pr_unified_diff",
                return_value=f"+++ {'b'}/requirements.txt\n+urllib3==2.2.3\n",
            ),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "assess-bot-pr",
                    "--pr",
                    "62",
                    "--no-cache",
                    "--json",
                ],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["verdict"], "LGTM")
        self.assertIs(payload["human_review_hold"], True)
        self.assertNotEqual(payload["recommended_action"], "APPROVE_AND_MERGE")
        self.assertNotEqual(payload["recommended_verdict"], "APPROVE_AND_MERGE")
        self.assertEqual(payload["recommended_action"], "WAITING_HUMAN_REVIEW")
        self.assertIn("Merge hold", payload["markdown_comment"])


class TestAC7DefaultUnchangedAndDocs(HumanReviewHoldBase):
    """AC7: Default behavior unchanged when label unused; README, TDD, and skill docs updated."""

    def test_default_config_auto_merge_false_and_unlabeled_pr_unchanged(self) -> None:
        node = self._ready_pr(
            60,
            labels=_labels_conn([]),
            closing_issues=_closing_issues_conn([(42, [])]),
        )
        code_def, rows_def, err_def = self._run_prs_gql([node], cfg={"auto_merge": False})
        self.assertEqual(code_def, 0, err_def)
        self.assertEqual(rows_def[0]["next_action"], "READY_FOR_MANUAL_MERGE")
        self.assertIs(rows_def[0].get("human_review_hold"), False)

        code_auto, rows_auto, err_auto = self._run_prs_gql([node], cfg={"auto_merge": True})
        self.assertEqual(code_auto, 0, err_auto)
        self.assertEqual(rows_auto[0]["next_action"], "READY_TO_MERGE")
        self.assertIs(rows_auto[0].get("human_review_hold"), False)

    def test_docs_cover_human_review_labels_and_hold_rules(self) -> None:
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        tdd = (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8")
        skill = (REPO_ROOT / "skills" / "coordinator" / "SKILL.md").read_text(encoding="utf-8")
        gate5 = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "gate-5-ready-and-merge.md"
        ).read_text(encoding="utf-8")
        prmgr = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-pr-manager.md"
        ).read_text(encoding="utf-8")

        self.assertIn('`"human_review_labels"`', readme)
        self.assertIn("needs-human-review", readme)
        self.assertIn("`human_review_labels`", tdd)
        self.assertIn("needs-human-review", tdd)
        self.assertIn("human_review_labels", skill)
        self.assertIn("human_review_labels", gate5)
        self.assertIn("WAITING_HUMAN_REVIEW", gate5)
        self.assertIn("human_review_labels", prmgr)
        self.assertIn("WAITING_HUMAN_REVIEW", prmgr)
        self.assertIn("CHANGES_REQUESTED", prmgr)
        self.assertIn("prs --no-cache --json", prmgr)


if __name__ == "__main__":
    unittest.main()
