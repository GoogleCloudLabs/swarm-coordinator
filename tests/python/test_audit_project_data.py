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

"""Behavioral tests for `coord_cli.py audit-project-data`."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import git, load_cli, make_repo, run_cli

SWARM_ORDERS = "aaaaaaaa-1111-4111-8111-111111111111"
SWARM_BILLING = "bbbbbbbb-2222-4222-8222-222222222222"
SWARM_GONE = "cccccccc-3333-4333-8333-333333333333"


def _hash_tree(*roots: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for root in roots:
        if not root.exists():
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file():
                out[str(p)] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def _entries_tree(*roots: Path) -> set[str]:
    out: set[str] = set()
    for root in roots:
        if not root.exists():
            continue
        for p in root.rglob("*"):
            out.add(str(p))
    return out


def _ledger_row(
    slug: str,
    issue: int,
    *,
    title: str = "",
    seen_on_board: bool = False,
    pr_number: int = 0,
    merged: bool = False,
    gate: int = 2,
    worker_max_steps: dict[str, int] | None = None,
) -> dict[str, object]:
    return {
        "key": f"{slug}#{issue}",
        "repoSlug": slug,
        "issue": issue,
        "title": title or f"Ticket #{issue}",
        "gate": gate,
        "merged": merged,
        "prNumber": pr_number,
        "seenOnBoard": seen_on_board,
        "workerMaxSteps": worker_max_steps or {},
        "workerQuota429": {},
    }


def _write_ledger(repo: Path, rows: list[dict[str, object]]) -> Path:
    rt = repo / ".agents" / "coordinator" / "runtime"
    rt.mkdir(parents=True, exist_ok=True)
    p = rt / "board_ledger.jsonl"
    header = {"ledgerFormat": 2, "rows": len(rows), "legacyImportedSlugs": []}
    lines = [json.dumps(header), *(json.dumps(r) for r in rows)]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return p


def _write_operator_state(repo: Path, state: dict[str, object]) -> Path:
    rt = repo / ".agents" / "coordinator" / "runtime"
    rt.mkdir(parents=True, exist_ok=True)
    p = rt / "operator_state.json"
    p.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    return p


def _make_swarm(
    home: Path,
    swarm_id: str,
    repo: Path,
    *,
    members: dict[str, object] | None = None,
    board_lines: list[dict[str, object]] | None = None,
) -> Path:
    sdir = home / ".gemini" / "host-app" / "brain" / swarm_id / ".system_generated" / "swarm"
    sdir.mkdir(parents=True, exist_ok=True)
    default_members = {
        "coordinator": {"conversation_id": swarm_id, "role": "coordinator", "killed": False}
    }
    (sdir / "members.json").write_text(
        json.dumps({"title": "Wave", "members": members or default_members}),
        encoding="utf-8",
    )
    default_msgs = [
        {
            "seq": 1,
            "ts": "2026-11-01T10:00:00Z",
            "agent": "coordinator",
            "kind": "brief",
            "text": f"[#1] @dev-1 WORKSPACE_PATH: {repo}",
        }
    ]
    msgs = board_lines if board_lines is not None else default_msgs
    (sdir / "board.jsonl").write_text(
        "\n".join(json.dumps(m) for m in msgs) + ("\n" if msgs else ""),
        encoding="utf-8",
    )
    return sdir


class AuditProjectDataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.home = self.base / "home"
        self.data_dir = (
            self.base / "host-app" / "sidecar_data" / "swarm-coordinator" / "board" / "data"
        )
        self.home.mkdir(parents=True)
        self.data_dir.mkdir(parents=True)
        (self.base / "host-app" / "brain").mkdir(parents=True)

        self.orders = make_repo(
            self.base / "orders-api",
            remote_url="https://github.com/acme-org/orders-api.git",
        )
        self.billing = make_repo(
            self.base / "billing-web",
            remote_url="https://github.com/acme-org/billing-web.git",
        )
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(self.data_dir),
            },
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def _run_audit(self, *extra: str, repo: Path | None = None) -> tuple[int, str, str]:
        target = repo or self.billing
        return run_cli(self.cli, ["--repo-dir", str(target), "audit-project-data", *extra])

    def test_ac1_foreign_rows_listed_exit_1_and_read_only_hashes_unchanged(self) -> None:
        _write_ledger(
            self.billing,
            [
                _ledger_row("acme-org/orders-api", 101, title="Orders checkout bug"),
                _ledger_row("acme-org/billing-web", 102, title="Copied ticket", seen_on_board=True),
            ],
        )
        plain_repo = make_repo(
            self.base / "uninitialized-repo",
            remote_url="https://github.com/acme-org/uninitialized-repo.git",
        )

        before_hashes = _hash_tree(self.billing, self.data_dir, self.home, plain_repo)
        before_entries = _entries_tree(self.billing, self.data_dir, self.home, plain_repo)

        code_text, out_text, err_text = self._run_audit()
        self.assertEqual(code_text, 1, err_text)
        self.assertIn("101", out_text)
        self.assertIn("102", out_text)

        code_json, out_json, err_json = self._run_audit("--json")
        self.assertEqual(code_json, 1, err_json)
        payload = json.loads(out_json)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["hasFindings"])
        issues = {r["issue"]: r for r in payload["historyRows"]}
        self.assertEqual(set(issues.keys()), {101, 102})
        self.assertEqual(issues[101]["reasonCode"], "another_project")
        self.assertEqual(issues[102]["reasonCode"], "no_evidence")

        # Uninitialized project with no .agents/coordinator folder exits 0 and creates nothing.
        code_plain, out_plain, err_plain = self._run_audit("--json", repo=plain_repo)
        self.assertEqual(code_plain, 0, err_plain)
        self.assertFalse(json.loads(out_plain)["hasFindings"])
        self.assertFalse((plain_repo / ".agents").exists())

        self.assertEqual(
            _hash_tree(self.billing, self.data_dir, self.home, plain_repo), before_hashes
        )
        self.assertEqual(
            _entries_tree(self.billing, self.data_dir, self.home, plain_repo),
            before_entries,
        )

    def test_ac2_each_single_evidence_kind_excludes_row(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)

        # 1. Transitions only
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 11)])
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 0, f"transitions-only should pass: {out} {err}")
        self.assertEqual(json.loads(out)["historyRows"], [])
        (rt / "transitions.jsonl").unlink()

        # 2. Pull requests only (gh_meta_cache open_prs)
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 12)])
        (rt / "gh_meta_cache.json").write_text(
            json.dumps(
                {
                    "issues": {},
                    "merged_prs": {},
                    "open_prs": [
                        {
                            "number": 212,
                            "title": "Fix invoice rounding",
                            "head_branch": "feat/12-invoice-rounding",
                            "closing_issues": [12],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 0, f"pull-requests-only should pass: {out} {err}")
        self.assertEqual(json.loads(out)["historyRows"], [])
        (rt / "gh_meta_cache.json").unlink()

        # 3a. Tickets only (gh_meta_cache issues)
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 13)])
        (rt / "gh_meta_cache.json").write_text(
            json.dumps(
                {
                    "issues": {"13": {"number": 13, "title": "Tax calculation", "state": "OPEN"}},
                    "merged_prs": {},
                    "open_prs": [],
                }
            ),
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 0, f"tickets-only cache should pass: {out} {err}")
        self.assertEqual(json.loads(out)["historyRows"], [])
        (rt / "gh_meta_cache.json").unlink()

        # 3b. Tickets only (local Markdown ticket)
        tickets_dir = self.billing / ".agents" / "coordinator" / "tickets"
        tickets_dir.mkdir(parents=True, exist_ok=True)
        (tickets_dir / "14-tax-export.md").write_text(
            "# 14: Tax export\n\n**Status:** open\n", encoding="utf-8"
        )
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 14)])
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 0, f"tickets-only markdown should pass: {out} {err}")
        self.assertEqual(json.loads(out)["historyRows"], [])
        (tickets_dir / "14-tax-export.md").unlink()

        # 4. Merges only (gh_meta_cache merged_prs)
        _write_ledger(
            self.billing,
            [_ledger_row("acme-org/billing-web", 15, gate=6, merged=True, pr_number=215)],
        )
        (rt / "gh_meta_cache.json").write_text(
            json.dumps(
                {
                    "issues": {},
                    "open_prs": [],
                    "merged_prs": {
                        "215": {
                            "number": 215,
                            "title": "Invoice CSV (#15)",
                            "headRefName": "feat/15-invoice-csv",
                            "closingIssues": [15],
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 0, f"merges-only should pass: {out} {err}")
        self.assertEqual(json.loads(out)["historyRows"], [])

    def test_ac3_seen_on_board_alone_is_listed(self) -> None:
        _write_ledger(
            self.billing,
            [_ledger_row("acme-org/billing-web", 77, title="Phantom row", seen_on_board=True)],
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        payload = json.loads(out)
        self.assertEqual([r["issue"] for r in payload["historyRows"]], [77])
        self.assertEqual(payload["historyRows"][0]["reasonCode"], "no_evidence")

    def test_missing_cache_names_absent_sources_and_avoids_calling_own_row_foreign(self) -> None:
        # Project has its own row #44, and NO gh_meta_cache.json or transitions.jsonl on disk.
        _write_ledger(
            self.billing,
            [_ledger_row("acme-org/billing-web", 44, title="Own ticket without local cache")],
        )
        code_text, out_text, err_text = self._run_audit()
        self.assertEqual(code_text, 1, err_text)
        # Must name absent cache source and explain "no evidence found", never calling it foreign.
        self.assertIn("gh_meta_cache.json", out_text)
        self.assertIn("no evidence found", out_text.lower())
        self.assertNotIn("another project", out_text.lower())

        code_json, out_json, err_json = self._run_audit("--json")
        self.assertEqual(code_json, 1, err_json)
        payload = json.loads(out_json)
        absent_labels = {item["label"] for item in payload["evidenceSources"]["absent"]}
        self.assertIn("gh_meta_cache.json", absent_labels)
        self.assertIn("transitions.jsonl", absent_labels)
        self.assertEqual(payload["historyRows"][0]["reasonCode"], "no_evidence")

    def test_ac4_own_banners_never_listed_and_other_or_unknown_listed(self) -> None:
        _make_swarm(self.home, SWARM_ORDERS, self.orders)
        _make_swarm(self.home, SWARM_BILLING, self.billing)
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": {
                    f"{SWARM_BILLING}:err:dev-2:1": True,
                    "local-billing-web:board:3": True,
                    f"{SWARM_ORDERS}:err:dev-7:12": True,
                    "local-orders-api:loopcap:9:0:0:2": True,
                    f"{SWARM_GONE}:err:adv-rev-3:5": True,
                    "no-colon-banner": True,
                },
                "promotedPitfalls": {},
                "scorecardActions": {},
            },
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        payload = json.loads(out)
        banners = {b["key"]: b for b in payload["dismissedBanners"]}
        self.assertEqual(
            set(banners.keys()),
            {
                f"{SWARM_ORDERS}:err:dev-7:12",
                "local-orders-api:loopcap:9:0:0:2",
                f"{SWARM_GONE}:err:adv-rev-3:5",
                "no-colon-banner",
            },
        )
        self.assertEqual(
            banners[f"{SWARM_ORDERS}:err:dev-7:12"]["reasonCode"], "other_project_swarm"
        )
        self.assertEqual(
            banners["local-orders-api:loopcap:9:0:0:2"]["reasonCode"], "other_project_swarm"
        )
        self.assertEqual(banners[f"{SWARM_GONE}:err:adv-rev-3:5"]["reasonCode"], "unknown_swarm")
        self.assertEqual(banners["no-colon-banner"]["reasonCode"], "missing_owner")

    def test_ac5_ac7_scorecard_marks_match_old_shared_file_and_absent_old_file(self) -> None:
        _make_swarm(self.home, SWARM_ORDERS, self.orders)
        _make_swarm(self.home, SWARM_BILLING, self.billing)

        # Without old shared file: no marks listed, not an error.
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": {},
                "promotedPitfalls": {"latency:idle_handoff": True, "constructor": True},
                "scorecardActions": {"distill_ci_failure::73:333:sec": {"state": "done"}},
            },
        )
        code0, out0, err0 = self._run_audit("--json")
        self.assertEqual(code0, 0, err0)
        p0 = json.loads(out0)
        self.assertFalse(p0["oldSharedFile"]["found"])
        self.assertEqual(p0["scorecardMarks"], [])

        # With old shared file + operator_state_carried_over.json
        # (Steps 1-3 under "How to tell by hand today").
        old_file = self.data_dir / "operator_state.json"
        old_file.write_text(
            json.dumps(
                {
                    "pausedIssues": {},
                    "dismissedEscalations": {f"{SWARM_ORDERS}:err:dev-7:12": True},
                    "promotedPitfalls": {"latency:idle_handoff": True},
                    "scorecardActions": {"distill_ci_failure::73:333:sec": {"state": "done"}},
                }
            ),
            encoding="utf-8",
        )
        carried = self.data_dir / "operator_state_carried_over.json"
        carried.write_text(
            json.dumps({"projects": {str(self.billing.resolve()): {"hadStateFile": True}}}),
            encoding="utf-8",
        )
        # "constructor" is ONLY in billing-web, NOT in old_file; must not
        # false-match Object.prototype.constructor.
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": {f"{SWARM_ORDERS}:err:dev-7:12": True},
                "promotedPitfalls": {
                    "latency:idle_handoff": True,
                    "billing-only:CODE_BUG": True,
                    "constructor": True,
                },
                "scorecardActions": {"distill_ci_failure::73:333:sec": {"state": "done"}},
            },
        )
        code1, out1, err1 = self._run_audit("--json")
        self.assertEqual(code1, 1, err1)
        p1 = json.loads(out1)
        self.assertTrue(p1["oldSharedFile"]["found"])
        self.assertTrue(p1["oldSharedFile"]["hadStateFile"])
        marks = {(m["field"], m["key"]) for m in p1["scorecardMarks"]}
        self.assertEqual(
            marks,
            {
                ("promotedPitfalls", "latency:idle_handoff"),
                ("scorecardActions", "distill_ci_failure::73:333:sec"),
            },
        )
        self.assertEqual(
            [b["key"] for b in p1["dismissedBanners"]],
            [f"{SWARM_ORDERS}:err:dev-7:12"],
        )

    def test_ac6_named_work_lanes_checked_against_own_swarm_records(self) -> None:
        # orders-api owns lane "nit-orders"; billing-web owns lane "nit-billing".
        _make_swarm(
            self.home,
            SWARM_ORDERS,
            self.orders,
            members={
                "coordinator": {
                    "conversation_id": SWARM_ORDERS,
                    "role": "coordinator",
                    "killed": False,
                },
                "dev-nit-orders": {
                    "conversation_id": "11111111-1111-4111-8111-111111111111",
                    "role": "dev",
                    "killed": True,
                },
            },
            board_lines=[
                {
                    "seq": 1,
                    "ts": "2026-11-01T10:00:00Z",
                    "agent": "coordinator",
                    "kind": "brief",
                    "text": f"@dev-nit-orders WORKSPACE_PATH: {self.orders}",
                }
            ],
        )
        _make_swarm(
            self.home,
            SWARM_BILLING,
            self.billing,
            members={
                "coordinator": {
                    "conversation_id": SWARM_BILLING,
                    "role": "coordinator",
                    "killed": False,
                },
                "dev-nit-billing": {
                    "conversation_id": "22222222-2222-4222-8222-222222222222",
                    "role": "dev",
                    "killed": True,
                },
            },
            board_lines=[
                {
                    "seq": 1,
                    "ts": "2026-11-01T10:00:00Z",
                    "agent": "coordinator",
                    "kind": "brief",
                    "text": f"@dev-nit-billing WORKSPACE_PATH: {self.billing}",
                }
            ],
        )
        _write_ledger(
            self.billing,
            [
                _ledger_row(
                    "acme-org/billing-web",
                    9_111_111,
                    title="Workstream nit-billing",
                    worker_max_steps={"dev-nit-billing": 10},
                ),
                _ledger_row(
                    "acme-org/billing-web",
                    9_222_222,
                    title="Workstream nit-orders",
                    worker_max_steps={"dev-nit-orders": 8},
                ),
            ],
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        payload = json.loads(out)
        self.assertEqual(len(payload["historyRows"]), 1)
        row = payload["historyRows"][0]
        self.assertEqual(row["issue"], 9_222_222)
        self.assertTrue(row["isWorkLane"])
        self.assertEqual(row["workstreamSlug"], "nit-orders")
        self.assertEqual(row["reasonCode"], "unknown_work_lane")

    def test_ac9_unreadable_whole_files_exit_2_while_bad_jsonl_line_skips_and_reports(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)

        # Single malformed line in board_ledger.jsonl does NOT fail with exit 2;
        # it skips, counts, and reports.
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1})
            + "\n"
            + "{bad json line\n"
            + json.dumps(_ledger_row("acme-org/billing-web", 50))
            + "\n",
            encoding="utf-8",
        )
        code_skip, out_skip, err_skip = self._run_audit("--json")
        self.assertEqual(code_skip, 1, err_skip)
        p_skip = json.loads(out_skip)
        self.assertTrue(p_skip["ok"])
        self.assertEqual(p_skip["skippedLines"], [{"file": str(ledger_path), "count": 1}])
        self.assertEqual([r["issue"] for r in p_skip["historyRows"]], [50])

        code_skip_txt, out_skip_txt, _ = self._run_audit()
        self.assertEqual(code_skip_txt, 1)
        self.assertIn(str(ledger_path), out_skip_txt)
        self.assertIn("1", out_skip_txt)

        # Whole-file invalid JSON in operator_state.json -> exit 2 naming the file.
        op_path = _write_operator_state(self.billing, {})
        op_path.write_text("{not json", encoding="utf-8")
        code_err, out_err, err_err = self._run_audit("--json")
        self.assertEqual(code_err, 2)
        self.assertIn(str(op_path), out_err + err_err)

        # Fix project operator_state.json; corrupt old shared operator_state.json
        # -> exit 2 naming the file.
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": {},
                "promotedPitfalls": {},
                "scorecardActions": {},
            },
        )
        old_file = self.data_dir / "operator_state.json"
        old_file.write_text("{not json", encoding="utf-8")
        code_old_err, out_old_err, err_old_err = self._run_audit()
        self.assertEqual(code_old_err, 2)
        self.assertIn(str(old_file), out_old_err + err_old_err)

    def test_ac10_linked_worktree_control_char_replacement_and_no_write_flags(self) -> None:
        wt_dir = self.base / "billing-wt"
        git(self.billing, "worktree", "add", "-q", "-b", "feat/8-check", str(wt_dir))
        _write_ledger(
            self.billing,
            [
                _ledger_row(
                    "acme-org/billing-web",
                    88,
                    title="Evil\x1b[31m\x07\nTitle\r\tHere",
                )
            ],
        )
        # --repo-dir after subcommand, pointing to linked worktree
        code, out, err = run_cli(self.cli, ["audit-project-data", "--repo-dir", str(wt_dir)])
        self.assertEqual(code, 1, err)
        self.assertIn("88", out)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("\x07", out)
        self.assertIn("Title Here", out)

        # Help must expose no writing/fixing/delete option
        help_res = subprocess.run(
            ["python3", str(Path(self.cli.__file__)), "audit-project-data", "--help"],
            capture_output=True,
            text=True,
            check=True,
        )
        for bad_flag in ("--fix", "--delete", "--clean", "--remove", "--write", "--apply"):
            self.assertNotIn(bad_flag, help_res.stdout)


if __name__ == "__main__":
    unittest.main()
