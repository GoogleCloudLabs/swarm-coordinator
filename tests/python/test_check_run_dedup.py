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

"""Check-run and status-context deduplication across PR checks, watch, bot assessment, and CI logs.

Covers GitHub Issue #45 acceptance checks AC1 through AC8 across GraphQL, paginated REST,
`prs`, `promote-ready`, `watch`, `assess-bot-pr`, and `record-ci-failure` / auto CI ingestion.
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

from _support import (
    commit_file,
    load_cli,
    make_repo,
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    write_config,
)

LGTM = "### Adversarial Review — Round 1 (`{sha}`) — LGTM\n\nVerified all checks."
_B_PREFIX = "b/"
BOT_DIFF = (
    f"diff --git a/requirements.txt {_B_PREFIX}requirements.txt\n"
    "--- a/requirements.txt\n"
    f"+++ {_B_PREFIX}requirements.txt\n"
    "@@ -1 +1 @@\n"
    "-urllib3==2.2.2\n"
    "+urllib3==2.2.3\n"
)


def _gql_check(
    name: str,
    *,
    status: str = "COMPLETED",
    conclusion: str = "SUCCESS",
    started_at: str | None = "2026-11-07T11:00:00Z",
    completed_at: str | None = "2026-11-07T11:05:00Z",
    database_id: int | None = None,
    workflow_name: str | None = None,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "__typename": "CheckRun",
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "startedAt": started_at,
        "completedAt": completed_at,
    }
    if database_id is not None:
        item["databaseId"] = database_id
    if workflow_name is not None:
        item["checkSuite"] = {"workflowRun": {"workflow": {"name": workflow_name}}}
    return item


def _gql_status(
    context: str,
    *,
    state: str = "SUCCESS",
    created_at: str | None = "2026-11-07T11:05:00Z",
    include_typename: bool = True,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "context": context,
        "state": state,
        "createdAt": created_at,
    }
    if include_typename:
        item["__typename"] = "StatusContext"
    return item


class CheckRunDedupBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        self.head = commit_file(self.repo, "src/app.py", "print('hi')\n", "feat: app")
        self.short = self.head[:7]
        record_gate_pass(self.repo, self.head, issue=45)
        write_config(self.repo, settle_seconds=0, default_reviewers=[], auto_merge=True)
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )

    def _ready_node(
        self,
        contexts: list[dict[str, Any]],
        *,
        is_draft: bool = True,
        approved: bool = False,
        number: int = 7,
        committed_at: str = "2026-11-07T10:55:00Z",
    ) -> dict[str, Any]:
        comments = [review_comment(LGTM.format(k=1, sha=self.short), at="2026-11-07T11:06:00Z")]
        node = pr_node(
            number,
            self.head,
            is_draft=is_draft,
            comments=comments,
            contexts=contexts,
            committed_at=committed_at,
        )
        if approved:
            node["reviewDecision"] = "APPROVED"
        return node

    def _run_prs(
        self,
        nodes: list[dict[str, Any]],
        *,
        no_auto_record_ci: bool = True,
        fake_gh_view: dict[str, Any] | None = None,
        fake_logs: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        argv = ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache", "--json"]
        if no_auto_record_ci:
            argv.append("--no-auto-record-ci")
        real_run = subprocess.run

        def wrapped_run(cmd: list[str], *args: Any, **kwargs: Any) -> Any:
            if cmd and Path(cmd[0]).name == "gh" and len(cmd) >= 3:
                if cmd[1:3] == ["pr", "view"] and fake_gh_view is not None:
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps(fake_gh_view), stderr=""
                    )
                if cmd[1:3] == ["run", "view"] and fake_logs is not None:
                    run_id = cmd[3] if len(cmd) > 3 else ""
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=fake_logs.get(run_id, ""), stderr=""
                    )
            return real_run(cmd, *args, **kwargs)

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli.subprocess, "run", side_effect=wrapped_run),
        ):
            code, out, err = run_cli(self.cli, argv)
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _run_promote_ready(self, nodes: list[dict[str, Any]], pr_num: int = 7) -> tuple[int, dict]:
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli, "run_gh_cli", return_value=""),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    str(pr_num),
                    "--issue",
                    "45",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertTrue(out.strip(), err)
        return code, json.loads(out)

    def _run_assess_bot_pr(
        self, contexts: list[dict[str, Any]], pr_num: int = 31
    ) -> dict[str, Any]:
        node = pr_node(
            pr_num,
            self.head,
            author="dependabot[bot]",
            branch="dependabot/pip/urllib3-2.2.3",
            title="Bump urllib3 from 2.2.2 to 2.2.3",
            files=["requirements.txt"],
            contexts=contexts,
            extra={
                "author": {"__typename": "Bot", "login": "dependabot[bot]"},
                "isCrossRepository": False,
            },
        )
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
            ),
            mock.patch.object(self.cli, "_fetch_pr_unified_diff", return_value=BOT_DIFF),
        ):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "assess-bot-pr", "--pr", str(pr_num), "--json"],
            )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _read_ci_failures(self) -> list[dict[str, Any]]:
        path = self.repo / ".agents" / "coordinator" / "runtime" / "ci_failures.jsonl"
        if not path.is_file():
            return []
        return [
            json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]


class AcceptanceCoreTests(CheckRunDedupBase):
    """AC1..AC5: judging only the newest run per check name."""

    def test_ac1_cancelled_then_passed_counts_as_passed_and_promotes(self) -> None:
        # Even if the older cancelled run finished cleaning up AFTER the newer run started
        # or finished, the newer run by start time wins and the cancelled run's completedAt
        # does not leak into latest_signal_utc.
        older_cancelled = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="CANCELLED",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:08:00Z",
        )
        newer_passed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:01:00Z",
            completed_at="2026-11-07T11:02:00Z",
        )
        # Put newer run first in list to prove ordering depends on timestamps, not list order.
        rows = self._run_prs(
            [self._ready_node([newer_passed, older_cancelled], is_draft=False, approved=True)]
        )
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["passing_checks_count"], 1)
        self.assertEqual(row["failing_checks"], [])
        self.assertEqual(row["pending_checks"], [])
        self.assertEqual(row["next_action"], "READY_TO_MERGE")
        self.assertEqual(row["latest_signal_utc"], "2026-11-07T11:02:00+00:00")

        code, promoted = self._run_promote_ready(
            [self._ready_node([newer_passed, older_cancelled], is_draft=True)]
        )
        self.assertEqual(code, 0)
        self.assertTrue(promoted["promoted"])
        self.assertEqual(promoted["blockers"], [])

    def test_ac2_failed_then_passed_counts_as_passed(self) -> None:
        older_failed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        newer_passed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:03:00Z",
        )
        older_ctx_fail = _gql_status(
            "ci/policy", state="FAILURE", created_at="2026-11-07T11:00:00Z"
        )
        newer_ctx_pass = _gql_status(
            "ci/policy", state="SUCCESS", created_at="2026-11-07T11:04:00Z"
        )
        contexts = [older_failed, newer_passed, older_ctx_fail, newer_ctx_pass]

        row = self._run_prs([self._ready_node(contexts, is_draft=False, approved=True)])[0]
        self.assertEqual(row["failing_checks"], [])
        self.assertEqual(row["pending_checks"], [])
        self.assertEqual(row["passing_checks_count"], 2)
        self.assertEqual(row["next_action"], "READY_TO_MERGE")

        code, promoted = self._run_promote_ready([self._ready_node(contexts, is_draft=True)])
        self.assertEqual(code, 0)
        self.assertTrue(promoted["promoted"])
        self.assertEqual(promoted["blockers"], [])

    def test_ac3_passed_then_failed_counts_as_failed(self) -> None:
        older_passed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        newer_failed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:03:00Z",
        )
        older_ctx_pass = _gql_status(
            "ci/policy", state="SUCCESS", created_at="2026-11-07T11:00:00Z"
        )
        newer_ctx_fail = _gql_status("ci/policy", state="ERROR", created_at="2026-11-07T11:04:00Z")
        contexts = [newer_failed, older_passed, newer_ctx_fail, older_ctx_pass]

        row = self._run_prs([self._ready_node(contexts, is_draft=False, approved=True)])[0]
        self.assertEqual(row["passing_checks_count"], 0)
        self.assertEqual(sorted(row["failing_checks"]), ["ci/policy:ERROR", "linked-issue:FAILURE"])
        self.assertEqual(row["next_action"], "FAILING_CI")

        code, promoted = self._run_promote_ready([self._ready_node(contexts, is_draft=True)])
        self.assertEqual(code, 1)
        self.assertFalse(promoted["promoted"])
        self.assertEqual([b["code"] for b in promoted["blockers"]], ["FAILING_CHECKS"])
        self.assertIn("linked-issue:FAILURE", promoted["blockers"][0]["detail"])
        self.assertIn("ci/policy:ERROR", promoted["blockers"][0]["detail"])

    def test_ac4_single_cancelled_run_still_blocks(self) -> None:
        only_cancelled = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="CANCELLED",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        row = self._run_prs([self._ready_node([only_cancelled], is_draft=False, approved=True)])[0]
        self.assertEqual(row["passing_checks_count"], 0)
        self.assertEqual(row["failing_checks"], ["linked-issue:CANCELLED"])
        self.assertEqual(row["next_action"], "FAILING_CI")

        code, promoted = self._run_promote_ready([self._ready_node([only_cancelled])])
        self.assertEqual(code, 1)
        self.assertFalse(promoted["promoted"])
        self.assertEqual([b["code"] for b in promoted["blockers"]], ["FAILING_CHECKS"])
        self.assertIn("linked-issue:CANCELLED", promoted["blockers"][0]["detail"])

    def test_ac5_newer_running_or_queued_run_counts_as_pending_not_passed_or_failed(self) -> None:
        scenarios = [
            (
                "passed_then_in_progress",
                "SUCCESS",
                _gql_check(
                    "linked-issue",
                    status="IN_PROGRESS",
                    conclusion="",
                    started_at="2026-11-07T11:02:00Z",
                    completed_at=None,
                ),
            ),
            (
                "failed_then_in_progress",
                "FAILURE",
                _gql_check(
                    "linked-issue",
                    status="IN_PROGRESS",
                    conclusion="",
                    started_at="2026-11-07T11:02:00Z",
                    completed_at=None,
                ),
            ),
            (
                "passed_then_queued_without_started_at",
                "SUCCESS",
                _gql_check(
                    "linked-issue",
                    status="QUEUED",
                    conclusion="",
                    started_at=None,
                    completed_at=None,
                ),
            ),
            (
                "cancelled_then_queued_without_started_at",
                "CANCELLED",
                _gql_check(
                    "linked-issue",
                    status="QUEUED",
                    conclusion="",
                    started_at=None,
                    completed_at=None,
                ),
            ),
            (
                "failed_then_pending_without_started_at",
                "FAILURE",
                _gql_check(
                    "linked-issue",
                    status="PENDING",
                    conclusion="",
                    started_at=None,
                    completed_at=None,
                ),
            ),
        ]
        for label, prior_conclusion, newer_run in scenarios:
            with self.subTest(scenario=label):
                older_run = _gql_check(
                    "linked-issue",
                    status="COMPLETED",
                    conclusion=prior_conclusion,
                    started_at="2026-11-07T11:00:00Z",
                    completed_at="2026-11-07T11:01:00Z",
                )
                for ordered in ([older_run, newer_run], [newer_run, older_run]):
                    row = self._run_prs([self._ready_node(ordered, is_draft=False, approved=True)])[
                        0
                    ]
                    self.assertEqual(row["pending_checks"], ["linked-issue"])
                    self.assertEqual(row["passing_checks_count"], 0)
                    self.assertEqual(row["failing_checks"], [])
                    self.assertEqual(row["next_action"], "WAITING_CI")

                    code, promoted = self._run_promote_ready([self._ready_node(ordered)])
                    self.assertEqual(code, 1)
                    self.assertFalse(promoted["promoted"])
                    self.assertEqual([b["code"] for b in promoted["blockers"]], ["PENDING_CHECKS"])
                    self.assertIn("linked-issue", promoted["blockers"][0]["detail"])


class ParityAndTransportTests(CheckRunDedupBase):
    """AC6: parity across prs, promote-ready, watch, assess-bot-pr, GraphQL, and REST."""

    def test_ac6_same_second_tie_breaking_uses_id_then_completion_and_gql_fetches_id(self) -> None:
        query = " ".join(self.cli._OPEN_PRS_GQL_QUERY.split())
        self.assertRegex(query, r"\.\.\. on CheckRun \{[^}]*\bdatabaseId\b")
        self.assertLessEqual(self.cli.estimate_graphql_query_cost(self.cli._OPEN_PRS_GQL_QUERY), 15)

        # Same startedAt second: newer databaseId wins even when placed earlier in list and still
        # IN_PROGRESS (completedAt=None) while the older cancelled run has completedAt set.
        older_cancelled = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="CANCELLED",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:00:00Z",
            database_id=100,
        )
        newer_running = _gql_check(
            "linked-issue",
            status="IN_PROGRESS",
            conclusion="",
            started_at="2026-11-07T11:00:00Z",
            completed_at=None,
            database_id=101,
        )
        row = self._run_prs(
            [self._ready_node([newer_running, older_cancelled], is_draft=False, approved=True)]
        )[0]
        self.assertEqual(row["pending_checks"], ["linked-issue"])
        self.assertEqual(row["failing_checks"], [])

        # Without IDs, two COMPLETED runs tying on startedAt break the tie on completedAt.
        older_by_done = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="CANCELLED",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:00:05Z",
        )
        newer_by_done = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:00:25Z",
        )
        row_done = self._run_prs(
            [self._ready_node([newer_by_done, older_by_done], is_draft=False, approved=True)]
        )[0]
        self.assertEqual(row_done["passing_checks_count"], 1)
        self.assertEqual(row_done["failing_checks"], [])

    def test_ac6_rest_pagination_and_fallback_match_graphql(self) -> None:
        # Page 1 has newer passing run (lowercase REST fields); Page 2 has older cancelled run.
        page1 = [
            {
                "id": 202,
                "name": "linked-issue",
                "status": "completed",
                "conclusion": "success",
                "started_at": "2026-11-07T11:02:00Z",
                "completed_at": "2026-11-07T11:03:00Z",
            }
        ]
        page2 = [
            {
                "id": 201,
                "name": "linked-issue",
                "status": "completed",
                "conclusion": "cancelled",
                "started_at": "2026-11-07T11:00:00Z",
                "completed_at": "2026-11-07T11:01:00Z",
            },
            {
                "id": 203,
                "name": "unit-tests",
                "status": "completed",
                "conclusion": "success",
                "started_at": "2026-11-07T11:00:00Z",
                "completed_at": "2026-11-07T11:02:00Z",
            },
        ]
        statuses = [
            {
                "id": 1,
                "context": "ext/signoff",
                "state": "failure",
                "created_at": "2026-11-07T10:59:00Z",
            },
            {
                "id": 2,
                "context": "ext/signoff",
                "state": "success",
                "updated_at": "2026-11-07T11:04:00Z",
            },
        ]

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if "/pulls?state=open" in endpoint:
                return [
                    {
                        "number": 7,
                        "title": "feat: app (#45)",
                        "body": "Closes #45",
                        "draft": True,
                        "head": {"sha": self.head, "ref": "feat/45-app"},
                        "base": {"ref": "main"},
                        "user": {"login": "leaddev", "type": "User"},
                    }
                ]
            if endpoint.endswith("/pulls/7"):
                return {
                    "number": 7,
                    "title": "feat: app (#45)",
                    "body": "Closes #45",
                    "draft": True,
                    "mergeable": True,
                    "mergeable_state": "clean",
                    "head": {"sha": self.head, "ref": "feat/45-app"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev", "type": "User"},
                }
            if "/pulls/7/reviews" in endpoint or "/pulls/7/comments" in endpoint:
                return []
            if "/issues/7/comments" in endpoint:
                if "page=1" not in endpoint:
                    return []
                return [
                    {
                        "id": 1,
                        "user": {"login": "leaddev"},
                        "author_association": "OWNER",
                        "created_at": "2026-11-07T11:06:00Z",
                        "body": LGTM.format(sha=self.short),
                    }
                ]
            if "/pulls/7/files" in endpoint:
                return [{"filename": "src/app.py"}]
            if "/check-runs" in endpoint:
                if "page=2" in endpoint:
                    return {"total_count": 3, "check_runs": page2}
                return {"total_count": 3, "check_runs": page1}
            if "/status" in endpoint:
                return {"total_count": 2, "state": "success", "statuses": statuses}
            if "/commits/" in endpoint:
                return {"commit": {"committer": {"date": "2026-11-07T10:50:00Z"}}}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            rest_nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")

        row = self._run_prs(rest_nodes)[0]
        self.assertEqual(row["passing_checks_count"], 3)
        self.assertEqual(row["failing_checks"], [])
        self.assertEqual(row["pending_checks"], [])
        self.assertEqual(row["latest_signal_utc"], "2026-11-07T11:04:00+00:00")

        code, promoted = self._run_promote_ready(rest_nodes)
        self.assertEqual(code, 0)
        self.assertTrue(promoted["promoted"])
        self.assertEqual(promoted["blockers"], [])

        # Rich-query overflow paging via _complete_rich_pr_node uses the same REST reader.
        truncated = self._ready_node([_gql_check("linked-issue", conclusion="CANCELLED")])
        truncated["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["pageInfo"] = {
            "hasNextPage": True
        }
        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            completed_node = self.cli._complete_rich_pr_node(truncated, self.remote, gh_cli="gh")
        row_paged = self._run_prs([completed_node])[0]
        self.assertEqual(row_paged["passing_checks_count"], 3)
        self.assertEqual(row_paged["failing_checks"], [])

    def test_ac6_assess_bot_pr_parity(self) -> None:
        older_cancelled = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="CANCELLED",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        newer_passed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:03:00Z",
        )
        passed_payload = self._run_assess_bot_pr([older_cancelled, newer_passed])
        self.assertEqual(passed_payload["failing_checks"], [])
        self.assertEqual(passed_payload["pending_checks"], [])
        self.assertEqual(passed_payload["verdict"], "LGTM")
        self.assertEqual(passed_payload["recommended_verdict"], "APPROVE_AND_MERGE")

        newer_running = _gql_check(
            "linked-issue",
            status="IN_PROGRESS",
            conclusion="",
            started_at="2026-11-07T11:04:00Z",
            completed_at=None,
        )
        pending_payload = self._run_assess_bot_pr([older_cancelled, newer_running])
        self.assertEqual(pending_payload["failing_checks"], [])
        self.assertEqual(pending_payload["pending_checks"], ["linked-issue"])
        self.assertFalse(pending_payload["ci_settled_5m"])

        only_cancelled = self._run_assess_bot_pr([older_cancelled])
        self.assertEqual(only_cancelled["failing_checks"], ["linked-issue:CANCELLED"])
        self.assertEqual(only_cancelled["verdict"], "CONCERNS")
        self.assertIn("FAILING_CI_CHECKS", [c["code"] for c in only_cancelled["concerns"]])

        older_passed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        newer_failed = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:05:00Z",
            completed_at="2026-11-07T11:06:00Z",
        )
        failed_payload = self._run_assess_bot_pr([newer_failed, older_passed])
        self.assertEqual(failed_payload["failing_checks"], ["linked-issue:FAILURE"])
        self.assertEqual(failed_payload["verdict"], "CONCERNS")
        self.assertEqual(failed_payload["recommended_verdict"], "RAISE_CONCERNS")
        self.assertIn("FAILING_CI_CHECKS", [c["code"] for c in failed_payload["concerns"]])

    def test_ac6_watch_poll_and_settle_match_deduplicated_checks(self) -> None:
        write_config(self.repo, settle_seconds=300, default_reviewers=[])
        start = 1_800_000_000.0

        def iso(ts: float) -> str:
            return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        state: dict[str, Any] = {"version": 1, "initialized": False, "prs": {}, "http": {}}
        check_runs_payload: list[dict[str, Any]] = [
            {
                "id": 10,
                "name": "linked-issue",
                "status": "completed",
                "conclusion": "cancelled",
                "started_at": iso(start - 1500),
                "completed_at": iso(start - 1400),
            },
            {
                "id": 11,
                "name": "linked-issue",
                "status": "in_progress",
                "conclusion": None,
                "started_at": iso(start - 1300),
                "completed_at": None,
            },
        ]
        statuses_payload: dict[str, Any] = {
            "state": "failure",
            "statuses": [
                {
                    "context": "ext/policy",
                    "state": "failure",
                    "created_at": iso(start - 1500),
                },
                {
                    "context": "ext/policy",
                    "state": "success",
                    "created_at": iso(start - 1200),
                },
            ],
        }

        def fake_watch_get(
            _gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
        ) -> tuple[int, str, Any]:
            if "/pulls?state=open" in endpoint:
                return (
                    200,
                    "e1",
                    [{"number": 7, "title": "PR 7", "draft": False, "head": {"sha": self.head}}],
                )
            if "/check-runs" in endpoint:
                return (
                    200,
                    f"c-{len(check_runs_payload)}-{check_runs_payload[-1]['status']}",
                    {"check_runs": list(check_runs_payload)},
                )
            if "/status" in endpoint:
                return 200, "s1", dict(statuses_payload)
            return 200, "x", []

        clock = {"now": start}
        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=fake_watch_get),
            mock.patch.object(self.cli, "_watch_clock", side_effect=lambda: clock["now"]),
        ):
            reason1, _ = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason1, "no_change")
            pr_fp = state["prs"]["7"]
            # Superseded cancelled run does not count as failed; newer in_progress is pending.
            self.assertEqual(
                pr_fp["checks"],
                {
                    "total": 1,
                    "pending": 1,
                    "failed": 0,
                    "passed": 0,
                    "latest_completed_at": "",
                },
            )
            self.assertEqual(pr_fp["status"], {"state": "success", "count": 1})
            self.assertEqual(pr_fp["settle_expires_at"], "")

            # Newer run finishes passing 60s later -> watch wakes with checks_finished (not
            # checks_failed) and schedules settle_expires_at despite the older cancelled run.
            check_runs_payload[1] = {
                "id": 11,
                "name": "linked-issue",
                "status": "completed",
                "conclusion": "success",
                "started_at": iso(start - 1300),
                "completed_at": iso(start + 60),
            }
            clock["now"] = start + 60
            reason2, changes2 = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason2, "changed")
            self.assertEqual([c["kind"] for c in changes2], ["checks_finished"])
            self.assertEqual(
                state["prs"]["7"]["checks"],
                {
                    "total": 1,
                    "pending": 0,
                    "failed": 0,
                    "passed": 1,
                    "latest_completed_at": iso(start + 60),
                },
            )
            self.assertEqual(state["prs"]["7"]["settle_expires_at"], iso(start + 360))

        # Also test the real `watch --once --json` CLI path when waking on a new review.
        def fake_watch_cli_get(
            _gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
        ) -> tuple[int, str, Any]:
            if "/pulls?state=open" in endpoint:
                return (
                    200,
                    "p1",
                    [{"number": 7, "title": "PR 7", "draft": True, "head": {"sha": self.head}}],
                )
            if "/check-runs" in endpoint:
                return 200, "cr1", {"check_runs": list(check_runs_payload)}
            if "/status" in endpoint:
                return 200, "st1", {"state": "success", "statuses": []}
            if "/reviews" in endpoint:
                return 200, "rv2", [{"id": 9, "state": "COMMENTED"}]
            return 200, "x", []

        state_file = self.repo / ".agents" / "coordinator" / "runtime" / "watch_state.json"
        state["prs"]["7"]["reviews"] = {"count": 0, "latest_id": 0, "latest_state": ""}
        self.cli._watch_save_state(state_file, state)
        gql_node = self._ready_node(
            [
                _gql_check(
                    "linked-issue",
                    status="COMPLETED",
                    conclusion="CANCELLED",
                    started_at=iso(start - 1500),
                    completed_at=iso(start - 1400),
                ),
                _gql_check(
                    "linked-issue",
                    status="COMPLETED",
                    conclusion="SUCCESS",
                    started_at=iso(start - 1300),
                    completed_at=iso(start + 60),
                ),
            ],
            is_draft=True,
        )
        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=fake_watch_cli_get),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([gql_node], None)
            ),
            mock.patch.object(self.cli, "_git_fetch_origin", return_value=None),
        ):
            code, out, err = run_cli(
                self.cli, ["--repo-dir", str(self.repo), "watch", "--once", "--json"]
            )
        self.assertEqual(code, 0, err)
        watch_out = json.loads(out)
        self.assertEqual(watch_out["reason"], "changed")
        self.assertEqual(watch_out["prs"][0]["failing_checks"], [])
        self.assertEqual(watch_out["prs"][0]["pending_checks"], [])
        self.assertEqual(watch_out["prs"][0]["next_action"], "DRAFT_INTERNAL_LOOP")

    def test_ac6_watch_newer_failure_listed_before_older_success_wakes_with_checks_failed(
        self,
    ) -> None:
        write_config(self.repo, settle_seconds=300, default_reviewers=[])
        start = 1_800_000_000.0

        def iso(ts: float) -> str:
            return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        state: dict[str, Any] = {"version": 1, "initialized": False, "prs": {}, "http": {}}
        older_success = {
            "id": 20,
            "name": "linked-issue",
            "status": "completed",
            "conclusion": "success",
            "started_at": iso(start - 1500),
            "completed_at": iso(start - 1400),
        }
        newer_failure = {
            "id": 21,
            "name": "linked-issue",
            "status": "completed",
            "conclusion": "failure",
            "started_at": iso(start - 1200),
            "completed_at": iso(start - 1100),
        }
        older_status_success = {
            "context": "ext/policy",
            "state": "success",
            "created_at": iso(start - 1500),
        }
        newer_status_failure = {
            "context": "ext/policy",
            "state": "failure",
            "created_at": iso(start - 1200),
        }

        phase = {"step": 1}

        def fake_watch_get(
            _gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
        ) -> tuple[int, str, Any]:
            if "/pulls?state=open" in endpoint:
                return (
                    200,
                    "p1",
                    [{"number": 7, "title": "PR 7", "draft": False, "head": {"sha": self.head}}],
                )
            if "/check-runs" in endpoint:
                runs = [older_success] if phase["step"] == 1 else [newer_failure, older_success]
                return 200, f"cr-{phase['step']}", {"check_runs": runs}
            if "/status" in endpoint:
                statuses = (
                    [older_status_success]
                    if phase["step"] == 1
                    else [newer_status_failure, older_status_success]
                )
                return 200, f"st-{phase['step']}", {"state": "success", "statuses": statuses}
            return 200, "x", []

        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=fake_watch_get),
            mock.patch.object(self.cli, "_watch_clock", return_value=start),
        ):
            reason1, _ = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason1, "no_change")
            self.assertEqual(
                state["prs"]["7"]["checks"],
                {
                    "total": 1,
                    "pending": 0,
                    "failed": 0,
                    "passed": 1,
                    "latest_completed_at": iso(start - 1400),
                },
            )
            self.assertEqual(state["prs"]["7"]["status"], {"state": "success", "count": 1})

            # Poll 2: newer failure listed BEFORE older success for both check_runs and status.
            phase["step"] = 2
            reason2, changes2 = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason2, "changed")
            self.assertEqual(
                [c["kind"] for c in changes2],
                ["checks_failed", "status_changed"],
            )
            self.assertEqual(
                state["prs"]["7"]["checks"],
                {
                    "total": 1,
                    "pending": 0,
                    "failed": 1,
                    "passed": 0,
                    "latest_completed_at": iso(start - 1100),
                },
            )
            self.assertEqual(state["prs"]["7"]["status"], {"state": "failure", "count": 1})
            self.assertEqual(state["prs"]["7"]["settle_expires_at"], "")


class CiFailureIngestionDedupTests(CheckRunDedupBase):
    """AC7: ci_failures.jsonl skips superseded failures across auto-ingest and record-ci-failure."""

    def _gh_view_node(self, rollup: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "number": 7,
            "title": "feat: app (#45)",
            "headRefName": "feat/45-app",
            "headRefOid": self.head,
            "labels": [{"name": "area:cli"}],
            "files": [{"path": "skills/coordinator/scripts/coord_cli.py"}],
            "statusCheckRollup": rollup,
        }

    def test_ac7_auto_ingest_on_prs_ignores_superseded_failure(self) -> None:
        # Case A: linked-issue failed first, then passed -> prs auto-ingest records nothing.
        older_fail = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
        )
        newer_pass = _gql_check(
            "linked-issue",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:03:00Z",
        )
        gh_view_only_superseded = self._gh_view_node(
            [
                {
                    "name": "linked-issue",
                    "workflowName": "Linked Issue",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-11-07T11:00:00Z",
                    "completedAt": "2026-11-07T11:01:00Z",
                    "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/501/job/1",
                },
                {
                    "name": "linked-issue",
                    "workflowName": "Linked Issue",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-11-07T11:02:00Z",
                    "completedAt": "2026-11-07T11:03:00Z",
                    "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/502/job/2",
                },
            ]
        )
        rows = self._run_prs(
            [self._ready_node([older_fail, newer_pass])],
            no_auto_record_ci=False,
            fake_gh_view=gh_view_only_superseded,
            fake_logs={"501": "Process completed with exit code 1."},
        )
        self.assertEqual(rows[0]["failing_checks"], [])
        self.assertEqual(self._read_ci_failures(), [])

        # Case B: another check genuinely fails (triggering _ingest_pr_ci_failures), while
        # linked-issue was superseded by a pass -> ONLY the genuine failure is recorded.
        real_fail_gql = _gql_check(
            "unit-tests",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:04:00Z",
        )
        gh_view_mixed = self._gh_view_node(
            [
                *gh_view_only_superseded["statusCheckRollup"],
                {
                    "name": "unit-tests",
                    "workflowName": "CI",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-11-07T11:02:00Z",
                    "completedAt": "2026-11-07T11:04:00Z",
                    "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/503/job/3",
                },
            ]
        )
        log_calls: list[str] = []
        real_run = subprocess.run

        def wrapped_run(cmd: list[str], *args: Any, **kwargs: Any) -> Any:
            if cmd and Path(cmd[0]).name == "gh" and len(cmd) >= 3:
                if cmd[1:3] == ["pr", "view"]:
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps(gh_view_mixed), stderr=""
                    )
                if cmd[1:3] == ["run", "view"]:
                    log_calls.append(cmd[3])
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout="FAILED tests/python/test_app.py::test_x\n", stderr=""
                    )
            return real_run(cmd, *args, **kwargs)

        with (
            mock.patch.object(
                self.cli,
                "_fetch_open_prs_with_fallback",
                return_value=([self._ready_node([older_fail, newer_pass, real_fail_gql])], None),
            ),
            mock.patch.object(self.cli.subprocess, "run", side_effect=wrapped_run),
        ):
            code, _out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--no-cache", "--json"],
            )
        self.assertEqual(code, 0, err)
        self.assertEqual(log_calls, ["503"])
        records = self._read_ci_failures()
        self.assertEqual([r["check_name"] for r in records], ["unit-tests"])

    def test_ac7_record_ci_failure_command_ignores_superseded_and_records_latest_failure(
        self,
    ) -> None:
        # Flat `gh pr view --json statusCheckRollup` shape without databaseId:
        # - linked-issue: older FAILURE superseded by newer SUCCESS -> NOT recorded
        # - lint: older FAILURE superseded by newer IN_PROGRESS -> NOT recorded
        # - ext/gate (StatusContext without __typename): FAILURE superseded by SUCCESS -> skipped
        # - build: older SUCCESS replaced by newer FAILURE -> IS recorded
        rollup = [
            {
                "name": "linked-issue",
                "workflowName": "Linked Issue",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "startedAt": "2026-11-07T11:00:00Z",
                "completedAt": "2026-11-07T11:01:00Z",
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/601/job/1",
            },
            {
                "name": "linked-issue",
                "workflowName": "Linked Issue",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-11-07T11:02:00Z",
                "completedAt": "2026-11-07T11:03:00Z",
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/602/job/2",
            },
            {
                "name": "lint",
                "workflowName": "CI",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "startedAt": "2026-11-07T11:00:00Z",
                "completedAt": "2026-11-07T11:01:00Z",
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/603/job/3",
            },
            {
                "name": "lint",
                "workflowName": "CI",
                "status": "IN_PROGRESS",
                "conclusion": "",
                "startedAt": "2026-11-07T11:04:00Z",
                "completedAt": None,
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/604/job/4",
            },
            {
                "context": "ext/gate",
                "state": "FAILURE",
                "createdAt": "2026-11-07T11:00:00Z",
            },
            {
                "context": "ext/gate",
                "state": "SUCCESS",
                "createdAt": "2026-11-07T11:04:00Z",
            },
            {
                "name": "build",
                "workflowName": "CI",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-11-07T11:00:00Z",
                "completedAt": "2026-11-07T11:01:00Z",
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/605/job/5",
            },
            {
                "name": "build",
                "workflowName": "CI",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "startedAt": "2026-11-07T11:05:00Z",
                "completedAt": "2026-11-07T11:06:00Z",
                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/606/job/6",
            },
        ]
        gh_node = self._gh_view_node(rollup)
        log_calls: list[str] = []
        real_run = subprocess.run

        def wrapped_run(cmd: list[str], *args: Any, **kwargs: Any) -> Any:
            if cmd and Path(cmd[0]).name == "gh" and len(cmd) >= 3:
                if cmd[1:3] == ["pr", "view"]:
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps(gh_node), stderr=""
                    )
                if cmd[1:3] == ["run", "view"]:
                    log_calls.append(cmd[3])
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout="Process completed with exit code 1.", stderr=""
                    )
            return real_run(cmd, *args, **kwargs)

        with mock.patch.object(self.cli.subprocess, "run", side_effect=wrapped_run):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "record-ci-failure", "--pr", "7", "--json"],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(log_calls, ["606"])
        self.assertEqual([r["check_name"] for r in payload["recorded"]], ["build"])
        self.assertEqual([r["check_name"] for r in self._read_ci_failures()], ["build"])


class MultiWorkflowSameJobNameTests(CheckRunDedupBase):
    """Runs from distinct workflows that share a job name must never collapse each other."""

    def test_graphql_keeps_two_workflows_with_same_job_name_apart(self) -> None:
        query = " ".join(self.cli._OPEN_PRS_GQL_QUERY.split())
        self.assertRegex(
            query,
            r"\.\.\. on CheckRun \{[^}]*\bcheckSuite\s*\{[^}]*"
            r"workflowRun\s*\{\s*workflow\s*\{\s*name\s*\}\s*\}",
        )
        self.assertRegex(query, r"\.\.\. on CheckRun \{[^}]*\bcheckSuite\s*\{[^}]*\bcreatedAt\b")
        self.assertLessEqual(self.cli.estimate_graphql_query_cost(self.cli._OPEN_PRS_GQL_QUERY), 15)

        ci_fail = _gql_check(
            "test",
            status="COMPLETED",
            conclusion="FAILURE",
            started_at="2026-11-07T11:00:00Z",
            completed_at="2026-11-07T11:01:00Z",
            database_id=10,
            workflow_name="CI",
        )
        docs_pass = _gql_check(
            "test",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:02:00Z",
            completed_at="2026-11-07T11:03:00Z",
            database_id=11,
            workflow_name="Docs",
        )
        row = self._run_prs(
            [self._ready_node([ci_fail, docs_pass], is_draft=False, approved=True)]
        )[0]
        self.assertEqual(row["failing_checks"], ["test:FAILURE"])
        self.assertEqual(row["passing_checks_count"], 1)
        self.assertEqual(row["next_action"], "FAILING_CI")

        code, promoted = self._run_promote_ready([self._ready_node([ci_fail, docs_pass])])
        self.assertEqual(code, 1)
        self.assertFalse(promoted["promoted"])
        self.assertEqual([b["code"] for b in promoted["blockers"]], ["FAILING_CHECKS"])
        self.assertIn("test:FAILURE", promoted["blockers"][0]["detail"])

        bot_payload = self._run_assess_bot_pr([ci_fail, docs_pass])
        self.assertEqual(bot_payload["failing_checks"], ["test:FAILURE"])
        self.assertEqual(bot_payload["verdict"], "CONCERNS")
        self.assertIn("FAILING_CI_CHECKS", [c["code"] for c in bot_payload["concerns"]])

        # When the CI workflow reruns and passes, CI/test deduplicates to pass alongside Docs/test.
        ci_pass = _gql_check(
            "test",
            status="COMPLETED",
            conclusion="SUCCESS",
            started_at="2026-11-07T11:04:00Z",
            completed_at="2026-11-07T11:05:00Z",
            database_id=12,
            workflow_name="CI",
        )
        row_green = self._run_prs(
            [self._ready_node([ci_fail, docs_pass, ci_pass], is_draft=False, approved=True)]
        )[0]
        self.assertEqual(row_green["failing_checks"], [])
        self.assertEqual(row_green["passing_checks_count"], 2)
        self.assertEqual(row_green["next_action"], "READY_TO_MERGE")

    def test_rest_fallback_keeps_two_workflows_apart_and_fails_closed(self) -> None:
        runs = [
            {
                "id": 10,
                "name": "test",
                "status": "completed",
                "conclusion": "failure",
                "started_at": "2026-11-07T11:00:00Z",
                "completed_at": "2026-11-07T11:01:00Z",
                "check_suite": {"id": 5001},
            },
            {
                "id": 11,
                "name": "test",
                "status": "completed",
                "conclusion": "success",
                "started_at": "2026-11-07T11:02:00Z",
                "completed_at": "2026-11-07T11:03:00Z",
                "check_suite": {"id": 5002},
            },
        ]
        workflow_runs = [
            {"id": 901, "name": "CI", "workflow_id": 101, "check_suite_id": 5001},
            {"id": 902, "name": "Docs", "workflow_id": 102, "check_suite_id": 5002},
        ]

        def make_rest(
            check_runs_list: list[dict[str, Any]],
            *,
            fail_actions_runs: bool = False,
            extra_workflow_runs: list[dict[str, Any]] = (),
        ):
            def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
                if "/pulls?state=open" in endpoint:
                    return [
                        {
                            "number": 7,
                            "title": "feat: app (#45)",
                            "body": "Closes #45",
                            "draft": True,
                            "head": {"sha": self.head, "ref": "feat/45-app"},
                            "base": {"ref": "main"},
                            "user": {"login": "leaddev", "type": "User"},
                        }
                    ]
                if endpoint.endswith("/pulls/7"):
                    return {
                        "number": 7,
                        "title": "feat: app (#45)",
                        "body": "Closes #45",
                        "draft": True,
                        "mergeable": True,
                        "mergeable_state": "clean",
                        "head": {"sha": self.head, "ref": "feat/45-app"},
                        "base": {"ref": "main"},
                        "user": {"login": "leaddev", "type": "User"},
                    }
                if "/pulls/7/reviews" in endpoint or "/pulls/7/comments" in endpoint:
                    return []
                if "/issues/7/comments" in endpoint:
                    if "page=1" not in endpoint:
                        return []
                    return [
                        {
                            "id": 1,
                            "user": {"login": "leaddev"},
                            "author_association": "OWNER",
                            "created_at": "2026-11-07T11:06:00Z",
                            "body": LGTM.format(sha=self.short),
                        }
                    ]
                if "/pulls/7/files" in endpoint:
                    return [{"filename": "src/app.py"}]
                if "/check-runs" in endpoint:
                    return {"total_count": len(check_runs_list), "check_runs": check_runs_list}
                if "/actions/runs" in endpoint:
                    if fail_actions_runs:
                        raise RuntimeError("actions/runs unavailable")
                    return {"workflow_runs": [*workflow_runs, *extra_workflow_runs]}
                if "/status" in endpoint:
                    return {"total_count": 0, "statuses": []}
                if "/commits/" in endpoint:
                    return {"commit": {"committer": {"date": "2026-11-07T10:50:00Z"}}}
                return []

            return fake_rest

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=make_rest(runs)):
            nodes = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        row = self._run_prs(nodes)[0]
        self.assertEqual(row["failing_checks"], ["test:FAILURE"])
        self.assertEqual(row["passing_checks_count"], 1)
        code, promoted = self._run_promote_ready(nodes)
        self.assertEqual(code, 1)
        self.assertEqual([b["code"] for b in promoted["blockers"]], ["FAILING_CHECKS"])

        # Even if actions/runs fails, differing check_suite.ids fail closed (stay separate).
        with mock.patch.object(
            self.cli, "gh_rest_json", side_effect=make_rest(runs, fail_actions_runs=True)
        ):
            nodes_fail_closed = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        row_fc = self._run_prs(nodes_fail_closed)[0]
        self.assertEqual(row_fc["failing_checks"], ["test:FAILURE"])
        self.assertEqual(row_fc["passing_checks_count"], 1)

        # When CI (workflow_id=101) reruns and passes, CI/test deduplicates while Docs/test stays.
        ci_rerun_pass = {
            "id": 12,
            "name": "test",
            "status": "completed",
            "conclusion": "success",
            "started_at": "2026-11-07T11:04:00Z",
            "completed_at": "2026-11-07T11:05:00Z",
            "check_suite": {"id": 5003},
        }
        with mock.patch.object(
            self.cli,
            "gh_rest_json",
            side_effect=make_rest(
                [*runs, ci_rerun_pass],
                extra_workflow_runs=[
                    {"id": 903, "name": "CI", "workflow_id": 101, "check_suite_id": 5003}
                ],
            ),
        ):
            nodes_green = self.cli._fetch_open_prs_via_rest(self.remote, gh_cli="gh")
        row_green = self._run_prs(nodes_green)[0]
        self.assertEqual(row_green["failing_checks"], [])
        self.assertEqual(row_green["passing_checks_count"], 2)

    def test_watch_keeps_two_workflows_with_same_job_name_apart(self) -> None:
        write_config(self.repo, settle_seconds=300, default_reviewers=[])
        start = 1_800_000_000.0

        def iso(ts: float) -> str:
            return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        state: dict[str, Any] = {"version": 1, "initialized": False, "prs": {}, "http": {}}
        runs = [
            {
                "id": 10,
                "name": "test",
                "status": "completed",
                "conclusion": "failure",
                "started_at": iso(start - 1500),
                "completed_at": iso(start - 1400),
                "check_suite": {"id": 5001},
            },
            {
                "id": 11,
                "name": "test",
                "status": "completed",
                "conclusion": "success",
                "started_at": iso(start - 1300),
                "completed_at": iso(start - 1200),
                "check_suite": {"id": 5002},
            },
        ]
        wf_runs = [
            {"id": 901, "name": "CI", "workflow_id": 101, "check_suite_id": 5001},
            {"id": 902, "name": "Docs", "workflow_id": 102, "check_suite_id": 5002},
        ]
        phase = {"step": 1}

        def fake_watch_get(
            _gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
        ) -> tuple[int, str, Any]:
            if "/pulls?state=open" in endpoint:
                return (
                    200,
                    "p1",
                    [{"number": 7, "title": "PR 7", "draft": False, "head": {"sha": self.head}}],
                )
            if "/check-runs" in endpoint:
                return 200, f"cr-{phase['step']}", {"check_runs": list(runs)}
            if "/actions/runs" in endpoint:
                return 200, f"ar-{phase['step']}", {"workflow_runs": list(wf_runs)}
            if "/status" in endpoint:
                return 200, "st1", {"state": "success", "statuses": []}
            return 200, "x", []

        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=fake_watch_get),
            mock.patch.object(self.cli, "_watch_clock", return_value=start),
        ):
            reason1, _ = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason1, "no_change")
            self.assertEqual(
                state["prs"]["7"]["checks"],
                {
                    "total": 2,
                    "pending": 0,
                    "failed": 1,
                    "passed": 1,
                    "latest_completed_at": iso(start - 1200),
                },
            )
            self.assertEqual(state["prs"]["7"]["settle_expires_at"], "")

            # CI workflow reruns and passes -> total stays 2, failed drops to 0, settle starts.
            runs.append(
                {
                    "id": 12,
                    "name": "test",
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": iso(start - 200),
                    "completed_at": iso(start - 100),
                    "check_suite": {"id": 5003},
                }
            )
            wf_runs.append({"id": 903, "name": "CI", "workflow_id": 101, "check_suite_id": 5003})
            phase["step"] = 2
            reason2, changes2 = self.cli._watch_poll_once(
                state,
                repo_root=self.repo,
                cfg={"settle_seconds": 300},
                remote=self.remote,
                gh_cli="gh",
                only_prs=set(),
            )
            self.assertEqual(reason2, "changed")
            self.assertEqual([c["kind"] for c in changes2], ["checks_finished"])
            self.assertEqual(
                state["prs"]["7"]["checks"],
                {
                    "total": 2,
                    "pending": 0,
                    "failed": 0,
                    "passed": 2,
                    "latest_completed_at": iso(start - 100),
                },
            )
            self.assertEqual(state["prs"]["7"]["settle_expires_at"], iso(start + 200))

    def test_ci_failure_ingest_keeps_two_workflows_with_same_job_name_apart(self) -> None:
        gh_node = {
            "number": 7,
            "title": "feat: app (#45)",
            "headRefName": "feat/45-app",
            "headRefOid": self.head,
            "labels": [{"name": "area:cli"}],
            "files": [{"path": "skills/coordinator/scripts/coord_cli.py"}],
            "statusCheckRollup": [
                {
                    "name": "test",
                    "workflowName": "CI",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-11-07T11:00:00Z",
                    "completedAt": "2026-11-07T11:01:00Z",
                    "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/701/job/1",
                },
                {
                    "name": "test",
                    "workflowName": "Docs",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-11-07T11:02:00Z",
                    "completedAt": "2026-11-07T11:03:00Z",
                    "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/702/job/2",
                },
            ],
        }
        real_run = subprocess.run

        def wrapped_run(cmd: list[str], *args: Any, **kwargs: Any) -> Any:
            if cmd and Path(cmd[0]).name == "gh" and len(cmd) >= 3:
                if cmd[1:3] == ["pr", "view"]:
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps(gh_node), stderr=""
                    )
                if cmd[1:3] == ["run", "view"]:
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout="Process completed with exit code 1.", stderr=""
                    )
            return real_run(cmd, *args, **kwargs)

        with mock.patch.object(self.cli.subprocess, "run", side_effect=wrapped_run):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "record-ci-failure", "--pr", "7", "--json"],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(
            [(r["workflow"], r["check_name"]) for r in payload["recorded"]],
            [("CI", "test")],
        )


if __name__ == "__main__":
    unittest.main()
