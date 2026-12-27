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

"""Tests for Issue #2: risk band evaluation, persistence, reading guide, and Scorecard."""

from __future__ import annotations

import json
import re
import shutil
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

LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
CHANGES_TMPL = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: {origin}\n\n**Blocking Issues**\n- {issue_line}\n"
)


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "\n".join(json.dumps(r) for r in rows) + ("\n" if rows else ""),
        encoding="utf-8",
    )


def _write_board_ledger(
    repo: Path,
    rows: list[dict[str, Any]],
    *,
    repo_slug: str = "acme-org/widget-api",
) -> None:
    ledger = repo / ".agents" / "coordinator" / "runtime" / "board_ledger.jsonl"
    ledger.parent.mkdir(parents=True, exist_ok=True)
    header = {
        "ledgerFormat": 2,
        "rows": len(rows),
        "legacyImportedSlugs": [],
        "daemonTokensBySlug": {repo_slug: {"coordinator": {}, "prMgr": {}}},
    }
    lines = [json.dumps(header), *(json.dumps(r) for r in rows)]
    ledger.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _write_members(
    repo: Path,
    *,
    issue: int,
    dev_model: str = "claude-sonnet-4-6",
    adv_model: str = "gemini-2.5-pro",
) -> None:
    members_path = repo / ".agents" / "coordinator" / "runtime" / "members.json"
    members_path.parent.mkdir(parents=True, exist_ok=True)
    members_path.write_text(
        json.dumps(
            {
                "title": "Local Board",
                "members": {
                    f"dev-{issue}": {"role": "dev", "model": dev_model, "killed": False},
                    f"adv-rev-{issue}": {"role": "adv-rev", "model": adv_model, "killed": False},
                },
            }
        ),
        encoding="utf-8",
    )


def _setup_low_risk_repo(
    repo: Path,
    *,
    issue: int = 1,
    source_lines: int = 40,
    dev_model: str = "claude-sonnet-4-6",
    adv_model: str = "gemini-2.5-pro",
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    body = "\n".join(f"x_{i} = {i}" for i in range(max(1, source_lines))) + "\n"
    head = commit_file(repo, "src/feature.py", body, "feat: small change")
    _write_members(repo, issue=issue, dev_model=dev_model, adv_model=adv_model)
    record_gate_pass(repo, head, issue=issue)
    files = [
        {
            "filename": "src/feature.py",
            "additions": source_lines,
            "deletions": 0,
            "status": "added",
        }
    ]
    comments = [
        {
            "id": 100,
            "authorAssociation": "OWNER",
            "author_association": "OWNER",
            "author": {"login": "adv-bot"},
            "user": {"login": "adv-bot"},
            "created_at": "2026-11-07T11:10:00Z",
            "body": LGTM_TMPL.format(k=1, sha=head[:7]),
        }
    ]
    return head, files, comments


def _extract_risk_band_doc_section(markdown: str) -> str:
    lines = markdown.splitlines()
    for idx, line in enumerate(lines):
        m = re.match(r"^(#{1,6})\s+.*risk\s+band", line, re.IGNORECASE)
        if not m:
            continue
        level = len(m.group(1))
        end = len(lines)
        for j in range(idx + 1, len(lines)):
            hm = re.match(r"^(#{1,6})\s+", lines[j])
            if hm and len(hm.group(1)) <= level:
                end = j
                break
        return "\n".join(lines[idx:end])
    return ""


class RiskBandEvaluationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])
        git(self.repo, "checkout", "-q", "-b", "feat/1-risk-band")

    def _eval(
        self,
        *,
        pr_num: int = 41,
        issue_num: int | None = 1,
        head_oid: str = "",
        source_lines: int | None = 40,
        sensitive_paths_matched: list[str] | None = None,
        changed_files: list[str] | None = None,
        changes_after_approval: dict[str, Any] | None = None,
        comments: list[dict[str, Any]] | None = None,
        diff_readable: bool = True,
        approval_readable: bool = True,
        pr_area_labels: list[str] | None = None,
        pr_title: str = "feat: small change",
    ) -> dict[str, Any]:
        return self.cli.evaluate_risk_band(
            self.repo,
            repo_slug="acme-org/widget-api",
            pr_num=pr_num,
            issue_num=issue_num,
            head_oid=head_oid,
            source_lines=source_lines,
            sensitive_paths_matched=sensitive_paths_matched or [],
            changed_files=changed_files or ["src/feature.py"],
            changes_after_approval=changes_after_approval
            or {"status": "unchanged", "approved_oid": head_oid[:7], "files": []},
            comments=comments or [],
            diff_readable=diff_readable,
            approval_readable=approval_readable,
            pr_area_labels=pr_area_labels or [],
            pr_title=pr_title,
        )

    def test_ac1_low_risk_baseline_and_plain_english_reasons(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=40)
        res = self._eval(head_oid=head, source_lines=40, comments=comments)
        self.assertEqual(res["band"], "Low")
        self.assertEqual(res["missing_inputs"], [])
        self.assertEqual(res["high_triggers"], [])
        self.assertEqual(res["medium_triggers"], [])
        self.assertTrue(res["reasons"], "Low band must still explain its reasons")
        joined = " ".join(res["reasons"]).lower()
        self.assertIn("40 source lines", joined)

    def test_ac1_high_direct_triggers_each_fire_individually(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=40)
        rt = self.repo / ".agents" / "coordinator" / "runtime"

        # 1. Source lines > 500 (boundary 501 vs 500)
        at_500 = self._eval(head_oid=head, source_lines=500, comments=comments)
        self.assertEqual(at_500["band"], "Medium")
        self.assertIn("source_lines_200_to_500", at_500["medium_triggers"])
        at_501 = self._eval(head_oid=head, source_lines=501, comments=comments)
        self.assertEqual(at_501["band"], "High")
        self.assertIn("source_lines_gt_500", at_501["high_triggers"])
        self.assertTrue(
            any("501" in r and "500" in r for r in at_501["reasons"]),
            at_501["reasons"],
        )

        # 2a. Non-merge commits added after last adversarial approval
        after_commits = self._eval(
            head_oid=head,
            source_lines=20,
            changes_after_approval={
                "status": "changed",
                "approved_oid": "0000001",
                "files": [{"path": "src/feature.py", "additions": 2, "deletions": 0, "lines": 2}],
            },
            comments=comments,
        )
        self.assertEqual(after_commits["band"], "High")
        self.assertIn("changes_after_approval", after_commits["high_triggers"])
        self.assertTrue(
            any("after" in r.lower() and "approval" in r.lower() for r in after_commits["reasons"]),
            after_commits["reasons"],
        )

        # 2b. Pure main merge after approval does NOT trigger High
        pure_merge = self._eval(
            head_oid=head,
            source_lines=20,
            changes_after_approval={
                "status": "pure_main_merge",
                "approved_oid": "0000001",
                "files": [],
            },
            comments=comments,
        )
        self.assertEqual(pure_merge["band"], "Low")
        self.assertEqual(pure_merge["high_triggers"], [])

        # 2c. No adversarial approval on record (forced Ready)
        no_approval = self._eval(
            head_oid=head,
            source_lines=20,
            changes_after_approval={"status": "no_approval", "approved_oid": None, "files": []},
            comments=[],
        )
        self.assertEqual(no_approval["band"], "High")
        self.assertIn("no_adv_approval", no_approval["high_triggers"])
        self.assertTrue(
            any("no adversarial approval" in r.lower() for r in no_approval["reasons"]),
            no_approval["reasons"],
        )

        # 3a. Post-Ready bounce negatives and pr: null handling
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 1,
                    "ts": "2026-11-07T11:15:00Z",
                    "issue": 99,
                    "pr": 999,
                    "event": "BOUNCE",
                    "origin": "CODE_BUG",
                    "reason": "Bounce on another ticket in src/other.py.",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-07T11:16:00Z",
                    "issue": 1,
                    "pr": 41,
                    "event": "ADV_CHANGES_NEEDED",
                    "round": 1,
                    "origin": "CODE_BUG",
                    "reason": "Draft review comment on src/feature.py.",
                },
            ],
        )
        unrelated_bounce = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(unrelated_bounce["band"], "Low")
        self.assertNotIn("post_ready_bounce", unrelated_bounce["high_triggers"])

        # Post-Ready bounce >= 1 (with pr: null matching issue 1)
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 1,
                    "ts": "2026-11-07T11:20:00Z",
                    "issue": 1,
                    "pr": None,
                    "event": "BOUNCE",
                    "origin": "CODE_BUG",
                    "reason": "Human asked for error check on src/feature.py.",
                }
            ],
        )
        bounced = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(bounced["band"], "High")
        self.assertIn("post_ready_bounce", bounced["high_triggers"])
        self.assertTrue(
            any("bounce" in r.lower() for r in bounced["reasons"]),
            bounced["reasons"],
        )
        (rt / "transitions.jsonl").unlink()

        # 3b. Adversarial review rounds >= 3
        c1_body = CHANGES_TMPL.format(
            k=1, sha="0000001", origin="CODE_BUG", issue_line="Fix A in src/feature.py"
        )
        c2_body = CHANGES_TMPL.format(
            k=2, sha="0000002", origin="WEAK_TESTS", issue_line="Fix B in tests/test_feature.py"
        )
        comments_3 = [
            {
                "id": 1,
                "authorAssociation": "OWNER",
                "author": {"login": "adv"},
                "created_at": "2026-11-07T11:01:00Z",
                "body": c1_body,
            },
            {
                "id": 2,
                "authorAssociation": "OWNER",
                "author": {"login": "adv"},
                "created_at": "2026-11-07T11:02:00Z",
                "body": c2_body,
            },
            {
                "id": 3,
                "authorAssociation": "OWNER",
                "author": {"login": "adv"},
                "created_at": "2026-11-07T11:03:00Z",
                "body": LGTM_TMPL.format(k=3, sha=head[:7]),
            },
        ]
        rounds_3 = self._eval(head_oid=head, source_lines=20, comments=comments_3)
        self.assertEqual(rounds_3["band"], "High")
        self.assertIn("adv_rounds_gte_3", rounds_3["high_triggers"])
        self.assertTrue(
            any("3" in r and "round" in r.lower() for r in rounds_3["reasons"]),
            rounds_3["reasons"],
        )

    def test_ac1_ac3_medium_triggers_boundaries_and_two_medium_promotion(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=40)
        rt = self.repo / ".agents" / "coordinator" / "runtime"

        # 1. Sensitive path alone -> Medium (never Low); + another Medium -> High
        sens_alone = self._eval(
            head_oid=head,
            source_lines=10,
            sensitive_paths_matched=["src/auth/login.py"],
            changed_files=["src/auth/login.py"],
            comments=comments,
        )
        self.assertEqual(sens_alone["band"], "Medium")
        self.assertIn("sensitive_path", sens_alone["medium_triggers"])
        self.assertTrue(
            any("sensitive" in r.lower() for r in sens_alone["reasons"]),
            sens_alone["reasons"],
        )

        sens_plus_size = self._eval(
            head_oid=head,
            source_lines=200,
            sensitive_paths_matched=["src/auth/login.py"],
            changed_files=["src/auth/login.py"],
            comments=comments,
        )
        self.assertEqual(sens_plus_size["band"], "High")
        self.assertIn("sensitive_with_other_medium", sens_plus_size["high_triggers"])

        # 2. Source lines 200-500 inclusive (199 -> Low, 200 -> Medium, 500 -> Medium)
        self.assertEqual(
            self._eval(head_oid=head, source_lines=199, comments=comments)["band"], "Low"
        )
        at_200 = self._eval(head_oid=head, source_lines=200, comments=comments)
        self.assertEqual(at_200["band"], "Medium")
        self.assertIn("source_lines_200_to_500", at_200["medium_triggers"])
        self.assertTrue(
            any("200" in r and "source" in r.lower() for r in at_200["reasons"]),
            at_200["reasons"],
        )
        at_500 = self._eval(head_oid=head, source_lines=500, comments=comments)
        self.assertEqual(at_500["band"], "Medium")
        self.assertIn("source_lines_200_to_500", at_500["medium_triggers"])

        # 3a. Same coarse model family via members.json (gemini-2.5-pro vs gemini-2.5-flash)
        _write_members(
            self.repo,
            issue=1,
            dev_model="gemini-2.5-pro",
            adv_model="gemini-2.5-flash",
        )
        same_members = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(same_members["band"], "Medium")
        self.assertIn("same_model_family", same_members["medium_triggers"])
        self.assertTrue(
            any(
                "same model family" in r.lower() and "gemini" in r.lower()
                for r in same_members["reasons"]
            ),
            same_members["reasons"],
        )

        # 3b. Same coarse family via board_ledger.jsonl (Gemini Pro vs Flash; no members.json)
        (rt / "members.json").unlink()
        _write_board_ledger(
            self.repo,
            [
                {
                    "key": "acme-org/widget-api#1",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 1,
                    "prNumber": 41,
                    "gate": 4,
                    "merged": False,
                    "devFamily": "Gemini Pro",
                    "advFamily": "Gemini Flash",
                }
            ],
        )
        same_ledger = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(same_ledger["band"], "Medium")
        self.assertIn("same_model_family", same_ledger["medium_triggers"])
        (rt / "board_ledger.jsonl").unlink()
        _write_members(
            self.repo,
            issue=1,
            dev_model="claude-sonnet-4-6",
            adv_model="gemini-2.5-pro",
        )

        # 4. Adversarial review rounds == 2
        c1_body = CHANGES_TMPL.format(
            k=1, sha="0000001", origin="CODE_BUG", issue_line="Fix A in src/feature.py"
        )
        comments_2 = [
            {
                "id": 1,
                "authorAssociation": "OWNER",
                "author": {"login": "adv"},
                "created_at": "2026-11-07T11:01:00Z",
                "body": c1_body,
            },
            {
                "id": 2,
                "authorAssociation": "OWNER",
                "author": {"login": "adv"},
                "created_at": "2026-11-07T11:02:00Z",
                "body": LGTM_TMPL.format(k=2, sha=head[:7]),
            },
        ]
        rounds_2 = self._eval(head_oid=head, source_lines=20, comments=comments_2)
        self.assertEqual(rounds_2["band"], "Medium")
        self.assertIn("adv_rounds_eq_2", rounds_2["medium_triggers"])
        self.assertTrue(
            any("2" in r and "round" in r.lower() for r in rounds_2["reasons"]),
            rounds_2["reasons"],
        )

        # Two Medium triggers without sensitive_paths -> promotes to High
        two_med = self._eval(head_oid=head, source_lines=250, comments=comments_2)
        self.assertEqual(two_med["band"], "High")
        self.assertIn("multiple_medium_triggers", two_med["high_triggers"])

    def test_ac1_ac4_area_escape_history_threshold_and_thin_history_note(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=20)
        rt = self.repo / ".agents" / "coordinator" / "runtime"

        def _area_rows(count: int) -> list[dict[str, Any]]:
            return [
                {
                    "key": f"acme-org/widget-api#{100 + i}",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 100 + i,
                    "prNumber": 200 + i,
                    "area": "area:frontend",
                    "areas": ["area:frontend"],
                    "gate": 6,
                    "merged": True,
                    "changedFiles": ["web/app.js"],
                }
                for i in range(count)
            ]

        def _escape_rows(count: int) -> list[dict[str, Any]]:
            return [
                {
                    "repo_slug": "acme-org/widget-api",
                    "pr": 200 + i,
                    "issue": 100 + i,
                    "classification": "escape",
                    "reviewer_comments": [{"body": "Fix layout"}],
                }
                for i in range(count)
            ]

        # 9 merged PRs in area:frontend with 2 escapes (22%) -> <10 PRs => Low + note
        _write_board_ledger(self.repo, _area_rows(9))
        _write_jsonl(rt / "human_escapes.jsonl", _escape_rows(2))
        thin = self._eval(
            head_oid=head,
            source_lines=20,
            changed_files=["web/app.js"],
            pr_area_labels=["area:frontend"],
            comments=comments,
        )
        self.assertEqual(thin["band"], "Low")
        self.assertTrue(any("9/10" in r for r in thin["reasons"]), thin["reasons"])

        # 10 merged PRs with 1 escape + 1 not_escape (10% < 15%) -> Low
        _write_board_ledger(self.repo, _area_rows(10))
        _write_jsonl(
            rt / "human_escapes.jsonl",
            [
                *_escape_rows(1),
                {
                    "repo_slug": "acme-org/widget-api",
                    "pr": 205,
                    "issue": 105,
                    "classification": "not_escape",
                    "reviewer_comments": [],
                },
            ],
        )
        below_15 = self._eval(
            head_oid=head,
            source_lines=20,
            changed_files=["web/app.js"],
            pr_area_labels=["area:frontend"],
            comments=comments,
        )
        self.assertEqual(below_15["band"], "Low")
        self.assertNotIn("area_escape_rate", below_15["medium_triggers"])

        # Exact >= 10 merged PRs boundary: 10 merged PRs with 2 escapes (20% >= 15%) -> Medium
        _write_jsonl(rt / "human_escapes.jsonl", _escape_rows(2))
        at_10_prs = self._eval(
            head_oid=head,
            source_lines=20,
            changed_files=["web/app.js"],
            pr_area_labels=["area:frontend"],
            comments=comments,
        )
        self.assertEqual(at_10_prs["band"], "Medium")
        self.assertIn("area_escape_rate", at_10_prs["medium_triggers"])
        self.assertTrue(
            any("20%" in r and "2/10" in r for r in at_10_prs["reasons"]),
            at_10_prs["reasons"],
        )

        # 20 merged PRs with 3 escapes (exact 15% >= 15%) + 1 not_escape -> Medium
        _write_board_ledger(self.repo, _area_rows(20))
        _write_jsonl(
            rt / "human_escapes.jsonl",
            [
                *_escape_rows(3),
                {
                    "repo_slug": "acme-org/widget-api",
                    "pr": 215,
                    "issue": 115,
                    "classification": "not_escape",
                    "reviewer_comments": [],
                },
            ],
        )
        at_15 = self._eval(
            head_oid=head,
            source_lines=20,
            changed_files=["web/app.js"],
            pr_area_labels=["area:frontend"],
            comments=comments,
        )
        self.assertEqual(at_15["band"], "Medium")
        self.assertIn("area_escape_rate", at_15["medium_triggers"])
        self.assertTrue(
            any("15%" in r and "3/20" in r for r in at_15["reasons"]),
            at_15["reasons"],
        )

    def test_ac1_repeat_finding_card_file_and_scoped_gate_triggers(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=20)
        rt = self.repo / ".agents" / "coordinator" / "runtime"

        # Active repeat-finding card on Scorecard (2 PRs sharing src/feature.py + WEAK_TESTS)
        _write_board_ledger(
            self.repo,
            [
                {
                    "key": "acme-org/widget-api#50",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 50,
                    "prNumber": 150,
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "bounceOrigins": ["WEAK_TESTS"],
                    "changedFiles": ["src/feature.py"],
                },
                {
                    "key": "acme-org/widget-api#51",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 51,
                    "prNumber": 151,
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "bounceOrigins": ["WEAK_TESTS"],
                    "changedFiles": ["src/feature.py"],
                },
            ],
        )
        hit_card = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(hit_card["band"], "Medium")
        self.assertIn("repeat_finding_file", hit_card["medium_triggers"])
        self.assertTrue(
            any("repeat-finding" in r.lower() for r in hit_card["reasons"]),
            hit_card["reasons"],
        )

        # Once promoted in operator_state.json, card is no longer active -> Low
        (rt / "operator_state.json").write_text(
            json.dumps({"promotedPitfalls": {"area:api::WEAK_TESTS::pr:150": True}}),
            encoding="utf-8",
        )
        cleared_card = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(cleared_card["band"], "Low")

        # Scoped gate pattern non-empty in gate_receipts.jsonl -> Medium
        _write_jsonl(
            rt / "gate_receipts.jsonl",
            [
                {
                    "ts": "2026-11-07T11:06:00Z",
                    "issue": 1,
                    "head_oid": head,
                    "passed": True,
                    "scoped_gate_pattern": "src/**",
                }
            ],
        )
        scoped = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(scoped["band"], "Medium")
        self.assertIn("scoped_gate", scoped["medium_triggers"])
        self.assertTrue(
            any("scoped gate" in r.lower() for r in scoped["reasons"]),
            scoped["reasons"],
        )

    def test_ac3_ac4_missing_inputs_tiers_and_sensitive_floor(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=20)
        rt = self.repo / ".agents" / "coordinator" / "runtime"

        # Tier 1: Core diff stats unreadable -> Unknown
        unk_diff = self._eval(
            head_oid=head, source_lines=None, diff_readable=False, comments=comments
        )
        self.assertEqual(unk_diff["band"], "Unknown")
        self.assertIn("diff_stats", unk_diff["missing_inputs"])

        # Tier 1: Core adversarial approval unreadable -> Unknown
        unk_app = self._eval(head_oid=head, source_lines=20, approval_readable=False, comments=[])
        self.assertEqual(unk_app["band"], "Unknown")
        self.assertIn("adv_approval_status", unk_app["missing_inputs"])

        # Tier 2: Missing model-family pairing + missing gate receipt -> floor at Medium (NOT High!)
        (rt / "members.json").unlink()
        (rt / "gate_receipts.jsonl").unlink()
        missing_verif = self._eval(head_oid=head, source_lines=20, comments=comments)
        self.assertEqual(missing_verif["band"], "Medium")
        self.assertIn("model_family_pairing", missing_verif["missing_inputs"])
        self.assertIn("local_gate_receipt", missing_verif["missing_inputs"])

        # Sensitive path + missing receipt -> stays Medium (missing input does not escalate)
        sens_missing = self._eval(
            head_oid=head,
            source_lines=20,
            sensitive_paths_matched=["src/auth/login.py"],
            changed_files=["src/auth/login.py"],
            comments=comments,
        )
        self.assertEqual(sens_missing["band"], "Medium")
        self.assertIn("local_gate_receipt", sens_missing["missing_inputs"])


class RiskBandCliPersistenceAndIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])
        git(self.repo, "checkout", "-q", "-b", "feat/1-risk-band")

    def test_ac1_ac2_ac4_reading_guide_source_only_count_top_placement_and_core_unknown(
        self,
    ) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=20)
        # Include large test & generated files + 20 source lines -> must stay Low!
        mixed_files = [
            {"filename": "src/feature.py", "additions": 20, "deletions": 0, "status": "added"},
            {
                "filename": "tests/test_feature.py",
                "additions": 600,
                "deletions": 0,
                "status": "added",
            },
            {
                "filename": "web/bundle.min.js",
                "additions": 300,
                "deletions": 0,
                "status": "added",
            },
        ]
        pr_meta = {
            "number": 41,
            "title": "feat: small change (#1)",
            "body": "Closes #1",
            "draft": True,
            "head": {"sha": head, "ref": "feat/1-risk-band"},
            "base": {"ref": "main"},
        }

        def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta
            if "/pulls/41/files" in endpoint:
                return mixed_files if "page=1" in endpoint else []
            if "/issues/41/comments" in endpoint:
                return comments if "page=1" in endpoint else []
            if "/issues/1" in endpoint:
                return {"number": 1, "body": "Body", "labels": []}
            if endpoint == "user":
                return {"login": "leaddev"}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "41", "--json"],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["risk_band"]["band"], "Low")
        self.assertTrue(
            any("20 source lines" in r for r in payload["risk_band"]["reasons"]),
            payload["risk_band"]["reasons"],
        )
        md = payload["markdown"]
        first_sub = md.index("\n### ")
        top_section = md[md.index("## Reviewer Reading Guide") : first_sub]
        self.assertIn("Low", top_section)
        self.assertIn("20 source lines", top_section)

        # Draft reading-guide preview without --record must NOT write risk_bands.jsonl
        rb_path = self.repo / ".agents" / "coordinator" / "runtime" / "risk_bands.jsonl"
        self.assertFalse(rb_path.exists())

        # Large lockfile (+800 lines) does not inflate >500 source lines -> Medium, not High
        lock_files = [
            {"filename": "src/feature.py", "additions": 20, "deletions": 0, "status": "added"},
            {
                "filename": "package-lock.json",
                "additions": 800,
                "deletions": 0,
                "status": "modified",
            },
        ]

        def lock_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta
            if "/pulls/41/files" in endpoint:
                return lock_files if "page=1" in endpoint else []
            if "/issues/41/comments" in endpoint:
                return comments if "page=1" in endpoint else []
            if "/issues/1" in endpoint:
                return {"number": 1, "body": "", "labels": []}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=lock_rest):
            code_l, out_l, err_l = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "41", "--json"],
            )
        self.assertEqual(code_l, 0, err_l)
        lock_payload = json.loads(out_l)
        self.assertEqual(lock_payload["size_breakdown"]["source"]["lines"], 20)
        self.assertEqual(lock_payload["risk_band"]["band"], "Medium")
        self.assertEqual(lock_payload["risk_band"]["medium_triggers"], ["sensitive_path"])

        # Banner escapes untrusted HTML/Markdown/@mentions/links in paths
        banner = self.cli.format_risk_band_banner(
            {
                "band": "Medium",
                "reasons": [
                    "Touches sensitive path(s): auth/<img src=x>[evil](https://evil.test) @admin."
                ],
            }
        )
        self.assertNotIn("<img", banner)
        self.assertNotIn("https://", banner)
        self.assertNotIn("@admin", banner)
        self.assertIn("&lt;img", banner)

        # Core failure on /pulls/41/files -> reading-guide --json returns band: Unknown
        def failing_files_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta
            if "/pulls/41/files" in endpoint:
                raise RuntimeError("API 502 on files")
            if "/issues/41/comments" in endpoint:
                return comments if "page=1" in endpoint else []
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=failing_files_rest):
            code_u, out_u, err_u = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "41", "--json"],
            )
        self.assertEqual(code_u, 0, err_u)
        unk_payload = json.loads(out_u)
        self.assertEqual(unk_payload["risk_band"]["band"], "Unknown")
        self.assertIn("diff_stats", unk_payload["risk_band"]["missing_inputs"])
        unk_md = unk_payload["markdown"]
        unk_top = unk_md[unk_md.index("## Reviewer Reading Guide") : unk_md.index("\n### ")]
        self.assertIn("Unknown", unk_top)
        self.assertIn("diff stats", unk_top.lower())

    def test_ac5_ac7_promote_ready_persists_initial_and_never_blocks_high_or_unknown(
        self,
    ) -> None:
        # > 500 source lines -> High risk band; default_reviewers=["alice"] verifies AC7
        head1, files1, comments1 = _setup_low_risk_repo(self.repo, source_lines=520)
        node1 = pr_node(
            41,
            head1,
            is_draft=True,
            branch="feat/1-risk-band",
            files=["src/feature.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head1[:7]), at="2026-11-07T11:10:00Z")
            ],
        )
        pr_meta1 = {
            "number": 41,
            "title": "feat: large change (#1)",
            "body": "Closes #1",
            "draft": False,
            "head": {"sha": head1, "ref": "feat/1-risk-band"},
            "base": {"ref": "main"},
        }
        posted_bodies: list[str] = []
        gh_calls: list[list[str]] = []

        def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta1
            if "/pulls/41/files" in endpoint:
                return files1 if "page=1" in endpoint else []
            if "/issues/41/comments" in endpoint:
                return comments1 if "page=1" in endpoint else []
            if "/issues/1" in endpoint:
                return {"number": 1, "body": "", "labels": []}
            if endpoint == "user":
                return {"login": "leaddev"}
            return []

        def fake_gh(_gh_cli: str, gh_args: list[str]) -> str:
            gh_calls.append(list(gh_args))
            if gh_args[:2] == ["pr", "ready"]:
                return ""
            if gh_args[0] == "api":
                for arg in gh_args:
                    if arg.startswith("body="):
                        posted_bodies.append(arg[5:])
                return json.dumps({"id": 777})
            return ""

        # dry_run=True -> must NOT persist risk_bands.jsonl
        write_config(self.repo, settle_seconds=0, default_reviewers=["alice"], dry_run=True)
        with (
            mock.patch.object(self.cli, "_git_fetch_origin"),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node1], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_dry, out_dry, _ = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "promote-ready", "--pr", "41", "--json"],
            )
        self.assertEqual(code_dry, 0)
        self.assertTrue(json.loads(out_dry)["would_promote"])
        rb_path = self.repo / ".agents" / "coordinator" / "runtime" / "risk_bands.jsonl"
        self.assertFalse(rb_path.exists())

        # Real promote-ready with High risk band -> succeeds, requests alice, persists initial
        write_config(self.repo, settle_seconds=0, default_reviewers=["alice"], dry_run=False)
        with (
            mock.patch.object(self.cli, "_git_fetch_origin"),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node1], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_pr, out_pr, err_pr = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "41",
                    "--request-reviewers",
                    "--json",
                ],
            )
        self.assertEqual(code_pr, 0, err_pr)
        pr_res = json.loads(out_pr)
        self.assertTrue(pr_res["promoted"])
        self.assertEqual(pr_res["reviewers_requested"], ["alice"])
        self.assertTrue(
            any(
                c[:2] == ["pr", "edit"] and "--add-reviewer" in c and "alice" in c for c in gh_calls
            ),
            gh_calls,
        )
        self.assertTrue(posted_bodies)
        first_top = posted_bodies[0][: posted_bodies[0].index("\n### ")]
        self.assertIn("High", first_top)
        self.assertIn("520", first_top)

        self.assertTrue(rb_path.is_file())
        rows = [
            json.loads(ln) for ln in rb_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["band"], "High")
        self.assertEqual(rows[0]["head_oid"], head1)
        self.assertTrue(rows[0]["is_initial_ready"])

        # Post-Ready bounce path: PR returns to draft and promotes again on head2
        head2 = commit_file(self.repo, "src/feature.py", "x = 1\n", "fix: shrink PR after bounce")
        node2 = pr_node(
            41,
            head2,
            is_draft=True,
            branch="feat/1-risk-band",
            files=["src/feature.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=2, sha=head2[:7]), at="2026-11-07T12:00:00Z")
            ],
        )
        pr_meta2 = {**pr_meta1, "head": {"sha": head2, "ref": "feat/1-risk-band"}}
        files2 = [
            {
                "filename": "src/feature.py",
                "additions": 1,
                "deletions": 10,
                "status": "modified",
            }
        ]
        comments2 = [
            {
                "id": 200,
                "authorAssociation": "OWNER",
                "author_association": "OWNER",
                "author": {"login": "adv-bot"},
                "user": {"login": "adv-bot"},
                "created_at": "2026-11-07T12:00:00Z",
                "body": LGTM_TMPL.format(k=2, sha=head2[:7]),
            }
        ]
        record_gate_pass(self.repo, head2, issue=1)

        def fake_rest2(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta2
            if "/pulls/41/files" in endpoint:
                return files2 if "page=1" in endpoint else []
            if "/issues/41/comments" in endpoint:
                return comments2 if "page=1" in endpoint else []
            if "/issues/1" in endpoint:
                return {"number": 1, "body": "", "labels": []}
            if endpoint == "user":
                return {"login": "leaddev"}
            return []

        with (
            mock.patch.object(self.cli, "_git_fetch_origin"),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node2], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest2),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_pr2, out_pr2, err_pr2 = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "promote-ready", "--pr", "41", "--json"],
            )
        self.assertEqual(code_pr2, 0, err_pr2)
        self.assertTrue(json.loads(out_pr2)["promoted"])
        rows2 = [
            json.loads(ln) for ln in rb_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        self.assertEqual(len(rows2), 2)
        self.assertTrue(rows2[0]["is_initial_ready"])
        self.assertEqual(rows2[0]["band"], "High")
        self.assertFalse(rows2[1]["is_initial_ready"])
        self.assertEqual(rows2[1]["head_oid"], head2)
        self.assertEqual(rows2[1]["band"], "Low")
        second_top = posted_bodies[1][: posted_bodies[1].index("\n### ")]
        self.assertIn("Low", second_top)

        # Unknown band on promote-ready (PR #42 where /files raises) still promotes & adds alice
        head_u, _fu, comments_u = _setup_low_risk_repo(self.repo, issue=2, source_lines=10)
        node_u = pr_node(
            42,
            head_u,
            is_draft=True,
            branch="feat/2-unknown",
            files=["src/feature.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head_u[:7]), at="2026-11-07T12:10:00Z")
            ],
        )
        node_u["body"] = "Closes #2"
        node_u["closingIssuesReferences"] = {
            "pageInfo": {"hasNextPage": False},
            "nodes": [{"number": 2, "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []}}],
        }
        pr_meta_u = {
            "number": 42,
            "title": "feat: unknown diff (#2)",
            "body": "Closes #2",
            "draft": False,
            "head": {"sha": head_u, "ref": "feat/2-unknown"},
            "base": {"ref": "main"},
        }

        def fake_rest_unknown(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/42"):
                return pr_meta_u
            if "/pulls/42/files" in endpoint:
                raise RuntimeError("API 502 on files")
            if "/issues/42/comments" in endpoint:
                return comments_u if "page=1" in endpoint else []
            if "/issues/2" in endpoint:
                return {"number": 2, "body": "", "labels": []}
            if endpoint == "user":
                return {"login": "leaddev"}
            return []

        gh_calls.clear()
        with (
            mock.patch.object(self.cli, "_git_fetch_origin"),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node_u], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_unknown),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_unk, out_unk, err_unk = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "42",
                    "--issue",
                    "2",
                    "--request-reviewers",
                    "--json",
                ],
            )
        self.assertEqual(code_unk, 0, err_unk)
        unk_res = json.loads(out_unk)
        self.assertTrue(unk_res["promoted"])
        self.assertEqual(unk_res["reviewers_requested"], ["alice"])
        self.assertTrue(
            any(
                c[:2] == ["pr", "edit"] and "--add-reviewer" in c and "alice" in c for c in gh_calls
            ),
            gh_calls,
        )
        rows3 = [
            json.loads(ln) for ln in rb_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        pr42_rows = [r for r in rows3 if r["pr"] == 42]
        self.assertEqual(len(pr42_rows), 1)
        self.assertEqual(pr42_rows[0]["band"], "Unknown")
        self.assertTrue(pr42_rows[0]["is_initial_ready"])

    def test_ac8_coordinator_json_cannot_override_fixed_thresholds(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, source_lines=250)
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            risk_band_thresholds={"source_lines_medium": 9999, "source_lines_high": 9999},
            source_lines_high=9999,
        )
        cfg = self.cli.load_coordinator_config(self.repo)
        res = self.cli.evaluate_risk_band(
            self.repo,
            repo_slug="acme-org/widget-api",
            pr_num=41,
            issue_num=1,
            head_oid=head,
            source_lines=250,
            sensitive_paths_matched=[],
            changed_files=["src/feature.py"],
            changes_after_approval={"status": "unchanged", "approved_oid": head[:7], "files": []},
            comments=comments,
            cfg=cfg,
        )
        self.assertEqual(res["band"], "Medium")

    def test_ac6_ac8_scorecard_cli_reports_initial_band_calibration_and_docs_exist(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node not installed")
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "escape_sweep.json").write_text(
            json.dumps({"swept_at": "2026-11-28T12:00:00Z", "repo_slug": "acme-org/widget-api"}),
            encoding="utf-8",
        )
        _write_board_ledger(
            self.repo,
            [
                {
                    "key": f"acme-org/widget-api#{i}",
                    "repoSlug": "acme-org/widget-api",
                    "issue": i,
                    "prNumber": 100 + i,
                    "gate": 6,
                    "merged": True,
                    "updatedAtMs": 1_762_500_000_000 + i * 1000,
                }
                for i in (1, 2, 3)
            ],
        )
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 1,
                    "ts": "2026-11-28T10:00:00Z",
                    "issue": 1,
                    "pr": 101,
                    "event": "MERGED",
                    "agent": "pr-mgr",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-28T10:01:00Z",
                    "issue": 2,
                    "pr": 102,
                    "event": "MERGED",
                    "agent": "pr-mgr",
                },
                {
                    "seq": 3,
                    "ts": "2026-11-28T10:02:00Z",
                    "issue": 3,
                    "pr": 103,
                    "event": "MERGED",
                    "agent": "pr-mgr",
                },
            ],
        )
        _write_jsonl(
            rt / "human_escapes.jsonl",
            [
                {
                    "repo_slug": "acme-org/widget-api",
                    "pr": 101,
                    "issue": 1,
                    "classification": "escape",
                    "reviewer_comments": [{"body": "Fix bug"}],
                }
            ],
        )
        _write_jsonl(
            rt / "risk_bands.jsonl",
            [
                {
                    "pr": 101,
                    "issue": 1,
                    "repo_slug": "acme-org/widget-api",
                    "head_oid": "aaa1111",
                    "band": "Low",
                    "reasons": ["Small diff"],
                    "missing_inputs": [],
                    "ts": "2026-11-28T09:00:00Z",
                    "is_initial_ready": True,
                },
                {
                    "pr": 102,
                    "issue": 2,
                    "repo_slug": "acme-org/widget-api",
                    "head_oid": "bbb1111",
                    "band": "High",
                    "reasons": [">500 source lines"],
                    "missing_inputs": [],
                    "ts": "2026-11-28T09:05:00Z",
                    "is_initial_ready": True,
                },
            ],
        )
        code_j, out_j, err_j = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "scorecard", "--json"]
        )
        self.assertEqual(code_j, 0, err_j)
        sc = json.loads(out_j)
        rb = sc["kpis"]["riskBands"]
        self.assertEqual(rb["bands"]["Low"]["mergedPrs"], 1)
        self.assertEqual(rb["bands"]["Low"]["escapes"], 1)
        self.assertEqual(rb["bands"]["High"]["mergedPrs"], 1)
        self.assertEqual(rb["bands"]["High"]["escapes"], 0)
        self.assertEqual(rb["bands"]["noRecord"]["mergedPrs"], 1)
        self.assertTrue(rb["calibration"]["flagged"])

        code_t, out_t, err_t = run_cli(self.cli, ["--repo-dir", str(self.repo), "scorecard"])
        self.assertEqual(code_t, 0, err_t)
        self.assertIn("risk band", out_t.lower())
        self.assertRegex(out_t, r"Low 100% \(1 of 1")
        self.assertRegex(out_t, r"High 0% \(0 of 1")
        self.assertRegex(out_t, r"no record 0% \(0 of 1|no record: 0 of 1")
        self.assertRegex(out_t, r"High.*did not escape more often than Low")

        prd_sec = _extract_risk_band_doc_section(
            (REPO_ROOT / "docs" / "PRD.md").read_text(encoding="utf-8")
        )
        tdd_sec = _extract_risk_band_doc_section(
            (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8")
        )
        self.assertTrue(prd_sec, "docs/PRD.md must have a Risk Band section")
        self.assertTrue(tdd_sec, "docs/TDD.md must have a Risk Band section")
        for doc_name, sec in (("docs/PRD.md", prd_sec), ("docs/TDD.md", tdd_sec)):
            for phrase in (
                "500",
                "200",
                "15%",
                "10 merged",
                "2 rounds",
                "3 rounds",
                "sensitive_paths",
                "Unknown",
                "no record",
            ):
                self.assertIn(phrase, sec, f"{doc_name} risk-band section missing {phrase!r}")
        self.assertIn("risk_bands.jsonl", tdd_sec)

    def test_b1_loose_handoff_and_duplicate_round_transitions_do_not_inflate_rounds(self) -> None:
        head, _files, _comments = _setup_low_risk_repo(self.repo, issue=1, source_lines=20)
        comments = [
            {
                "id": 1,
                "authorAssociation": "OWNER",
                "author": {"login": "adv-bot"},
                "user": {"login": "adv-bot"},
                "created_at": "2026-11-07T11:00:00Z",
                "body": CHANGES_TMPL.format(
                    k=1,
                    sha=head[:7],
                    origin="CODE_BUG",
                    issue_line="Fix edge case.",
                ),
            },
            {
                "id": 2,
                "authorAssociation": "OWNER",
                "author": {"login": "coord-bot"},
                "user": {"login": "coord-bot"},
                "created_at": "2026-11-07T11:05:00Z",
                "body": f"@dev-1 ADV_CHANGES_NEEDED on PR #41 Round 1 ({head[:7]})",
            },
            {
                "id": 3,
                "authorAssociation": "OWNER",
                "author": {"login": "adv-bot"},
                "user": {"login": "adv-bot"},
                "created_at": "2026-11-07T11:20:00Z",
                "body": LGTM_TMPL.format(k=2, sha=head[:7]),
            },
        ]
        # Duplicate explicit round=1/round=2 events must deduplicate rather than sum to 3.
        _write_jsonl(
            self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl",
            [
                {
                    "seq": 1,
                    "ts": "2026-11-07T11:01:00Z",
                    "issue": 1,
                    "pr": 41,
                    "event": "ADV_CHANGES_NEEDED",
                    "round": 1,
                    "agent": "adv-rev-1",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-07T11:02:00Z",
                    "issue": 1,
                    "pr": 41,
                    "event": "ADV_CHANGES_NEEDED",
                    "round": 1,
                    "agent": "coordinator",
                },
                {
                    "seq": 3,
                    "ts": "2026-11-07T11:21:00Z",
                    "issue": 1,
                    "pr": 41,
                    "event": "ADV_REVIEW_CLEAN",
                    "round": 2,
                    "agent": "adv-rev-1",
                },
            ],
        )
        res = self.cli.evaluate_risk_band(
            self.repo,
            repo_slug="acme-org/widget-api",
            pr_num=41,
            issue_num=1,
            head_oid=head,
            source_lines=20,
            sensitive_paths_matched=[],
            changed_files=["src/feature.py"],
            changes_after_approval={"status": "unchanged", "approved_oid": head[:7], "files": []},
            comments=comments,
            pr_area_labels=["area:server"],
        )
        self.assertEqual(res["band"], "Medium")
        self.assertEqual(res["medium_triggers"], ["adv_rounds_eq_2"])
        self.assertEqual(res["high_triggers"], [])

    def test_b2_worker_prefix_never_matches_other_issue_and_no_area_adds_note(self) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, issue=1, source_lines=20)
        # dev-12 (Gemini) and adv-rev-10 (OpenAI) appear BEFORE dev-1 (Claude) and adv-rev-1!
        members_path = self.repo / ".agents" / "coordinator" / "runtime" / "members.json"
        members_path.write_text(
            json.dumps(
                {
                    "title": "Local Board",
                    "members": {
                        "dev-12": {"role": "dev", "model": "gemini-2.5-pro", "killed": False},
                        "adv-rev-10": {"role": "adv-rev", "model": "gpt-5", "killed": False},
                        "dev-1": {"role": "dev", "model": "claude-sonnet-4-6", "killed": False},
                        "adv-rev-1": {
                            "role": "adv-rev",
                            "model": "claude-opus-4-1",
                            "killed": False,
                        },
                    },
                }
            ),
            encoding="utf-8",
        )
        # Empty labels + non-area title/file yields no area -> Low still keeps no-area note.
        res = self.cli.evaluate_risk_band(
            self.repo,
            repo_slug="acme-org/widget-api",
            pr_num=41,
            issue_num=1,
            head_oid=head,
            source_lines=20,
            sensitive_paths_matched=[],
            changed_files=["README.txt"],
            changes_after_approval={"status": "unchanged", "approved_oid": head[:7], "files": []},
            comments=comments,
            pr_area_labels=[],
            pr_title="Small update",
        )
        self.assertEqual(res["band"], "Medium")
        self.assertEqual(res["medium_triggers"], ["same_model_family"])
        self.assertTrue(any("no area label" in r.lower() for r in res["reasons"]), res["reasons"])

    def test_b3_malformed_runtime_rows_never_crash_and_promoted_repo_wide_pitfall_hides(
        self,
    ) -> None:
        head, _files, comments = _setup_low_risk_repo(self.repo, issue=7, source_lines=20)
        head = commit_file(self.repo, "foo.txt", "hello\n", "add foo")
        record_gate_pass(self.repo, head, issue=7)
        files = [{"filename": "foo.txt", "additions": 20, "deletions": 0, "status": "added"}]
        comments = [
            {
                "id": 100,
                "authorAssociation": "OWNER",
                "author_association": "OWNER",
                "author": {"login": "adv-bot"},
                "user": {"login": "adv-bot"},
                "created_at": "2026-11-07T11:10:00Z",
                "body": LGTM_TMPL.format(k=1, sha=head[:7]),
            }
        ]
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        _write_jsonl(
            rt / "transitions.jsonl",
            [{"seq": 1, "event": "BOUNCE", "pr": "abc", "issue": 7}],
        )
        _write_board_ledger(
            self.repo,
            [
                {
                    "issue": "x",
                    "prNumber": 69,
                    "bounceOrigins": ["CODE_BUG"],
                    "changedFiles": ["a.py"],
                },
                {
                    "issue": 7,
                    "prNumber": 70,
                    "gate": "six",
                    "bounceOrigins": ["CODE_BUG"],
                    "changedFiles": ["foo.txt"],
                },
                {
                    "issue": 8,
                    "prNumber": 71,
                    "gate": 6,
                    "merged": True,
                    "bounceOrigins": ["CODE_BUG"],
                    "changedFiles": ["foo.txt"],
                },
            ],
        )
        # Unlabeled repeat card was promoted under repo-wide::CODE_BUG::pr:70 -> suppressed.
        (rt / "operator_state.json").write_text(
            json.dumps({"promotedPitfalls": {"repo-wide::CODE_BUG::pr:70": True}}),
            encoding="utf-8",
        )
        _write_jsonl(rt / "risk_bands.jsonl", [{"pr": "abc", "is_initial_ready": True}])

        pr_meta = {
            "number": 77,
            "title": "feat: resilient (#7)",
            "body": "Closes #7",
            "draft": False,
            "head": {"sha": head, "ref": "feat/7-resilient"},
            "base": {"ref": "main"},
        }

        def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/77"):
                return pr_meta
            if "/pulls/77/files" in endpoint:
                return files if "page=1" in endpoint else []
            if "/issues/77/comments" in endpoint:
                return comments if "page=1" in endpoint else []
            if "/issues/7" in endpoint:
                return {"number": 7, "body": "", "labels": []}
            return []

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "77", "--record", "--json"],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["risk_band"]["band"], "Low")
        self.assertNotIn("repeat_finding_file", payload["risk_band"]["medium_triggers"])

        # dry_run=True on reading-guide --record --post skips both file write and comment POST.
        write_config(self.repo, settle_seconds=0, default_reviewers=[], dry_run=True)
        posted: list[list[str]] = []
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(
                self.cli, "run_gh_cli", side_effect=lambda _cli, a: posted.append(a) or "{}"
            ),
        ):
            code_d, out_d, err_d = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "reading-guide",
                    "--pr",
                    "77",
                    "--post",
                    "--record",
                    "--json",
                ],
            )
        self.assertEqual(code_d, 0, err_d)
        self.assertFalse(json.loads(out_d)["posted"])
        self.assertEqual(posted, [])
        rows = [
            json.loads(ln)
            for ln in (rt / "risk_bands.jsonl").read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]
        self.assertEqual(len(rows), 2)

    def test_b4_forced_takeover_persists_high_risk_band_and_posts_guide(self) -> None:
        head, files, _comments = _setup_low_risk_repo(self.repo, issue=1, source_lines=20)
        pr_meta = {
            "number": 41,
            "title": "feat: forced takeover (#1)",
            "body": "Closes #1",
            "draft": False,
            "head": {"sha": head, "ref": "feat/1-forced"},
            "base": {"ref": "main"},
        }
        posted_bodies: list[str] = []

        def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/41"):
                return pr_meta
            if "/pulls/41/files" in endpoint:
                return files if "page=1" in endpoint else []
            if "/issues/41/comments" in endpoint:
                return []  # No adversarial LGTM on record!
            if "/issues/1" in endpoint:
                return {"number": 1, "body": "", "labels": []}
            return []

        def fake_gh(_gh_cli: str, gh_args: list[str]) -> str:
            for arg in gh_args:
                if arg.startswith("body="):
                    posted_bodies.append(arg[5:])
            return json.dumps({"id": 901})

        # dry_run=True -> must NOT write risk_bands.jsonl or post comment
        write_config(self.repo, settle_seconds=0, default_reviewers=[], dry_run=True)
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_d, _out_d, err_d = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "transition",
                    "--issue",
                    "1",
                    "--pr",
                    "41",
                    "--event",
                    "TAKEOVER",
                    "--force",
                    "--head",
                    head,
                    "--reason",
                    "human requested immediate handoff",
                ],
            )
        self.assertEqual(code_d, 0, err_d)
        rb_path = self.repo / ".agents" / "coordinator" / "runtime" / "risk_bands.jsonl"
        self.assertFalse(rb_path.exists())
        self.assertEqual(posted_bodies, [])

        # dry_run=False -> forced TAKEOVER records High (no_adv_approval) + posts reading guide
        write_config(self.repo, settle_seconds=0, default_reviewers=[], dry_run=False)
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code, _out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "transition",
                    "--issue",
                    "1",
                    "--pr",
                    "41",
                    "--event",
                    "TAKEOVER",
                    "--force",
                    "--head",
                    head,
                    "--reason",
                    "human requested immediate handoff",
                ],
            )
        self.assertEqual(code, 0, err)
        self.assertTrue(rb_path.is_file())
        rows = [
            json.loads(ln) for ln in rb_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0]["is_initial_ready"])
        self.assertEqual(rows[0]["band"], "High")
        self.assertTrue(
            any("no adversarial approval" in r.lower() for r in rows[0]["reasons"]),
            rows[0]["reasons"],
        )
        self.assertEqual(len(posted_bodies), 1)
        self.assertIn("High", posted_bodies[0][: posted_bodies[0].index("\n### ")])

        # board --post --event TAKEOVER --force also records Unknown fallback when API is offline
        def offline_rest(_gh_cli: str, _endpoint: str, *, host: str = "github.com") -> Any:
            raise RuntimeError("offline")

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=offline_rest):
            code_b, _out_b, err_b = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "board",
                    "--post",
                    "--author",
                    "coordinator",
                    "--message",
                    "TAKEOVER PR #42",
                    "--issue",
                    "2",
                    "--pr",
                    "42",
                    "--event",
                    "TAKEOVER",
                    "--force",
                    "--head",
                    head,
                    "--reason",
                    "offline takeover",
                ],
            )
        self.assertEqual(code_b, 0, err_b)
        rows2 = [
            json.loads(ln) for ln in rb_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        pr42_rows = [r for r in rows2 if r["pr"] == 42]
        self.assertEqual(len(pr42_rows), 1)
        self.assertTrue(pr42_rows[0]["is_initial_ready"])
        self.assertEqual(pr42_rows[0]["band"], "Unknown")


class BundledPrReviewRoundCountTests(unittest.TestCase):
    """Regression tests for Issue #277: bundled PR review round counting."""

    HEAD_A = "0000000000000000000000000000000000000001"
    HEAD_B = "0000000000000000000000000000000000000002"

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])
        git(self.repo, "checkout", "-q", "-b", "feat/310-311-bundled")
        self.rt = self.repo / ".agents" / "coordinator" / "runtime"
        self.head, self.files, self.comments = _setup_low_risk_repo(
            self.repo, issue=310, source_lines=20
        )
        members = {
            "dev-310-311": {"role": "dev", "model": "claude-sonnet-4-6"},
            "adv-rev-310-311": {"role": "adv-rev", "model": "gemini-2.5-pro"},
        }
        (self.rt / "members.json").write_text(
            json.dumps({"title": "Local Board", "members": members}), encoding="utf-8"
        )

    def _tx(
        self,
        issue: Any,
        ev: str = "ADV_REVIEW_CLEAN",
        *,
        pr: Any = 412,
        head: Any = HEAD_A,
        agent: Any = "adv-rev-310-311",
        r: Any = None,
    ) -> dict[str, Any]:
        row: dict[str, Any] = {"issue": issue, "pr": pr, "event": ev}
        for key, val in (("head_oid", head), ("agent", agent), ("round", r)):
            if val is not None:
                row[key] = val
        return row

    def _check(
        self,
        rows: list[dict[str, Any]],
        band: str,
        *,
        med: list[str] | None = None,
        high: list[str] | None = None,
        pr_num: int = 412,
        issue_num: int | None = 310,
        comments: list[dict[str, Any]] | None = None,
        reason_in: str = "",
        reason_not_in: str = "",
    ) -> None:
        numbered = [{"seq": i, **x} for i, x in enumerate(rows, 1)]
        _write_jsonl(self.rt / "transitions.jsonl", numbered)
        res = self.cli.evaluate_risk_band(
            self.repo,
            repo_slug="acme-org/widget-api",
            pr_num=pr_num,
            issue_num=issue_num,
            head_oid=self.head,
            source_lines=20,
            sensitive_paths_matched=[],
            changed_files=["src/feature.py"],
            changes_after_approval={"status": "unchanged", "approved_oid": self.head[:7]},
            comments=[] if comments is None else comments,
            pr_area_labels=["area:cli"],
            pr_title="fix: bundled issues (#310, #311)",
        )
        self.assertEqual(
            (res["band"], res["medium_triggers"], res["high_triggers"]),
            (band, med or [], high or []),
            res,
        )
        joined = " ".join(res["reasons"])
        if reason_in:
            self.assertIn(reason_in, joined)
        if reason_not_in:
            self.assertNotIn(reason_not_in, joined)

    def test_277_ac1_bundled_unnumbered_sibling_transitions_count_once(self) -> None:
        tx, cn = self._tx, "ADV_CHANGES_NEEDED"
        for label, rows in (
            ("two_clean", [tx(310), tx(311)]),
            ("three_clean", [tx(310), tx(311), tx(312)]),
            ("two_changes", [tx(310, cn), tx(311, cn)]),
        ):
            with self.subTest(case=label):
                self._check(
                    rows,
                    "Low",
                    reason_in="1 review round(s)",
                    reason_not_in="2 adversarial review rounds.",
                )

    def test_277_ac2_real_rereviews_counted_separately(self) -> None:
        tx, cn, ha, hb = self._tx, "ADV_CHANGES_NEEDED", self.HEAD_A, self.HEAD_B
        cases = (
            ("changes_then_clean", [tx(310, cn), tx(311, cn), tx(310), tx(311)]),
            (
                "later_head",
                [tx(310, head=ha), tx(311, head=ha), tx(310, head=hb), tx(311, head=hb)],
            ),
            (
                "diff_reviewer",
                [
                    tx(310, agent="a1"),
                    tx(311, agent="a1"),
                    tx(310, agent="a2"),
                    tx(311, agent="a2"),
                ],
            ),
        )
        for label, rows in cases:
            with self.subTest(case=label):
                self._check(
                    rows,
                    "Medium",
                    med=["adv_rounds_eq_2"],
                    reason_in="2 adversarial review rounds.",
                )

    def test_277_ac3_same_issue_unnumbered_repeats_not_collapsed(self) -> None:
        tx = self._tx
        for label, rows in (
            ("two_on_310", [tx(310), tx(310)]),
            ("two_on_310_one_on_311", [tx(310), tx(311), tx(310)]),
            ("two_on_each", [tx(310), tx(311), tx(310), tx(311)]),
        ):
            with self.subTest(case=label):
                self._check(rows, "Medium", med=["adv_rounds_eq_2"])

    def test_277_ac4_explicit_numbered_rounds_and_mixed_evidence(self) -> None:
        tx, cn, hb = self._tx, "ADV_CHANGES_NEEDED", self.HEAD_B
        c1 = CHANGES_TMPL.format(k=1, sha=self.HEAD_A[:7], origin="CODE_BUG", issue_line="Fix.")
        c2 = LGTM_TMPL.format(k=2, sha=self.head[:7])
        owner = {"authorAssociation": "OWNER", "author": {"login": "adv"}}
        two_cm = [{"id": 1, **owner, "body": c1}, {"id": 2, **owner, "body": c2}]
        m2, h3, one = ["adv_rounds_eq_2"], ["adv_rounds_gte_3"], "1 review round(s)"
        bundle = [tx(310, cn, r=1), tx(311, cn, r=1), tx(310, head=hb), tx(311, head=hb)]
        cases: list[tuple[str, list[dict[str, Any]], str, list[str], list[str], list[Any], str]] = [
            # Real flow: round=1 ADV_CHANGES_NEEDED + unnumbered ADV_REVIEW_CLEAN -> 2 (no cm).
            ("mixed_single", [tx(310, cn, r=1), tx(310, head=hb)], "Medium", m2, [], [], ""),
            ("mixed_bundle", bundle, "Medium", m2, [], [], ""),
            # Sparse floor: max(2, 1 + 1) = 2 (Medium), not 2 + 1 = 3 (High).
            (
                "sparse_r2_plus_unnum",
                [tx(310, cn, r=2), tx(310, head=hb)],
                "Medium",
                m2,
                [],
                [],
                "",
            ),
            # Same-key round=1 + unnumbered sibling stays 1; incomplete unnumbered adds no round.
            ("same_key_mixed_sibling", [tx(310, r=1), tx(311)], "Low", [], [], [], one),
            ("explicit_plus_incomplete", [tx(310, r=1), tx(311, head="")], "Low", [], [], [], one),
            # bool / non-positive round treated as unnumbered (never explicit 1 or dropped).
            ("bool_zero_siblings", [tx(310, r=True), tx(311, r=0)], "Low", [], [], [], one),
            ("bool_true_zero_same_iss", [tx(310, r=True), tx(310, r=0)], "Medium", m2, [], [], ""),
            (
                "bool_false_neg_same_iss",
                [tx(310, r=False), tx(310, r=-1)],
                "Medium",
                m2,
                [],
                [],
                "",
            ),
            # Explicit duplicates and sparse numbering preserved; comments still win via max.
            ("dup_explicit_r1", [tx(310, r=1), tx(311, r=1)], "Low", [], [], [], one),
            ("sparse_r2", [tx(310, r=2)], "Medium", m2, [], [], ""),
            ("sparse_r1_r3", [tx(310, r=1), tx(310, r=3)], "High", [], h3, [], ""),
            ("comments_win_max", [tx(310, r=1)], "Medium", m2, [], two_cm, ""),
        ]
        for label, rows, band, med, high, cm, r_in in cases:
            with self.subTest(case=label):
                self._check(rows, band, med=med, high=high, comments=cm, reason_in=r_in)

    def test_277_ac5_reopened_resets_prior_unnumbered_numbered_and_bounces(self) -> None:
        tx, cn, hb = self._tx, "ADV_CHANGES_NEEDED", self.HEAD_B
        reopened = {"issue": 310, "pr": 412, "event": "REOPENED"}
        with self.subTest(case="clears_unnumbered_uncoalesced_and_bounces"):
            rows = [
                tx(310, cn, r=1),
                tx(310, head=hb),
                tx(310, head=""),
                {
                    "issue": 310,
                    "pr": 412,
                    "event": "BOUNCE",
                    "origin": "CODE_BUG",
                    "reason": "Fix.",
                },
                reopened,
                tx(310, head=hb),
                tx(311, head=hb),
            ]
            self._check(
                rows,
                "Low",
                reason_in="1 review round(s)",
                reason_not_in="2 adversarial review rounds.",
            )
        with self.subTest(case="clears_max_explicit_and_explicit_keys"):
            rows = [tx(310, head=hb, r=3), reopened, tx(310, cn, r=1), tx(310, head=hb)]
            self._check(rows, "Medium", med=["adv_rounds_eq_2"])

    def test_277_ac6_unrelated_prs_and_pr_none_single_issue_history(self) -> None:
        tx, hb = self._tx, self.HEAD_B
        with self.subTest(case="unrelated_pr_ignored"):
            other_bounce = {"issue": 399, "pr": 499, "event": "BOUNCE", "origin": "CODE_BUG"}
            rows = [
                tx(310),
                tx(311),
                tx(399, "ADV_CHANGES_NEEDED", pr=499, r=1),
                other_bounce,
                tx(310, pr=499, head=hb),
            ]
            self._check(rows, "Low", reason_in="1 review round(s)")
        with self.subTest(case="pr_none_never_collapsed"):
            self._check(
                [tx(310, pr=None), tx(310, pr=None), tx(311, pr=None)],
                "Medium",
                med=["adv_rounds_eq_2"],
            )
        with self.subTest(case="pr_none_not_coalesced_with_pr_412"):
            self._check([tx(310, pr=None), tx(311, pr=412)], "Medium", med=["adv_rounds_eq_2"])

    def test_277_ac7_incomplete_evidence_never_coalesces(self) -> None:
        tx = self._tx
        cases = [
            ("blank_head", [tx(310, head=""), tx(311, head="   ")]),
            ("omitted_head", [tx(310, head=None), tx(311, head="   ")]),
            ("non_str_head", [tx(310, head=1234567), tx(311, head=1234567)]),
            ("blank_agent", [tx(310, agent=""), tx(311, agent="  ")]),
            ("omitted_agent", [tx(310, agent=None), tx(311, agent="  ")]),
            ("non_str_agent", [tx(310, agent=["a"]), tx(311, agent=["a"])]),
            ("valid_pair_plus_incomplete", [tx(310), tx(311), tx(312, head="")]),
            *((f"invalid_issue_{v!r}", [tx(v), tx(311)]) for v in (True, False, 0, -1, None)),
        ]
        for label, rows in cases:
            with self.subTest(case=label):
                self._check(rows, "Medium", med=["adv_rounds_eq_2"])
        with self.subTest(case="bool_pr_never_matches_pr_1"):
            self._check(
                [tx(998, pr=True), tx(999, pr=True)],
                "Low",
                pr_num=1,
                issue_num=310,
                reason_in="0 review round(s)",
            )

    def test_277_ac8_head_oid_and_agent_normalization_exact_no_prefix(self) -> None:
        tx = self._tx
        with self.subTest(case="whitespace_and_case_coalesce"):
            h_up = "  00000000000000000000000000000000000000AB  "
            h_lo = "00000000000000000000000000000000000000ab"
            self._check(
                [tx(310, head=h_up, agent="  Adv-Rev-310-311 "), tx(311, head=h_lo)],
                "Low",
                reason_in="1 review round(s)",
                reason_not_in="2 adversarial review rounds.",
            )
        with self.subTest(case="short_vs_full_sha_not_coalesced"):
            rows = [
                tx(310, head="0000001"),
                tx(311, head="0000001000000000000000000000000000000001"),
            ]
            self._check(rows, "Medium", med=["adv_rounds_eq_2"])

    def test_277_ac9_reading_guide_cli_non_posting_bundled_pr_replay(self) -> None:
        tx_path = self.rt / "transitions.jsonl"
        _write_jsonl(
            tx_path,
            [
                {"seq": 1, **self._tx(310, head=self.head)},
                {"seq": 2, **self._tx(311, head=self.head)},
            ],
        )
        tx_bytes_before = tx_path.read_bytes()
        pr_meta = {
            "number": 412,
            "title": "fix: bundled issues (#310, #311)",
            "body": "Closes #310\nCloses #311\n",
            "draft": True,
            "head": {"sha": self.head, "ref": "feat/310-311-bundled"},
            "base": {"ref": "main"},
        }

        def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
            if endpoint.endswith("/pulls/412"):
                return pr_meta
            if "/pulls/412/files" in endpoint:
                return self.files if "page=1" in endpoint else []
            if "/issues/412/comments" in endpoint:
                return self.comments if "page=1" in endpoint else []
            if endpoint.endswith(("/issues/310", "/issues/311")):
                return {
                    "number": 310 if endpoint.endswith("/310") else 311,
                    "body": "Sibling",
                    "labels": [{"name": "area:cli"}],
                }
            return {"login": "leaddev"} if endpoint == "user" else []

        base = ["--repo-dir", str(self.repo), "reading-guide", "--pr", "412"]
        for extra in (["--issue", "310", "--json"], ["--json"]):
            with self.subTest(extra=extra):
                with (
                    mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                    mock.patch.object(
                        self.cli, "run_gh_cli", side_effect=AssertionError("no post")
                    ),
                ):
                    code, out, err = run_cli(self.cli, [*base, *extra])
                self.assertEqual(code, 0, err)
                payload = json.loads(out)
                rb, md = payload["risk_band"], payload["markdown"]
                self.assertEqual(
                    (rb["band"], rb["medium_triggers"], rb["high_triggers"]), ("Low", [], []), rb
                )
                self.assertNotIn("2 adversarial review rounds.", " ".join(rb["reasons"]))
                self.assertIn("1 review round(s)", " ".join(rb["reasons"]))
                self.assertIn("**Risk band: Low**", md[: md.index("\n### ")])
                self.assertNotIn("2 adversarial review rounds.", md)
                self.assertFalse((self.rt / "risk_bands.jsonl").exists())
                self.assertEqual(tx_path.read_bytes(), tx_bytes_before)


if __name__ == "__main__":
    unittest.main()
