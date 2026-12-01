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

"""Behavioral tests for `auto_merge` defaulting to false across init, info, prs, and backlog."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    check_run,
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


class AutoMergeDefaultTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _new_repo(self) -> tuple[Path, str]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        head = commit_file(repo, "src/feature.py", "def run() -> int:\n    return 1\n", "feat: add")
        record_gate_pass(repo, head, issue=21)
        return repo, head

    def _ready_prs(self, head: str) -> list[dict[str, Any]]:
        short = head[:7]
        ctx = check_run("unit-tests")
        approved_pr = pr_node(
            101,
            head,
            is_draft=False,
            files=["src/approved.py"],
            contexts=[ctx],
            comments=[review_comment(LGTM.format(sha=short), at="2026-11-07T11:06:00Z", db_id=1)],
            extra={"reviewDecision": "APPROVED"},
        )
        solo_pr = pr_node(
            102,
            head,
            is_draft=False,
            files=["src/solo.py"],
            contexts=[ctx],
            comments=[review_comment(LGTM.format(sha=short), at="2026-11-07T11:06:00Z", db_id=2)],
            extra={"reviewDecision": None},
        )
        bot_pr = pr_node(
            103,
            head,
            is_draft=False,
            author="dependabot[bot]",
            branch="dependabot/pip/urllib3-2.2.3",
            title="Bump urllib3 from 2.2.2 to 2.2.3",
            files=["requirements.txt"],
            contexts=[ctx],
            extra={
                "author": {"__typename": "Bot", "login": "dependabot[bot]"},
                "reviewDecision": None,
            },
        )
        return [approved_pr, solo_pr, bot_pr]

    def _record_bot_approved(self, repo: Path, head: str, pr_num: int = 103) -> None:
        code, _, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(repo),
                "transition",
                "--issue",
                str(pr_num),
                "--pr",
                str(pr_num),
                "--event",
                "BOT_PR_APPROVED",
                "--head",
                head[:7],
                "--agent",
                "coordinator",
            ],
        )
        self.assertEqual(code, 0, err)

    def _run_info(self, repo: Path) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _run_prs(self, repo: Path, nodes: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
        fixed_now = self.cli.parse_iso_timestamp("2026-11-07T12:00:00Z")
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli, "_utc_now", return_value=fixed_now),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(repo),
                    "prs",
                    "--no-fetch",
                    "--no-cache",
                    "--no-auto-record-ci",
                    "--json",
                ],
            )
        self.assertEqual(code, 0, err)
        return {row["number"]: row for row in json.loads(out)}

    def _run_backlog(self, repo: Path, nodes: list[dict[str, Any]]) -> dict[str, Any]:
        fixed_now = self.cli.parse_iso_timestamp("2026-11-07T12:00:00Z")
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(
                self.cli, "_fetch_open_issues_via_rest_with_meta", return_value=([], True)
            ),
            mock.patch.object(self.cli, "_utc_now", return_value=fixed_now),
        ):
            code, out, err = run_cli(self.cli, ["--repo-dir", str(repo), "backlog", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_ac1_init_writes_auto_merge_false(self) -> None:
        repo, _ = self._new_repo()
        code, _, err = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
        self.assertEqual(code, 0, err)

        cfg_path = repo / ".agents" / "coordinator" / "coordinator.json"
        cfg_data = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertIs(cfg_data["auto_merge"], False)
        self.assertIs(self.cli.DEFAULT_CONFIG["auto_merge"], False)

        info = self._run_info(repo)
        self.assertIs(info["auto_merge"], False)

    def test_ac2_omitted_auto_merge_defaults_false_and_holds_manual_merge(self) -> None:
        repo, head = self._new_repo()
        write_config(repo, settle_seconds=0, default_reviewers=[])
        self._record_bot_approved(repo, head, pr_num=103)

        info = self._run_info(repo)
        self.assertIs(info["auto_merge"], False)

        nodes = self._ready_prs(head)
        prs = self._run_prs(repo, nodes)
        self.assertEqual(prs[101]["next_action"], "READY_FOR_MANUAL_MERGE")
        self.assertEqual(prs[102]["next_action"], "READY_FOR_MANUAL_MERGE")
        self.assertEqual(prs[103]["next_action"], "READY_FOR_MANUAL_MERGE")

        backlog = self._run_backlog(repo, [nodes[0]])
        self.assertIn("src/approved.py", backlog["settled_review_files"])
        self.assertNotIn("src/approved.py", backlog["active_edit_files"])

    def test_ac3_explicit_auto_merge_true_in_project_or_local_config(self) -> None:
        repo, head = self._new_repo()
        self._record_bot_approved(repo, head, pr_num=103)
        nodes = self._ready_prs(head)

        # Opt-in in committed coordinator.json restores READY_TO_MERGE / bot auto-merge.
        write_config(repo, settle_seconds=0, default_reviewers=[], auto_merge=True)
        self.assertIs(self._run_info(repo)["auto_merge"], True)
        prs = self._run_prs(repo, nodes)
        self.assertEqual(prs[101]["next_action"], "READY_TO_MERGE")
        self.assertEqual(prs[102]["next_action"], "READY_TO_MERGE")
        self.assertEqual(prs[103]["next_action"], "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE")
        backlog = self._run_backlog(repo, [nodes[0]])
        self.assertNotIn("src/approved.py", backlog["settled_review_files"])
        self.assertIn("src/approved.py", backlog["active_edit_files"])

        # Opt-in in coordinator.local.json overrides omitted or false project setting.
        write_config(repo, settle_seconds=0, default_reviewers=[], auto_merge=False)
        local_cfg = repo / ".agents" / "coordinator" / "coordinator.local.json"
        local_cfg.write_text(json.dumps({"auto_merge": True}), encoding="utf-8")
        self.assertIs(self._run_info(repo)["auto_merge"], True)
        prs_local = self._run_prs(repo, nodes)
        self.assertEqual(prs_local[101]["next_action"], "READY_TO_MERGE")
        self.assertEqual(prs_local[102]["next_action"], "READY_TO_MERGE")
        self.assertEqual(prs_local[103]["next_action"], "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE")

        # Explicit false in coordinator.local.json overrides true in coordinator.json.
        write_config(repo, settle_seconds=0, default_reviewers=[], auto_merge=True)
        local_cfg.write_text(json.dumps({"auto_merge": False}), encoding="utf-8")
        self.assertIs(self._run_info(repo)["auto_merge"], False)
        prs_local_off = self._run_prs(repo, nodes)
        self.assertEqual(prs_local_off[101]["next_action"], "READY_FOR_MANUAL_MERGE")
        self.assertEqual(prs_local_off[102]["next_action"], "READY_FOR_MANUAL_MERGE")
        self.assertEqual(prs_local_off[103]["next_action"], "READY_FOR_MANUAL_MERGE")


if __name__ == "__main__":
    unittest.main()
