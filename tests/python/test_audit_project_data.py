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
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import git, load_cli, make_repo, run_cli

SWARM_ORDERS = "aaaaaaaa-1111-4111-8111-111111111111"
SWARM_BILLING = "bbbbbbbb-2222-4222-8222-222222222222"
SWARM_GONE = "cccccccc-3333-4333-8333-333333333333"


def _snapshot_tree(*roots: Path) -> dict[str, tuple[str, str, int]]:
    """Capture (kind, sha256-or-link-target, mtime_ns) for every file, dir, and symlink."""
    out: dict[str, tuple[str, str, int]] = {}
    for root in roots:
        if not root.exists():
            continue
        st_root = root.lstat()
        out[str(root)] = ("dir", "", st_root.st_mtime_ns)
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dp = Path(dirpath)
            for name in sorted(dirnames) + sorted(filenames):
                p = dp / name
                st = p.lstat()
                if p.is_symlink():
                    out[str(p)] = ("symlink", os.readlink(p), st.st_mtime_ns)
                elif p.is_dir():
                    out[str(p)] = ("dir", "", st.st_mtime_ns)
                else:
                    digest = hashlib.sha256(p.read_bytes()).hexdigest()
                    out[str(p)] = ("file", digest, st.st_mtime_ns)
    return out


def _ledger_row(
    slug: str | None,
    issue: int,
    *,
    title: str = "",
    seen_on_board: bool = False,
    pr_number: int = 0,
    merged: bool = False,
    gate: int = 2,
    worker_max_steps: dict[str, int] | None = None,
) -> dict[str, object]:
    row: dict[str, object] = {
        "key": f"{slug}#{issue}" if slug else f"#{issue}",
        "issue": issue,
        "title": title or f"Ticket #{issue}",
        "gate": gate,
        "merged": merged,
        "prNumber": pr_number,
        "seenOnBoard": seen_on_board,
        "workerMaxSteps": worker_max_steps or {},
        "workerQuota429": {},
    }
    if slug is not None:
        row["repoSlug"] = slug
    return row


def _write_ledger(repo: Path, rows: list[dict[str, object]], *, old_shape: bool = False) -> Path:
    rt = repo / ".agents" / "coordinator" / "runtime"
    rt.mkdir(parents=True, exist_ok=True)
    p = rt / "board_ledger.jsonl"
    if old_shape:
        lines = [json.dumps(r) for r in rows]
    else:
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
        # Trigger every legacy/board write path that read-only must avoid:
        # 1) old-shape board_ledger.jsonl (no header line) so LedgerStore would convert/backup,
        # 2) old shared operator_state.json with NO project operator_state.json so
        #    loadOperatorState would carry over & write operator_state_carried_over.json,
        # 3) gh_meta_cache.json and native swarms in home/.gemini.
        _make_swarm(self.home, SWARM_ORDERS, self.orders)
        _make_swarm(self.home, SWARM_BILLING, self.billing)
        _write_ledger(
            self.billing,
            [
                _ledger_row("acme-org/orders-api", 101, title="Orders checkout bug"),
                _ledger_row("acme-org/billing-web", 102, title="Copied ticket", seen_on_board=True),
            ],
            old_shape=True,
        )
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        (rt / "gh_meta_cache.json").write_text(
            json.dumps({"issues": {}, "open_prs": [], "merged_prs": {}}),
            encoding="utf-8",
        )
        (self.data_dir / "operator_state.json").write_text(
            json.dumps(
                {
                    "pausedIssues": {"7": True},
                    "dismissedEscalations": {f"{SWARM_BILLING}:board:1": True},
                    "promotedPitfalls": {"latency:idle_handoff": True},
                    "scorecardActions": {},
                }
            ),
            encoding="utf-8",
        )
        plain_repo = make_repo(
            self.base / "uninitialized-repo",
            remote_url="https://github.com/acme-org/uninitialized-repo.git",
        )

        before = _snapshot_tree(self.base)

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
        self.assertFalse((rt / "operator_state.json").exists())
        self.assertFalse((self.data_dir / "operator_state_carried_over.json").exists())

        # Uninitialized project with no .agents/coordinator folder exits 0 and creates nothing.
        code_plain, out_plain, err_plain = self._run_audit("--json", repo=plain_repo)
        self.assertEqual(code_plain, 0, err_plain)
        self.assertFalse(json.loads(out_plain)["hasFindings"])
        self.assertFalse((plain_repo / ".agents").exists())

        code_plain_txt, _, err_plain_txt = self._run_audit(repo=plain_repo)
        self.assertEqual(code_plain_txt, 0, err_plain_txt)
        self.assertFalse((plain_repo / ".agents").exists())

        self.assertEqual(_snapshot_tree(self.base), before)

    def test_ac2_each_single_evidence_kind_excludes_row_with_control(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        control = _ledger_row(
            "acme-org/billing-web", 99, title="Unbacked control", seen_on_board=True
        )

        # 1a. Transitions only (transitions.jsonl) + control row
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 11), control])
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        payload = json.loads(out)
        self.assertEqual([r["issue"] for r in payload["historyRows"]], [99])
        read_labels = {item["label"] for item in payload["evidenceSources"]["read"]}
        self.assertIn("transitions.jsonl", read_labels)
        # Clean case with only evidenced row exits 0
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 11)])
        code0, out0, err0 = self._run_audit("--json")
        self.assertEqual(code0, 0, f"transitions-only should pass: {out0} {err0}")
        self.assertEqual(json.loads(out0)["historyRows"], [])
        (rt / "transitions.jsonl").unlink()

        # 1b. Transitions only in archive.jsonl + control row
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 16), control])
        (rt / "archive.jsonl").write_text(
            json.dumps(
                {
                    "archive_kind": "transition",
                    "seq": 2,
                    "ts": "2026-10-01T10:00:00Z",
                    "issue": 16,
                    "event": "PLAN_APPROVED",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        self.assertEqual([r["issue"] for r in json.loads(out)["historyRows"]], [99])
        (rt / "archive.jsonl").unlink()

        # 2. Pull requests only (gh_meta_cache open_prs) + control row
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 12), control])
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
        self.assertEqual(code, 1, err)
        self.assertEqual([r["issue"] for r in json.loads(out)["historyRows"]], [99])
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 12)])
        code0, out0, err0 = self._run_audit("--json")
        self.assertEqual(code0, 0, f"pull-requests-only should pass: {out0} {err0}")
        self.assertEqual(json.loads(out0)["historyRows"], [])
        (rt / "gh_meta_cache.json").unlink()

        # 3a. Tickets only (gh_meta_cache issues) + control row
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 13), control])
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
        self.assertEqual(code, 1, err)
        self.assertEqual([r["issue"] for r in json.loads(out)["historyRows"]], [99])
        (rt / "gh_meta_cache.json").unlink()

        # 3b. Tickets only (local Markdown ticket) + control row
        tickets_dir = self.billing / ".agents" / "coordinator" / "tickets"
        tickets_dir.mkdir(parents=True, exist_ok=True)
        (tickets_dir / "14-tax-export.md").write_text(
            "# 14: Tax export\n\n**Status:** open\n", encoding="utf-8"
        )
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 14), control])
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        self.assertEqual([r["issue"] for r in json.loads(out)["historyRows"]], [99])
        (tickets_dir / "14-tax-export.md").unlink()

        # 4. Merges only (archive MERGED + terminal tombstone, no open_prs or issues) + control row
        # with the same merged=True and prNumber flags in board_ledger.jsonl.
        merge_control = _ledger_row(
            "acme-org/billing-web", 99, merged=True, pr_number=999, seen_on_board=True
        )
        _write_ledger(
            self.billing,
            [
                _ledger_row("acme-org/billing-web", 15, gate=6, merged=True, pr_number=215),
                _ledger_row("acme-org/billing-web", 17, gate=6, merged=True, pr_number=217),
                merge_control,
            ],
        )
        (rt / "archive.jsonl").write_text(
            json.dumps(
                {
                    "archive_kind": "transition",
                    "seq": 5,
                    "ts": "2026-10-02T10:00:00Z",
                    "issue": 15,
                    "pr": 215,
                    "event": "MERGED",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (rt / "gh_meta_cache.json").write_text(
            json.dumps(
                {
                    "issues": {},
                    "open_prs": [],
                    "merged_prs": {},
                    "tombstones": {
                        "17": {
                            "terminal": True,
                            "merged_pr": 217,
                            "merged_at": "2026-10-03T10:00:00Z",
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        self.assertEqual([r["issue"] for r in json.loads(out)["historyRows"]], [99])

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

    def test_project_identity_edge_cases(self) -> None:
        # (a) empty/missing repoSlug on row with evidence -> not listed, not another_project;
        # without evidence -> no_evidence (not another_project)
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 21, "event": "PLAN_APPROVED"}
            )
            + "\n"
            + json.dumps(
                {"seq": 2, "ts": "2026-11-01T10:05:00Z", "issue": 22, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        # (b) SSH remote + case difference on repoSlug
        git(self.billing, "remote", "set-url", "origin", "git@github.com:acme-org/billing-web.git")
        _write_ledger(
            self.billing,
            [
                _ledger_row(None, 21),
                _ledger_row("Acme-Org/Billing-Web", 22),
                _ledger_row("", 23),
                _ledger_row("Acme-Org/Billing-Web", 24),
            ],
        )
        code, out, err = self._run_audit("--json")
        self.assertEqual(code, 1, err)
        rows = {r["issue"]: r for r in json.loads(out)["historyRows"]}
        self.assertEqual(set(rows.keys()), {23, 24})
        self.assertEqual(rows[23]["reasonCode"], "no_evidence")
        self.assertEqual(rows[24]["reasonCode"], "no_evidence")

        # (c) No origin remote: when rows carry multiple slugs, ownSlug is unknown so no row is
        # listed by name (row #33 without evidence is still listed as no_evidence).
        no_origin = make_repo(self.base / "no-origin-proj", remote_url="")
        nrt = no_origin / ".agents" / "coordinator" / "runtime"
        nrt.mkdir(parents=True, exist_ok=True)
        (nrt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 31, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            no_origin,
            [
                _ledger_row("local/no-origin-proj", 31),
                _ledger_row(None, 32),
                _ledger_row("acme-org/orders-api", 33),
            ],
        )
        code_no, out_no, err_no = self._run_audit("--json", repo=no_origin)
        self.assertEqual(code_no, 1, err_no)
        pn = json.loads(out_no)
        self.assertEqual(pn["repo"]["repoSlug"], "")
        rows_no = {r["issue"]: r for r in pn["historyRows"]}
        self.assertEqual(set(rows_no.keys()), {32, 33})
        self.assertEqual(rows_no[32]["reasonCode"], "no_evidence")
        self.assertEqual(rows_no[33]["reasonCode"], "no_evidence")

    def test_missing_cache_and_distinct_reasons_in_plain_text_and_json(self) -> None:
        # Project has its own row #102 (no evidence, no cache), foreign row #101 (orders-api),
        # and unknown work lane nit-orders (9_222_222), while #11 has a transition.
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            self.billing,
            [
                _ledger_row("acme-org/billing-web", 11),
                _ledger_row("acme-org/orders-api", 101, title="Foreign ticket"),
                _ledger_row("acme-org/billing-web", 102, title="Own ticket without cache"),
                _ledger_row(
                    "acme-org/billing-web",
                    9_222_222,
                    title="Workstream nit-orders",
                    worker_max_steps={"dev-nit-orders": 4},
                ),
            ],
        )
        code_text, out_text, err_text = self._run_audit()
        self.assertEqual(code_text, 1, err_text)
        # Plain text names read sources, absent sources, and per-row reasons.
        self.assertIn("transitions.jsonl", out_text)
        self.assertIn("gh_meta_cache.json", out_text)
        lines = out_text.splitlines()
        line_101 = next((ln for ln in lines if "101" in ln and "Foreign ticket" in ln), "")
        line_102 = next(
            (ln for ln in lines if "102" in ln and "Own ticket without cache" in ln), ""
        )
        line_lane = next((ln for ln in lines if "nit-orders" in ln), "")
        self.assertTrue(line_101, out_text)
        self.assertIn("another project", line_101.lower())
        self.assertIn("acme-org/orders-api", line_101)
        self.assertTrue(line_102, out_text)
        self.assertIn("no evidence found", line_102.lower())
        self.assertNotIn("another project", line_102.lower())
        self.assertTrue(line_lane, out_text)
        self.assertIn("swarm records", line_lane.lower())

        code_json, out_json, err_json = self._run_audit("--json")
        self.assertEqual(code_json, 1, err_json)
        payload = json.loads(out_json)
        read_labels = {item["label"] for item in payload["evidenceSources"]["read"]}
        absent_labels = {item["label"] for item in payload["evidenceSources"]["absent"]}
        self.assertIn("transitions.jsonl", read_labels)
        self.assertIn("gh_meta_cache.json", absent_labels)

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

    def test_ac5_ac7_scorecard_marks_hand_steps_whole_copy_and_terminal_fallback(self) -> None:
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

        # Steps 1-3 under "How to tell by hand today" with whole-copy state:
        old_data = {
            "pausedIssues": {},
            "dismissedEscalations": {
                f"{SWARM_BILLING}:board:1": True,
                f"{SWARM_ORDERS}:err:dev-7:12": True,
                "local-orders-api:board:4": True,
            },
            "promotedPitfalls": {
                "latency:idle_handoff": True,
                "area:checkout::CODE_BUG": True,
            },
            "scorecardActions": {"distill_ci_failure::73:333:sec": {"state": "done"}},
        }
        old_file = self.data_dir / "operator_state.json"
        old_file.write_text(json.dumps(old_data), encoding="utf-8")
        carried = self.data_dir / "operator_state_carried_over.json"
        carried.write_text(
            json.dumps({"projects": {str(self.billing.resolve()): {"hadStateFile": True}}}),
            encoding="utf-8",
        )
        # Whole copy in billing-web, plus billing-only and "constructor" (prototype guard)
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": dict(old_data["dismissedEscalations"]),
                "promotedPitfalls": {
                    **old_data["promotedPitfalls"],
                    "billing-only:CODE_BUG": True,
                    "constructor": True,
                },
                "scorecardActions": dict(old_data["scorecardActions"]),
            },
        )
        code1, out1, err1 = self._run_audit("--json")
        self.assertEqual(code1, 1, err1)
        p1 = json.loads(out1)
        self.assertTrue(p1["oldSharedFile"]["found"])
        self.assertEqual(p1["oldSharedFile"]["path"], str(old_file))
        self.assertIs(p1["oldSharedFile"]["hadStateFile"], True)
        self.assertEqual(
            {(m["field"], m["key"]) for m in p1["scorecardMarks"]},
            {
                ("promotedPitfalls", "latency:idle_handoff"),
                ("promotedPitfalls", "area:checkout::CODE_BUG"),
                ("scorecardActions", "distill_ci_failure::73:333:sec"),
            },
        )
        self.assertEqual(
            {b["key"] for b in p1["dismissedBanners"]},
            {f"{SWARM_ORDERS}:err:dev-7:12", "local-orders-api:board:4"},
        )

        # hadStateFile: false case
        carried.write_text(
            json.dumps({"projects": {str(self.billing.resolve()): {"hadStateFile": False}}}),
            encoding="utf-8",
        )
        code_f, out_f, err_f = self._run_audit("--json")
        self.assertEqual(code_f, 1, err_f)
        self.assertIs(json.loads(out_f)["oldSharedFile"]["hadStateFile"], False)

        # Terminal run without ANTIGRAVITY_EXECUTABLE_DATA_DIR:
        # discovers old file under ~/.gemini/<host>/...
        old_file.unlink()
        carried.unlink()
        term_data_dir = (
            self.home
            / ".gemini"
            / "host-app"
            / "sidecar_data"
            / "swarm-coordinator"
            / "board"
            / "data"
        )
        term_data_dir.mkdir(parents=True)
        (self.home / ".gemini" / "host-app" / "brain").mkdir(parents=True, exist_ok=True)
        term_old = term_data_dir / "operator_state.json"
        term_old.write_text(json.dumps(old_data), encoding="utf-8")
        with mock.patch.dict(os.environ, {"ANTIGRAVITY_EXECUTABLE_DATA_DIR": ""}):
            os.environ.pop("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None)
            code_term, out_term, err_term = self._run_audit("--json")
        self.assertEqual(code_term, 1, err_term)
        p_term = json.loads(out_term)
        self.assertEqual(p_term["oldSharedFile"]["path"], str(term_old))
        self.assertIsNone(p_term["oldSharedFile"]["hadStateFile"])
        self.assertEqual(
            {(m["field"], m["key"]) for m in p_term["scorecardMarks"]},
            {
                ("promotedPitfalls", "latency:idle_handoff"),
                ("promotedPitfalls", "area:checkout::CODE_BUG"),
                ("scorecardActions", "distill_ci_failure::73:333:sec"),
            },
        )

    def test_ac6_named_work_lanes_native_and_local_board(self) -> None:
        # 1. Native swarm case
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

        # 2. Local board only (no native swarms at all): runtime/members.json + runtime/board.jsonl
        local_repo = make_repo(
            self.base / "local-lane-proj",
            remote_url="https://github.com/acme-org/local-lane-proj.git",
        )
        lrt = local_repo / ".agents" / "coordinator" / "runtime"
        lrt.mkdir(parents=True, exist_ok=True)
        (lrt / "members.json").write_text(
            json.dumps(
                {
                    "title": "Local Board",
                    "members": {
                        "dev-nit-local": {"role": "dev", "model": "test", "state": "waiting"}
                    },
                }
            ),
            encoding="utf-8",
        )
        (lrt / "board.jsonl").write_text(
            json.dumps(
                {
                    "seq": 1,
                    "time": "2026-11-01 10:00:00 UTC",
                    "agent": "dev-nit-local",
                    "text": "working on nit-local",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            local_repo,
            [
                _ledger_row(
                    "acme-org/local-lane-proj",
                    9_333_333,
                    title="Workstream nit-local",
                    worker_max_steps={"dev-nit-local": 5},
                ),
                _ledger_row(
                    "acme-org/local-lane-proj",
                    9_444_444,
                    title="Workstream nit-missing",
                    worker_max_steps={"dev-nit-missing": 3},
                ),
            ],
        )
        code_l, out_l, err_l = self._run_audit("--json", repo=local_repo)
        self.assertEqual(code_l, 1, err_l)
        rows_l = json.loads(out_l)["historyRows"]
        self.assertEqual([r["workstreamSlug"] for r in rows_l], ["nit-missing"])
        self.assertEqual(rows_l[0]["reasonCode"], "unknown_work_lane")

    def test_ac9_unreadable_files_exit_2_and_bad_jsonl_line_skips_and_reports(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)

        # Single malformed line in board_ledger.jsonl and transitions.jsonl: skips, counts, reports.
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1})
            + "\n"
            + "{bad json line\n"
            + json.dumps(_ledger_row("acme-org/billing-web", 50))
            + "\n",
            encoding="utf-8",
        )
        tr_path = rt / "transitions.jsonl"
        tr_path.write_text(
            "{bad transition line\n"
            + json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 51, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        code_skip, out_skip, err_skip = self._run_audit("--json")
        self.assertEqual(code_skip, 1, err_skip)
        p_skip = json.loads(out_skip)
        self.assertTrue(p_skip["ok"])
        self.assertEqual(
            {(s["file"], s["count"]) for s in p_skip["skippedLines"]},
            {(str(ledger_path), 1), (str(tr_path), 1)},
        )
        self.assertEqual([r["issue"] for r in p_skip["historyRows"]], [50])

        code_skip_txt, out_skip_txt, _ = self._run_audit()
        self.assertEqual(code_skip_txt, 1)
        self.assertIn(str(ledger_path), out_skip_txt)
        self.assertIn(str(tr_path), out_skip_txt)
        self.assertIn("1", out_skip_txt)

        # Clean ledger; corrupt gh_meta_cache.json -> exit 2, ok: false, empty lists, names file.
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 50)])
        tr_path.unlink()
        cache_path = rt / "gh_meta_cache.json"
        cache_path.write_text("{corrupt cache", encoding="utf-8")
        code_c, out_c, err_c = self._run_audit("--json")
        self.assertEqual(code_c, 2)
        pc = json.loads(out_c)
        self.assertFalse(pc["ok"])
        self.assertEqual(pc["historyRows"], [])
        self.assertIn(str(cache_path), out_c + err_c)
        cache_path.unlink()

        # chmod 000 on evidence file (when not root) -> exit 2, ok: false, empty lists, names file.
        if os.geteuid() != 0:
            cache_path.write_text("{}", encoding="utf-8")
            cache_path.chmod(0o000)
            try:
                code_p, out_p, err_p = self._run_audit("--json")
                self.assertEqual(code_p, 2)
                pp = json.loads(out_p)
                self.assertFalse(pp["ok"])
                self.assertEqual(pp["historyRows"], [])
                self.assertIn(str(cache_path), out_p + err_p)
            finally:
                cache_path.chmod(0o644)
                cache_path.unlink()

        # Corrupt operator_state.json -> exit 2, ok: false, empty lists, names file.
        op_path = _write_operator_state(self.billing, {})
        op_path.write_text("{not json", encoding="utf-8")
        code_err, out_err, err_err = self._run_audit("--json")
        self.assertEqual(code_err, 2)
        pe = json.loads(out_err)
        self.assertFalse(pe["ok"])
        self.assertEqual(pe["historyRows"], [])
        self.assertIn(str(op_path), out_err + err_err)

        # Corrupt old shared operator_state.json -> exit 2, ok: false, empty lists, names file.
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
        code_old_err, out_old_err, err_old_err = self._run_audit("--json")
        self.assertEqual(code_old_err, 2)
        po = json.loads(out_old_err)
        self.assertFalse(po["ok"])
        self.assertEqual(po["historyRows"], [])
        self.assertIn(str(old_file), out_old_err + err_old_err)

    def test_ac10_linked_worktree_control_chars_replaced_and_no_write_flags(self) -> None:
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
        bad_banner = f"{SWARM_GONE}:err:\x1b[31m\nBannerKey"
        bad_mark = "area:\x07\nMarkKey"
        _write_operator_state(
            self.billing,
            {
                "pausedIssues": {},
                "dismissedEscalations": {bad_banner: True},
                "promotedPitfalls": {bad_mark: True},
                "scorecardActions": {},
            },
        )
        (self.data_dir / "operator_state.json").write_text(
            json.dumps({"promotedPitfalls": {bad_mark: True}}),
            encoding="utf-8",
        )
        # --repo-dir after subcommand, pointing to linked worktree
        code, out, err = run_cli(self.cli, ["audit-project-data", "--repo-dir", str(wt_dir)])
        self.assertEqual(code, 1, err)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("\x07", out)
        # Newlines in title, banner key, and mark key must not split their output line.
        row_lines = [ln for ln in out.splitlines() if "Evil" in ln]
        self.assertEqual(len(row_lines), 1, out)
        self.assertIn("Title Here", row_lines[0])
        banner_lines = [ln for ln in out.splitlines() if "BannerKey" in ln]
        self.assertEqual(len(banner_lines), 1, out)
        mark_lines = [ln for ln in out.splitlines() if "MarkKey" in ln]
        self.assertEqual(len(mark_lines), 1, out)

        # Help must expose the exact option set (no unguarded write options)
        help_res = subprocess.run(
            ["python3", str(Path(self.cli.__file__)), "audit-project-data", "--help"],
            capture_output=True,
            text=True,
            check=True,
        )
        for bad_flag in ("--fix", "--delete", "--clean", "--write", "--apply", "--force"):
            self.assertNotIn(bad_flag, help_res.stdout)
        found_opts = set(re.findall(r"(?<![A-Za-z0-9-])--?[A-Za-z0-9-]+", help_res.stdout))
        self.assertEqual(
            found_opts,
            {
                "-h",
                "--help",
                "--repo-dir",
                "--config-file",
                "--json",
                "--remove",
                "--report-fingerprint",
                "--remove-mark",
                "--remove-lane",
            },
        )
        before_no_fp = _snapshot_tree(self.base)
        code_no_fp, _, err_no_fp = run_cli(
            self.cli, ["audit-project-data", "--repo-dir", str(wt_dir), "--remove"]
        )
        self.assertEqual(code_no_fp, 2)
        self.assertIn("--report-fingerprint", err_no_fp)
        self.assertEqual(_snapshot_tree(self.base), before_no_fp)

    def test_b1_unreadable_settings_git_config_and_runtime_dir_exit_2(self) -> None:
        # (a) tickets_dir override in coordinator.json protects #5; corrupt or chmod-000
        # coordinator.json -> exit 2, ok: false, no lists, file named.
        backlog_dir = self.billing / "docs" / "backlog"
        backlog_dir.mkdir(parents=True, exist_ok=True)
        (backlog_dir / "5-custom-ticket.md").write_text("# 5: Custom ticket\n", encoding="utf-8")
        cfg_path = self.billing / ".agents" / "coordinator" / "coordinator.json"
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(json.dumps({"tickets_dir": "docs/backlog"}), encoding="utf-8")
        _write_ledger(self.billing, [_ledger_row("acme-org/billing-web", 5)])

        code0, out0, err0 = self._run_audit("--json")
        self.assertEqual(code0, 0, f"{out0} {err0}")

        cfg_path.write_text("{corrupt config", encoding="utf-8")
        code_bad, out_bad, err_bad = self._run_audit("--json")
        self.assertEqual(code_bad, 2)
        p_bad = json.loads(out_bad)
        self.assertFalse(p_bad["ok"])
        self.assertEqual(p_bad["historyRows"], [])
        self.assertEqual(p_bad["nameDiffersWithEvidence"], [])
        self.assertIn(str(cfg_path), out_bad + err_bad)

        if os.geteuid() != 0:
            cfg_path.write_text(json.dumps({"tickets_dir": "docs/backlog"}), encoding="utf-8")
            cfg_path.chmod(0o000)
            try:
                code_p, out_p, err_p = self._run_audit("--json")
                self.assertEqual(code_p, 2)
                pp = json.loads(out_p)
                self.assertFalse(pp["ok"])
                self.assertEqual(pp["historyRows"], [])
                self.assertIn(str(cfg_path), out_p + err_p)
            finally:
                cfg_path.chmod(0o644)

        # (b) Own rows #5 and #6 with transitions on file; chmod 000 .git/config -> exit 2
        cfg_path.write_text("{}", encoding="utf-8")
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 5, "event": "PLAN_APPROVED"}
            )
            + "\n"
            + json.dumps(
                {"seq": 2, "ts": "2026-11-01T10:05:00Z", "issue": 6, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            self.billing,
            [
                _ledger_row("acme-org/billing-web", 5),
                _ledger_row("acme-org/billing-web", 6),
            ],
        )
        self.assertEqual(self._run_audit("--json")[0], 0)
        git_cfg = self.billing / ".git" / "config"
        if os.geteuid() != 0:
            git_cfg.chmod(0o000)
            try:
                code_g, out_g, err_g = self._run_audit("--json")
                self.assertEqual(code_g, 2)
                pg = json.loads(out_g)
                self.assertFalse(pg["ok"])
                self.assertEqual(pg["historyRows"], [])
                self.assertEqual(pg["nameDiffersWithEvidence"], [])
                self.assertIn(str(git_cfg), out_g + err_g)
            finally:
                git_cfg.chmod(0o644)

        # (c) chmod 000 .agents/coordinator/runtime -> exit 2, ok: false, no lists
        if os.geteuid() != 0:
            rt.chmod(0o000)
            try:
                code_r, out_r, err_r = self._run_audit("--json")
                self.assertEqual(code_r, 2)
                pr = json.loads(out_r)
                self.assertFalse(pr["ok"])
                self.assertEqual(pr["historyRows"], [])
                self.assertIn(str(rt), out_r + err_r)
            finally:
                rt.chmod(0o755)

    def test_b2_renamed_repo_no_origin_and_evidenced_foreign_name_groups(self) -> None:
        # 1. Renamed repository + true foreign with evidence + plain foreign row:
        # origin is acme-org/billing-site, rows #5/#6 saved as acme-org/billing-web (with
        # transitions), #7 saved as acme-org/orders-api (also has transition #7 here),
        # #101 saved as acme-org/orders-api (no evidence here).
        renamed = make_repo(
            self.base / "billing-site",
            remote_url="https://github.com/acme-org/billing-site.git",
        )
        rrt = renamed / ".agents" / "coordinator" / "runtime"
        rrt.mkdir(parents=True, exist_ok=True)
        (rrt / "transitions.jsonl").write_text(
            "\n".join(
                json.dumps(
                    {
                        "seq": idx,
                        "ts": "2026-11-01T10:00:00Z",
                        "issue": iss,
                        "event": "PLAN_APPROVED",
                    }
                )
                for idx, iss in enumerate((5, 6, 7), start=1)
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            renamed,
            [
                _ledger_row("acme-org/billing-web", 5),
                _ledger_row("acme-org/billing-web", 6),
                _ledger_row("acme-org/orders-api", 7),
                _ledger_row("acme-org/orders-api", 101),
            ],
        )
        code, out, err = self._run_audit("--json", repo=renamed)
        self.assertEqual(code, 1, err)
        p = json.loads(out)
        self.assertEqual([r["issue"] for r in p["historyRows"]], [101])
        self.assertEqual(p["historyRows"][0]["reasonCode"], "another_project")
        diff = {r["issue"]: r for r in p["nameDiffersWithEvidence"]}
        self.assertEqual(set(diff.keys()), {5, 6, 7})
        for iss in (5, 6, 7):
            self.assertEqual(diff[iss]["reasonCode"], "name_differs_with_evidence")
            self.assertIn("check by hand", diff[iss]["reason"])

        code_txt, out_txt, _ = self._run_audit(repo=renamed)
        self.assertEqual(code_txt, 1)
        self.assertIn("check by hand", out_txt)

        # 2. No origin, folder renamed: rows carry local/old-folder, transitions on file -> exit 0.
        no_origin = make_repo(self.base / "new-folder", remote_url="")
        nrt = no_origin / ".agents" / "coordinator" / "runtime"
        nrt.mkdir(parents=True, exist_ok=True)
        (nrt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 5, "event": "PLAN_APPROVED"}
            )
            + "\n"
            + json.dumps(
                {"seq": 2, "ts": "2026-11-01T10:05:00Z", "issue": 6, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        _write_ledger(
            no_origin,
            [
                _ledger_row("local/old-folder", 5),
                _ledger_row("local/old-folder", 6),
            ],
        )
        code_n0, out_n0, err_n0 = self._run_audit("--json", repo=no_origin)
        self.assertEqual(code_n0, 0, f"{out_n0} {err_n0}")
        pn0 = json.loads(out_n0)
        self.assertEqual(pn0["repo"]["repoSlug"], "local/old-folder")
        self.assertEqual(pn0["historyRows"], [])
        self.assertEqual(pn0["nameDiffersWithEvidence"], [])

    def test_b4_no_origin_with_foreign_rows_lists_foreign_banners_and_lane(self) -> None:
        orders_repo = make_repo(
            self.base / "orders-api-b4",
            remote_url="https://github.com/acme-org/orders-api.git",
        )
        swarm_orders = "aaaaaaaa-9999-4999-8999-999999999999"
        _make_swarm(
            self.home,
            swarm_orders,
            orders_repo,
            members={
                "coordinator": {"conversation_id": swarm_orders, "role": "coordinator"},
                "dev-orders-lane": {
                    "conversation_id": "bbbbbbbb-9999-4999-8999-999999999999",
                    "role": "dev",
                },
            },
        )

        billing_no_origin = make_repo(self.base / "billing-web-b4", remote_url="")
        _write_ledger(
            billing_no_origin,
            [
                _ledger_row("acme-org/orders-api", 101),
                _ledger_row("acme-org/orders-api", 102),
                _ledger_row(
                    "acme-org/orders-api",
                    9_555_555,
                    title="Workstream orders-lane",
                    worker_max_steps={"dev-orders-lane": 4},
                ),
            ],
        )
        _write_operator_state(
            billing_no_origin,
            {
                "pausedIssues": {},
                "dismissedEscalations": {
                    f"{swarm_orders}:board:1": True,
                    f"{swarm_orders}:err:dev-2:3": True,
                },
                "promotedPitfalls": {},
                "scorecardActions": {},
            },
        )

        code, out, err = self._run_audit("--json", repo=billing_no_origin)
        self.assertEqual(code, 1, err)
        payload = json.loads(out)
        self.assertEqual(
            {b["key"] for b in payload["dismissedBanners"]},
            {f"{swarm_orders}:board:1", f"{swarm_orders}:err:dev-2:3"},
        )
        self.assertTrue(
            all(b["reasonCode"] == "other_project_swarm" for b in payload["dismissedBanners"])
        )
        rows = {r["issue"]: r for r in payload["historyRows"]}
        self.assertEqual(set(rows.keys()), {101, 102, 9_555_555})
        self.assertEqual(rows[101]["reasonCode"], "no_evidence")
        self.assertEqual(rows[102]["reasonCode"], "no_evidence")
        self.assertEqual(rows[9_555_555]["reasonCode"], "unknown_work_lane")
        self.assertEqual(payload["nameDiffersWithEvidence"], [])


if __name__ == "__main__":
    unittest.main()
