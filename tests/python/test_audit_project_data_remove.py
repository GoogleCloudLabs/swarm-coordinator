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

"""Behavioral tests for `coord_cli.py audit-project-data --remove`."""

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
REPO_ROOT = Path(__file__).resolve().parents[2]


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _runtime_snapshot(repo: Path) -> dict[str, str]:
    rt = repo / ".agents" / "coordinator" / "runtime"
    if not rt.exists():
        return {}
    return {p.name: _sha256(p) for p in sorted(rt.iterdir()) if p.is_file()}


def _ledger_row(
    slug: str,
    issue: int,
    *,
    title: str = "",
    worker_max_steps: dict[str, int] | None = None,
) -> dict[str, object]:
    return {
        "key": f"{slug}#{issue}",
        "repoSlug": slug,
        "issue": issue,
        "title": title or f"Ticket #{issue}",
        "gate": 2,
        "merged": False,
        "seenOnBoard": True,
        "workerMaxSteps": worker_max_steps or {},
        "workerQuota429": {},
    }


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
        "coordinator": {"conversation_id": swarm_id, "role": "coordinator", "killed": False},
        "dev-1": {
            "conversation_id": "11111111-1111-4111-8111-111111111111",
            "role": "dev",
            "killed": True,
        },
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


class AuditProjectDataRemoveTests(unittest.TestCase):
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

    def _fingerprint_from_text(self, out_text: str) -> str:
        m = re.search(r"^Report fingerprint:\s*([0-9a-f]{64})\s*$", out_text, re.MULTILINE)
        self.assertIsNotNone(m, f"Missing Report fingerprint line in:\n{out_text}")
        assert m is not None
        return m.group(1)

    def test_ac1_read_only_prints_fingerprint_and_leaves_files_byte_identical(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger = rt / "board_ledger.jsonl"
        ledger.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n",
            encoding="utf-8",
        )
        before = _runtime_snapshot(self.billing)

        code_txt, out_txt, err_txt = self._run_audit()
        self.assertEqual(code_txt, 1, err_txt)
        fp_txt = self._fingerprint_from_text(out_txt)

        code_json, out_json, err_json = self._run_audit("--json")
        self.assertEqual(code_json, 1, err_json)
        payload = json.loads(out_json)
        self.assertEqual(payload.get("reportFingerprint"), fp_txt)
        self.assertEqual(_runtime_snapshot(self.billing), before)

    def test_ac2_ac4_ac6_ac8_ac9_ac12_remove_with_copies_idempotent_and_preserves_hand_and_kept(
        self,
    ) -> None:
        _make_swarm(self.home, SWARM_ORDERS, self.orders)
        _make_swarm(self.home, SWARM_BILLING, self.billing)
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        kept_line = (
            '{"extra":"kept","issue":11,"repoSlug":"acme-org/billing-web",'
            '"key":"acme-org/billing-web#11"}'
        )
        hand_line = (
            '{"issue":11,"repoSlug":"acme-org/orders-api",'
            '"key":"acme-org/orders-api#11","title":"Hand check"}'
        )
        bad_line = "{malformed line preserved verbatim"
        foreign_line = json.dumps(
            _ledger_row("acme-org/orders-api", 101, title="Evil\x1b[31m\nForeign")
        )
        unbacked_line = json.dumps(_ledger_row("acme-org/billing-web", 102, title="No evidence"))
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            "\n".join(
                [
                    json.dumps({"ledgerFormat": 2, "rows": 4, "legacyImportedSlugs": []}),
                    kept_line,
                    bad_line,
                    foreign_line,
                    hand_line,
                    unbacked_line,
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        op_path = rt / "operator_state.json"
        op_path.write_text(
            json.dumps(
                {
                    "customKeep": {"x": 1},
                    "pausedIssues": {"11": True},
                    "dismissedEscalations": {
                        f"{SWARM_BILLING}:board:1": True,
                        f"{SWARM_ORDERS}:err:dev-7:3": True,
                        f"{SWARM_GONE}:board:9": True,
                    },
                    "promotedPitfalls": {"latency:idle_handoff": True},
                    "scorecardActions": {},
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        ledger_hash = _sha256(ledger_path)
        op_hash = _sha256(op_path)

        code_r, out_r, err_r = self._run_audit()
        self.assertEqual(code_r, 1, err_r)
        fp1 = self._fingerprint_from_text(out_r)

        code_rm, out_rm, err_rm = self._run_audit("--remove", "--report-fingerprint", fp1)
        self.assertEqual(code_rm, 0, err_rm)
        self.assertNotIn("\x1b", out_rm)
        self.assertIn("101", out_rm)
        self.assertIn("102", out_rm)
        self.assertIn(f"{SWARM_ORDERS}:err:dev-7:3", out_rm)
        self.assertIn(f"{SWARM_GONE}:board:9", out_rm)

        # Copies exist beside originals, are byte-identical to originals, and are printed.
        baks = sorted(p for p in rt.iterdir() if p.name.endswith(".bak"))
        self.assertEqual(len(baks), 2)
        ledger_baks = [p for p in baks if p.name.startswith("board_ledger.jsonl.")]
        op_baks = [p for p in baks if p.name.startswith("operator_state.json.")]
        self.assertEqual(len(ledger_baks), 1)
        self.assertEqual(len(op_baks), 1)
        self.assertEqual(_sha256(ledger_baks[0]), ledger_hash)
        self.assertEqual(_sha256(op_baks[0]), op_hash)
        self.assertIn(str(ledger_baks[0]), out_rm)
        self.assertIn(str(op_baks[0]), out_rm)
        # No lock files left behind inside runtime/.
        self.assertEqual(
            [p.name for p in rt.iterdir() if ".lock" in p.name or ".tmp." in p.name], []
        )

        # Kept lines, malformed line, hand-check row, own banner, and custom fields are preserved.
        after_lines = ledger_path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(after_lines[1], kept_line)
        self.assertEqual(after_lines[2], bad_line)
        self.assertEqual(after_lines[3], hand_line)
        self.assertEqual(len(after_lines), 4)
        after_op = json.loads(op_path.read_text(encoding="utf-8"))
        self.assertEqual(after_op["customKeep"], {"x": 1})
        self.assertEqual(after_op["pausedIssues"], {"11": True})
        self.assertEqual(
            list(after_op["dismissedEscalations"].keys()), [f"{SWARM_BILLING}:board:1"]
        )

        # Second run with fresh fingerprint removes nothing and makes NO second set of copies.
        code_r2, out_r2, _ = self._run_audit()
        self.assertEqual(code_r2, 1)  # check-by-hand row #11 still reported
        fp2 = self._fingerprint_from_text(out_r2)
        code_rm2, out_rm2, err_rm2 = self._run_audit("--remove", "--report-fingerprint", fp2)
        self.assertEqual(code_rm2, 0, err_rm2)
        self.assertEqual(sorted(p for p in rt.iterdir() if p.name.endswith(".bak")), baks)
        self.assertEqual(ledger_path.read_text(encoding="utf-8").splitlines()[3], hand_line)

    def test_ac3_refuses_on_changed_file_or_other_project_fingerprint(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n",
            encoding="utf-8",
        )
        _, out_b, _ = self._run_audit("--json")
        fp_b = json.loads(out_b)["reportFingerprint"]

        # Fingerprint from billing is refused on orders.
        ort = self.orders / ".agents" / "coordinator" / "runtime"
        ort.mkdir(parents=True, exist_ok=True)
        (ort / "board_ledger.jsonl").write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/billing-web", 101))
            + "\n",
            encoding="utf-8",
        )
        before_o = _runtime_snapshot(self.orders)
        code_o, _, err_o = self._run_audit(
            "--remove", "--report-fingerprint", fp_b, repo=self.orders
        )
        self.assertEqual(code_o, 2)
        self.assertIn("fingerprint", err_o.lower())
        self.assertEqual(_runtime_snapshot(self.orders), before_o)

        # File changed after report -> refuses and leaves nothing behind.
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 2, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 103))
            + "\n",
            encoding="utf-8",
        )
        before_b = _runtime_snapshot(self.billing)
        code_c, _, err_c = self._run_audit("--remove", "--report-fingerprint", fp_b)
        self.assertEqual(code_c, 2)
        self.assertIn("changed", err_c.lower())
        self.assertEqual(_runtime_snapshot(self.billing), before_b)

    def test_ac5_and_ruling2_named_scorecard_marks_and_named_work_lanes(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "operator_state.json").write_text(
            json.dumps(
                {
                    "promotedPitfalls": {
                        "latency:idle_handoff": True,
                        "area:cli::CODE_BUG": True,
                    },
                    "scorecardActions": {"distill_ci_failure::73": {"state": "done"}},
                }
            ),
            encoding="utf-8",
        )
        op_path = rt / "operator_state.json"
        op_path.write_text(
            json.dumps(
                {
                    "pausedIssues": {},
                    "dismissedEscalations": {},
                    "promotedPitfalls": {
                        "latency:idle_handoff": True,
                        "area:cli::CODE_BUG": True,
                        "billing-only": True,
                    },
                    "scorecardActions": {"distill_ci_failure::73": {"state": "done"}},
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            "\n".join(
                [
                    json.dumps({"ledgerFormat": 2, "rows": 2, "legacyImportedSlugs": []}),
                    json.dumps(
                        _ledger_row(
                            "acme-org/billing-web",
                            9_111_111,
                            title="Workstream nit-one",
                            worker_max_steps={"dev-nit-one": 4},
                        )
                    ),
                    json.dumps(
                        _ledger_row(
                            "acme-org/billing-web",
                            9_222_222,
                            title="Workstream nit-two",
                            worker_max_steps={"dev-nit-two": 6},
                        )
                    ),
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        # Without --remove-mark or --remove-lane, marks and lanes stay and no copies are made.
        _, out1, _ = self._run_audit("--json")
        fp1 = json.loads(out1)["reportFingerprint"]
        before = _runtime_snapshot(self.billing)
        code_noop, out_noop, err_noop = self._run_audit("--remove", "--report-fingerprint", fp1)
        self.assertEqual(code_noop, 0, err_noop)
        self.assertEqual(_runtime_snapshot(self.billing), before)
        self.assertIn("nothing", out_noop.lower())

        # Naming one mark and one lane removes only those two.
        code_named, _, err_named = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp1,
            "--remove-mark",
            "promotedPitfalls:latency:idle_handoff",
            "--remove-lane",
            "nit-one",
        )
        self.assertEqual(code_named, 0, err_named)
        after_op = json.loads(op_path.read_text(encoding="utf-8"))
        self.assertNotIn("latency:idle_handoff", after_op["promotedPitfalls"])
        self.assertIn("area:cli::CODE_BUG", after_op["promotedPitfalls"])
        self.assertIn("billing-only", after_op["promotedPitfalls"])
        self.assertIn("distill_ci_failure::73", after_op["scorecardActions"])
        after_ledger = ledger_path.read_text(encoding="utf-8")
        self.assertNotIn("nit-one", after_ledger)
        self.assertIn("nit-two", after_ledger)

    def test_ac7_ac10_ac11_refuses_when_board_process_or_live_swarm_or_unreadable_file(
        self,
    ) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n",
            encoding="utf-8",
        )
        _, out1, _ = self._run_audit("--json")
        fp1 = json.loads(out1)["reportFingerprint"]

        # 1. Live board sidecar process in same HOME/data_dir refuses and leaves runtime untouched.
        proc = subprocess.Popen(
            [
                "node",
                "-e",
                "setTimeout(() => {}, 15000)",
                str(REPO_ROOT / "sidecars" / "board" / "main.mjs"),
            ],
            cwd=str(self.billing),
            env=os.environ,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(
            lambda: (proc.terminate(), proc.wait(timeout=5)) if proc.poll() is None else None
        )
        before_proc = _runtime_snapshot(self.billing)
        code_p, _, err_p = self._run_audit("--remove", "--report-fingerprint", fp1)
        proc.terminate()
        proc.wait(timeout=5)
        self.assertEqual(code_p, 2)
        self.assertIn("board", err_p.lower())
        self.assertEqual(_runtime_snapshot(self.billing), before_proc)

        # 2. Live native swarm on this project refuses and names the swarm.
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
                "dev-42": {
                    "conversation_id": "44444444-4444-4444-8444-444444444444",
                    "role": "dev",
                    "killed": False,
                    "wake_mode": "working",
                },
            },
            board_lines=[
                {
                    "seq": 1,
                    "ts": "2026-11-01T10:00:00Z",
                    "agent": "coordinator",
                    "kind": "brief",
                    "text": f"[#42] @dev-42 WORKSPACE_PATH: {self.billing}",
                }
            ],
        )
        _, out_sw, _ = self._run_audit("--json")
        fp_sw = json.loads(out_sw)["reportFingerprint"]
        before_sw = _runtime_snapshot(self.billing)
        code_sw, _, err_sw = self._run_audit("--remove", "--report-fingerprint", fp_sw)
        self.assertEqual(code_sw, 2)
        self.assertIn(SWARM_BILLING, err_sw)
        self.assertEqual(_runtime_snapshot(self.billing), before_sw)

        # Retire the swarm, then break an evidence file -> refuses (exit 2), names file.
        _make_swarm(self.home, SWARM_BILLING, self.billing)
        (rt / "gh_meta_cache.json").write_text("{corrupt", encoding="utf-8")
        before_corrupt = _runtime_snapshot(self.billing)
        code_cor, _, err_cor = self._run_audit("--remove", "--report-fingerprint", fp1)
        self.assertEqual(code_cor, 2)
        self.assertIn("gh_meta_cache.json", err_cor)
        self.assertEqual(_runtime_snapshot(self.billing), before_corrupt)

    def test_ac10_linked_worktree_removal_writes_only_in_main_runtime(self) -> None:
        wt_dir = self.base / "billing-wt"
        git(self.billing, "worktree", "add", "-q", "-b", "feat/9-check", str(wt_dir))
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n",
            encoding="utf-8",
        )
        code_r, out_r, err_r = self._run_audit("--json", repo=wt_dir)
        self.assertEqual(code_r, 1, err_r)
        fp = json.loads(out_r)["reportFingerprint"]

        code_rm, _, err_rm = self._run_audit("--remove", "--report-fingerprint", fp, repo=wt_dir)
        self.assertEqual(code_rm, 0, err_rm)
        baks = [p for p in rt.iterdir() if p.name.endswith(".bak")]
        self.assertEqual(len(baks), 1)
        self.assertFalse((wt_dir / ".agents" / "coordinator" / "runtime").exists())


if __name__ == "__main__":
    unittest.main()
