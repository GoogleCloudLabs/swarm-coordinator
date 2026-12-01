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

"""Behavioral CLI tests for `coord_cli.py audit-project-data --remove`."""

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
SWARM_UNKNOWN = "cccccccc-3333-4333-8333-333333333333"
SWARM_GONE = "dddddddd-4444-4444-8444-444444444444"
REPO_ROOT = Path(__file__).resolve().parents[2]
CLEAN_PROCS_SEAM = (
    "{ processProbe: () => ({ ok: true, processes: [{ pid: process.pid, "
    "uid: typeof process.getuid === 'function' ? process.getuid() : 0, "
    "args: ['node', '--test'], cmdline: 'node --test', cwd: process.cwd(), "
    "env: { HOME: process.env.HOME || '' } }] }) }"
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _snapshot_tree(*roots: Path) -> dict[str, tuple[str, str, int]]:
    """Capture (kind, sha256-or-link-target-or-unreadable, mode) across every entry."""
    out: dict[str, tuple[str, str, int]] = {}
    for root in roots:
        if not root.exists():
            continue
        out[str(root)] = ("dir", "", root.lstat().st_mode)
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dp = Path(dirpath)
            for name in sorted(dirnames) + sorted(filenames):
                p = dp / name
                st = p.lstat()
                if p.is_symlink():
                    out[str(p)] = ("symlink", os.readlink(p), st.st_mode)
                elif p.is_dir():
                    out[str(p)] = ("dir", "", st.st_mode)
                else:
                    try:
                        val = _sha256_bytes(p.read_bytes())
                    except PermissionError:
                        val = f"unreadable:{st.st_size}"
                    out[str(p)] = ("file", val, st.st_mode)
    return out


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
    repo: Path | None,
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
    default_msgs = (
        [
            {
                "seq": 1,
                "ts": "2026-11-01T10:00:00Z",
                "agent": "coordinator",
                "kind": "brief",
                "text": f"[#1] @dev-1 WORKSPACE_PATH: {repo}",
            }
        ]
        if repo
        else []
    )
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

    def _run_audit(
        self,
        *extra: str,
        repo: Path | None = None,
        seam_js_opts: str | None = None,
    ) -> tuple[int, str, str]:
        target = repo or self.billing
        if seam_js_opts is None:
            return run_cli(self.cli, ["--repo-dir", str(target), "audit-project-data", *extra])
        orig_run = subprocess.run

        def _wrapped(cmd, *args, **kwargs):
            if (
                isinstance(cmd, list)
                and len(cmd) >= 3
                and str(cmd[1]).endswith("main.mjs")
                and "--audit-project-data" in cmd
            ):
                node_bin = cmd[0]
                main_mjs = cmd[1]
                cli_args = cmd[2:]
                js = (
                    f"import {{ runAuditCli }} from {json.dumps(Path(main_mjs).as_uri())};"
                    f"const rc = await runAuditCli({json.dumps(cli_args)}, {seam_js_opts});"
                    "process.exit(rc);"
                )
                return orig_run([node_bin, "--input-type=module", "-e", js], *args, **kwargs)
            return orig_run(cmd, *args, **kwargs)

        with mock.patch.object(self.cli.subprocess, "run", side_effect=_wrapped):
            return run_cli(self.cli, ["--repo-dir", str(target), "audit-project-data", *extra])

    def _fingerprint_from_text(self, out_text: str) -> str:
        m = re.search(r"^Report fingerprint:\s*([0-9a-f]{64})\s*$", out_text, re.MULTILINE)
        self.assertIsNotNone(m, f"Missing Report fingerprint line in:\n{out_text}")
        assert m is not None
        return m.group(1)

    def test_ac1_clean_and_dirty_read_only_print_fingerprint_and_reject_unguarded_flags(
        self,
    ) -> None:
        # Clean project (exit 0) also prints Report fingerprint in plain text and JSON.
        before_clean = _snapshot_tree(self.base)
        code0, out0, err0 = self._run_audit()
        self.assertEqual(code0, 0, err0)
        fp0_txt = self._fingerprint_from_text(out0)
        code0_j, out0_j, err0_j = self._run_audit("--json")
        self.assertEqual(code0_j, 0, err0_j)
        self.assertEqual(json.loads(out0_j).get("reportFingerprint"), fp0_txt)
        self.assertEqual(_snapshot_tree(self.base), before_clean)

        # Unguarded options without --remove or blank/bad fingerprints are refused cleanly.
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "board_ledger.jsonl").write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n",
            encoding="utf-8",
        )
        before_dirty = _snapshot_tree(self.base)
        for bad_args in (
            ("--remove-mark", "promotedPitfalls:x"),
            ("--remove-lane", "nit-x"),
            ("--report-fingerprint", fp0_txt),
            ("--remove", "--report-fingerprint", ""),
            ("--remove", "--report-fingerprint", "   "),
            ("--remove", "--report-fingerprint", "not-hex"),
        ):
            rc, _, err = self._run_audit(*bad_args)
            self.assertEqual(rc, 2, f"Expected exit 2 for {bad_args}, got {rc}: {err}")
            self.assertEqual(_snapshot_tree(self.base), before_dirty)

    def test_ac2_ac4_ac6_ac8_ac9_ac12_byte_for_byte_removal_copies_idempotence_and_sanitization(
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
        header_line = (
            b'{"ledgerFormat":2,"rows":4,"legacyImportedSlugs":["acme-org/billing-web"]}\n'
        )
        kept_line = (
            b'{"extra":"kept","issue":11,"repoSlug":"acme-org/billing-web",'
            b'"key":"acme-org/billing-web#11"}\n'
        )
        blank_line = b"\n"
        bad_bytes_line = b"{malformed-" + b"\xff\xfe" + b"\n"
        foreign_line = (
            json.dumps(
                _ledger_row("acme-org/orders-api", 101, title="Evil\x1b[31m\nForeign")
            ).encode("utf-8")
            + b"\n"
        )
        hand_line = (
            b'{"issue":11,"repoSlug":"acme-org/orders-api",'
            b'"key":"acme-org/orders-api#11","title":"Hand check"}\n'
        )
        unbacked_line = (
            json.dumps(_ledger_row("acme-org/billing-web", 102, title="No evidence")).encode(
                "utf-8"
            )
            + b"\n"
        )
        orig_ledger_bytes = (
            header_line
            + kept_line
            + blank_line
            + bad_bytes_line
            + foreign_line
            + hand_line
            + unbacked_line
        )
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_bytes(orig_ledger_bytes)

        orig_op_bytes = (
            "{\n"
            '  "customKeep": { "b": 2, "a": 1 },\n'
            '  "pausedIssues": { "11": true },\n'
            '  "dismissedEscalations": {\n'
            f'    "{SWARM_BILLING}:board:1": true,\n'
            '    "local-billing-web:board:2": true,\n'
            f'    "{SWARM_ORDERS}:err:dev-7:3": true,\n'
            '    "local-orders-api:board:4": true,\n'
            '    "no-colon-banner": true,\n'
            f'    "{SWARM_GONE}:board:9": true\n'
            "  },\n"
            '  "promotedPitfalls": { "latency:idle_handoff": true },\n'
            '  "scorecardActions": {}\n'
            "}\n"
        ).encode()
        op_path = rt / "operator_state.json"
        op_path.write_bytes(orig_op_bytes)

        ledger_hash = _sha256_bytes(orig_ledger_bytes)
        op_hash = _sha256_bytes(orig_op_bytes)

        code_r, out_r, err_r = self._run_audit()
        self.assertEqual(code_r, 1, err_r)
        fp1 = self._fingerprint_from_text(out_r)

        code_rm, out_rm, err_rm = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp1,
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_rm, 0, err_rm)
        self.assertNotIn("\x1b", out_rm)
        self.assertIn("acme-org/orders-api#101", out_rm)
        self.assertIn("acme-org/billing-web#102", out_rm)
        self.assertIn("another project", out_rm)
        self.assertIn("no evidence found", out_rm)
        self.assertIn(f"{SWARM_ORDERS}:err:dev-7:3", out_rm)
        self.assertIn("local-orders-api:board:4", out_rm)
        self.assertIn("no-colon-banner", out_rm)
        self.assertIn(f"{SWARM_GONE}:board:9", out_rm)
        self.assertNotIn(f"{SWARM_BILLING}:board:1", out_rm)
        self.assertNotIn("local-billing-web:board:2", out_rm)

        baks = sorted(p for p in rt.iterdir() if p.name.endswith(".bak"))
        self.assertEqual(len(baks), 2)
        ledger_bak = next(p for p in baks if p.name.startswith("board_ledger.jsonl."))
        op_bak = next(p for p in baks if p.name.startswith("operator_state.json."))
        self.assertEqual(_sha256_bytes(ledger_bak.read_bytes()), ledger_hash)
        self.assertEqual(_sha256_bytes(op_bak.read_bytes()), op_hash)
        self.assertIn(str(ledger_bak), out_rm)
        self.assertIn(str(op_bak), out_rm)
        self.assertEqual(
            sorted(p.name for p in rt.iterdir()),
            sorted(
                [
                    "board_ledger.jsonl",
                    "operator_state.json",
                    "runtime.lock",
                    "transitions.jsonl",
                    ledger_bak.name,
                    op_bak.name,
                ]
            ),
        )

        # Exact byte-for-byte comparison of both rewritten files.
        expected_ledger = (
            b'{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":["acme-org/billing-web"]}\n'
            + kept_line
            + blank_line
            + bad_bytes_line
            + hand_line
        )
        self.assertEqual(ledger_path.read_bytes(), expected_ledger)
        expected_op = (
            "{\n"
            '  "customKeep": { "b": 2, "a": 1 },\n'
            '  "pausedIssues": { "11": true },\n'
            '  "dismissedEscalations": {\n'
            f'    "{SWARM_BILLING}:board:1": true,\n'
            '    "local-billing-web:board:2": true\n'
            "  },\n"
            '  "promotedPitfalls": { "latency:idle_handoff": true },\n'
            '  "scorecardActions": {}\n'
            "}\n"
        ).encode()
        self.assertEqual(op_path.read_bytes(), expected_op)

        # Second run with fresh fingerprint removes nothing, makes no copies, leaves tree identical.
        snap_before_2 = _snapshot_tree(self.base)
        code_r2, out_r2, _ = self._run_audit()
        self.assertEqual(code_r2, 1)
        fp2 = self._fingerprint_from_text(out_r2)
        code_rm2, out_rm2, err_rm2 = self._run_audit(
            "--remove", "--report-fingerprint", fp2, "--json"
        )
        self.assertEqual(code_rm2, 0, err_rm2)
        p2 = json.loads(out_rm2)
        self.assertFalse(p2["removed"])
        self.assertEqual(p2["copies"], [])
        self.assertEqual(p2["removedItems"]["historyRows"], [])
        self.assertEqual(p2["removedItems"]["dismissedBanners"], [])
        self.assertEqual(_snapshot_tree(self.base), snap_before_2)

        # Re-running with old fp1 refuses (exit 2) and leaves tree identical.
        code_old_fp, _, err_old_fp = self._run_audit("--remove", "--report-fingerprint", fp1)
        self.assertEqual(code_old_fp, 2)
        self.assertIn("fingerprint", err_old_fp.lower())
        self.assertEqual(_snapshot_tree(self.base), snap_before_2)

    def test_ac3_refuses_on_changed_file_other_project_or_mid_window_mutation(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        orig_ledger = (
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n"
        ).encode()
        ledger_path.write_bytes(orig_ledger)
        op_path = rt / "operator_state.json"
        orig_op = json.dumps({"dismissedEscalations": {f"{SWARM_GONE}:board:9": True}}).encode()
        op_path.write_bytes(orig_op)
        _, out_b, _ = self._run_audit("--json")
        fp_b = json.loads(out_b)["reportFingerprint"]

        # Fingerprint from billing refused on orders.
        ort = self.orders / ".agents" / "coordinator" / "runtime"
        ort.mkdir(parents=True, exist_ok=True)
        (ort / "board_ledger.jsonl").write_text(
            json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/billing-web", 101))
            + "\n",
            encoding="utf-8",
        )
        snap_o = _snapshot_tree(self.base)
        code_o, _, err_o = self._run_audit(
            "--remove", "--report-fingerprint", fp_b, repo=self.orders
        )
        self.assertEqual(code_o, 2)
        self.assertIn("fingerprint", err_o.lower())
        self.assertEqual(_snapshot_tree(self.base), snap_o)

        # Mid-window mutation via seam (after audit, before rename): both files keep exact bytes,
        # zero copies, exact runtime listing, exit 2.
        extra = '{"key":"acme-org/billing-web#77","repoSlug":"acme-org/billing-web","issue":77}\n'
        mid_ledger = orig_ledger + extra.encode()
        seam_sync = (
            "{ processProbe: () => ({ ok: true, processes: [{ pid: process.pid, "
            "uid: 0, args: ['node', '--test'], cmdline: 'node --test', "
            "cwd: process.cwd(), env: { HOME: process.env.HOME || '' } }] }), "
            "ioHooks: { afterAudit() { "
            "const req = process.getBuiltinModule('node:fs'); "
            f"req.appendFileSync({json.dumps(str(ledger_path))}, {json.dumps(extra)}); "
            "} } }"
        )
        code_m, out_m, err_m = self._run_audit(
            "--remove", "--report-fingerprint", fp_b, "--json", seam_js_opts=seam_sync
        )
        self.assertEqual(code_m, 2)
        payload_m = json.loads(out_m)
        self.assertFalse(payload_m["ok"])
        self.assertEqual(payload_m.get("copies", []), [])
        self.assertRegex(
            payload_m["errors"][0]["message"],
            r"(?i)changed between|modified between|changed since",
        )
        self.assertEqual(ledger_path.read_bytes(), mid_ledger)
        self.assertEqual(op_path.read_bytes(), orig_op)
        self.assertEqual(
            sorted(p.name for p in rt.iterdir()),
            ["board_ledger.jsonl", "operator_state.json"],
        )
        _ = err_m

    def test_ac3_after_copy_before_rename_change_refuses_and_keeps_copies(self) -> None:
        for kind in ("ledger", "state"):
            proj = make_repo(
                self.base / f"after-copy-{kind}",
                remote_url="https://github.com/acme-org/billing-web.git",
            )
            rt = proj / ".agents" / "coordinator" / "runtime"
            rt.mkdir(parents=True, exist_ok=True)
            ledger_path = rt / "board_ledger.jsonl"
            op_path = rt / "operator_state.json"
            orig_ledger = (
                b'{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n'
                b'{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
            )
            orig_op = json.dumps(
                {"dismissedEscalations": {f"{SWARM_GONE}:board:9": True}}, indent=2
            ).encode()
            ledger_path.write_bytes(orig_ledger)
            op_path.write_bytes(orig_op)

            _, out_r, _ = self._run_audit("--json", repo=proj)
            fp = json.loads(out_r)["reportFingerprint"]

            extra = (
                '{"key":"acme-org/billing-web#78","repoSlug":"acme-org/billing-web","issue":78}\n'
            )
            new_op = json.dumps(
                {
                    "dismissedEscalations": {
                        f"{SWARM_GONE}:board:9": True,
                        f"{SWARM_GONE}:board:11": True,
                    }
                },
                indent=2,
            )
            target_str = json.dumps(str(ledger_path if kind == "ledger" else op_path))
            payload_str = json.dumps(extra if kind == "ledger" else new_op)
            op_fn = "appendFileSync" if kind == "ledger" else "writeFileSync"
            seam = (
                "{ processProbe: () => ({ ok: true, processes: [{ pid: process.pid, "
                "uid: 0, args: ['node', '--test'], cmdline: 'node --test', "
                "cwd: process.cwd(), env: { HOME: process.env.HOME || '' } }] }), "
                "ioHooks: { beforeRename() { "
                "const nfs = process.getBuiltinModule('node:fs'); "
                f"if (!globalThis.__mut_{kind}) {{ globalThis.__mut_{kind} = true; "
                f"nfs.{op_fn}({target_str}, {payload_str}); }} "
                "} } }"
            )
            code, out, err = self._run_audit(
                "--remove", "--report-fingerprint", fp, repo=proj, seam_js_opts=seam
            )
            self.assertEqual(code, 2)
            combined = out + "\n" + err
            self.assertRegex(combined, r"(?i)changed|modified")
            baks = sorted(p for p in rt.iterdir() if p.name.endswith(".bak"))
            self.assertEqual(len(baks), 2)
            for bak in baks:
                self.assertIn(str(bak), combined)
            expected_ledger = orig_ledger + extra.encode() if kind == "ledger" else orig_ledger
            expected_op = new_op.encode() if kind == "state" else orig_op
            self.assertEqual(ledger_path.read_bytes(), expected_ledger)
            self.assertEqual(op_path.read_bytes(), expected_op)
            self.assertEqual(
                sorted(p.name for p in rt.iterdir()),
                sorted(
                    [
                        "board_ledger.jsonl",
                        "operator_state.json",
                        "runtime.lock",
                        baks[0].name,
                        baks[1].name,
                    ]
                ),
            )

    def test_ac5_and_ruling2_named_marks_and_lanes_including_ambiguous_and_unlisted(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "operator_state.json").write_text(
            json.dumps(
                {
                    "promotedPitfalls": {
                        "latency:idle_handoff": True,
                        "area:cli::CODE_BUG": True,
                        "shared-key": True,
                    },
                    "scorecardActions": {
                        "distill_ci_failure::73": {"state": "done"},
                        "shared-key": {"state": "done"},
                    },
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
                        "shared-key": True,
                        "billing-only": True,
                    },
                    "scorecardActions": {
                        "distill_ci_failure::73": {"state": "done"},
                        "shared-key": {"state": "done"},
                    },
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
                    json.dumps({"ledgerFormat": 2, "rows": 3, "legacyImportedSlugs": []}),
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
                    json.dumps(
                        _ledger_row(
                            "acme-org/billing-web",
                            9_333_333,
                            title="Workstream nit-three",
                            worker_max_steps={"dev-nit-three": 8},
                        )
                    ),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        _, out1, _ = self._run_audit("--json")
        fp1 = json.loads(out1)["reportFingerprint"]
        snap_before = _snapshot_tree(self.base)

        # Without --remove-mark / --remove-lane -> nothing removed, no copies.
        code_noop, out_noop, err_noop = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp1,
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_noop, 0, err_noop)
        self.assertIn("nothing", out_noop.lower())
        self.assertEqual(_snapshot_tree(self.base), snap_before)

        # Refusals by name: unlisted billing-only, nit-nowhere, ambiguous bare shared-key, mix.
        for bad_flags, expected_name in (
            (["--remove-mark", "promotedPitfalls:billing-only"], "billing-only"),
            (["--remove-lane", "nit-nowhere"], "nit-nowhere"),
            (["--remove-mark", "shared-key"], "shared-key"),
            (
                ["--remove-mark", "latency:idle_handoff", "--remove-mark", "billing-only"],
                "billing-only",
            ),
        ):
            rc, _, err = self._run_audit(
                "--remove",
                "--report-fingerprint",
                fp1,
                *bad_flags,
                seam_js_opts=CLEAN_PROCS_SEAM,
            )
            self.assertEqual(rc, 2)
            self.assertIn(expected_name, err)
            self.assertEqual(_snapshot_tree(self.base), snap_before)

        # Two marks + two lanes + qualified shared-key in one run.
        code_ok, out_ok, err_ok = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp1,
            "--remove-mark",
            "promotedPitfalls:latency:idle_handoff",
            "--remove-mark",
            "scorecardActions:distill_ci_failure::73",
            "--remove-mark",
            "promotedPitfalls:shared-key",
            "--remove-lane",
            "nit-one",
            "--remove-lane",
            "nit-two",
            "--json",
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_ok, 0, err_ok)
        res_ok = json.loads(out_ok)
        self.assertEqual(
            {(m["field"], m["key"]) for m in res_ok["removedItems"]["scorecardMarks"]},
            {
                ("promotedPitfalls", "latency:idle_handoff"),
                ("scorecardActions", "distill_ci_failure::73"),
                ("promotedPitfalls", "shared-key"),
            },
        )
        self.assertEqual(
            [w["workstreamSlug"] for w in res_ok["removedItems"]["workLanes"]],
            ["nit-one", "nit-two"],
        )
        after_op = json.loads(op_path.read_text(encoding="utf-8"))
        self.assertEqual(
            set(after_op["promotedPitfalls"].keys()), {"area:cli::CODE_BUG", "billing-only"}
        )
        self.assertEqual(set(after_op["scorecardActions"].keys()), {"shared-key"})
        self.assertNotIn("nit-one", ledger_path.read_text(encoding="utf-8"))
        self.assertNotIn("nit-two", ledger_path.read_text(encoding="utf-8"))
        self.assertIn("nit-three", ledger_path.read_text(encoding="utf-8"))

    def test_ac7_ac10_ac11_board_seam_live_swarm_42_and_corrupt_or_unreadable_targets(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        ledger_path.write_text(
            json.dumps({"ledgerFormat": 2, "rows": 2, "legacyImportedSlugs": []})
            + "\n"
            + json.dumps(_ledger_row("acme-org/orders-api", 101))
            + "\n"
            + json.dumps(_ledger_row("acme-org/billing-web", 42))
            + "\n",
            encoding="utf-8",
        )
        op_path = rt / "operator_state.json"
        op_path.write_text('{"dismissedEscalations":{}}\n', encoding="utf-8")
        _, out1, _ = self._run_audit("--json")
        fp1 = json.loads(out1)["reportFingerprint"]
        snap_before = _snapshot_tree(self.base)

        # 1. Board sidecar up via single processProbe seam (no real spawned long-lived process).
        board_cmd = json.dumps(f"node {REPO_ROOT}/sidecars/board/main.mjs")
        board_env = json.dumps(
            {"HOME": str(self.home), "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(self.data_dir)}
        )
        board_up_seam = (
            "{ processProbe: () => ({ ok: true, processes: [{ pid: 999904, "
            f"uid: process.getuid(), cmdline: {board_cmd}, "
            f"cwd: {json.dumps(str(self.billing))}, "
            f"env: {board_env} }}] }}) }}"
        )
        code_b, _, err_b = self._run_audit(
            "--remove", "--report-fingerprint", fp1, seam_js_opts=board_up_seam
        )
        self.assertEqual(code_b, 2)
        self.assertIn("board sidecar", err_b.lower())
        self.assertIn("Review & clean up…", err_b)
        self.assertEqual(_snapshot_tree(self.base), snap_before)

        code_bj, out_bj, _ = self._run_audit(
            "--remove", "--report-fingerprint", fp1, "--json", seam_js_opts=board_up_seam
        )
        self.assertEqual(code_bj, 2)
        payload_bj = json.loads(out_bj)
        self.assertEqual(payload_bj["ok"], False)
        self.assertIn("Review & clean up…", payload_bj["errors"][0]["message"])
        self.assertEqual(_snapshot_tree(self.base), snap_before)

        # 2. Live swarm on billing with #42 named only on its board -> lists #42, refuses.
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
        p_sw = json.loads(out_sw)
        self.assertTrue(any(r["issue"] == 42 for r in p_sw["historyRows"]))
        snap_sw = _snapshot_tree(self.base)
        code_sw, _, err_sw = self._run_audit(
            "--remove",
            "--report-fingerprint",
            p_sw["reportFingerprint"],
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_sw, 2)
        self.assertRegex(
            err_sw,
            rf"(?i){re.escape(SWARM_BILLING)}.*run.*again.*when.*(?:ended|finished)",
        )
        self.assertEqual(_snapshot_tree(self.base), snap_sw)

        # Retire swarm, then test corrupt operator_state.json and chmod 000 on target files.
        _make_swarm(self.home, SWARM_BILLING, self.billing)
        op_path.write_text("{corrupt", encoding="utf-8")
        snap_cor = _snapshot_tree(self.base)
        code_cor, _, err_cor = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp1,
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_cor, 2)
        self.assertIn("operator_state.json", err_cor)
        self.assertEqual(_snapshot_tree(self.base), snap_cor)

        if os.geteuid() != 0:
            op_path.write_text('{"dismissedEscalations":{}}\n', encoding="utf-8")
            op_path.chmod(0o000)
            try:
                snap_perm = _snapshot_tree(self.base)
                code_p, _, err_p = self._run_audit(
                    "--remove",
                    "--report-fingerprint",
                    fp1,
                    seam_js_opts=CLEAN_PROCS_SEAM,
                )
                self.assertEqual(code_p, 2)
                self.assertIn("operator_state.json", err_p)
                self.assertEqual(_snapshot_tree(self.base), snap_perm)
            finally:
                op_path.chmod(0o644)
            self.assertEqual(op_path.read_text(encoding="utf-8"), '{"dismissedEscalations":{}}\n')

    def test_ac10_linked_worktree_removal_writes_only_in_main_runtime(self) -> None:
        wt_dir = self.base / "billing-wt"
        git(self.billing, "worktree", "add", "-q", "-b", "feat/9-check", str(wt_dir))
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        orig_bytes = (
            b'{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":[]}\n'
            b'{"key":"acme-org/billing-web#11","repoSlug":"acme-org/billing-web","issue":11}\n'
            b'{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
        )
        ledger_path.write_bytes(orig_bytes)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        wt_before = _snapshot_tree(wt_dir)

        code_r, out_r, err_r = self._run_audit("--json", repo=wt_dir)
        self.assertEqual(code_r, 1, err_r)
        fp = json.loads(out_r)["reportFingerprint"]

        code_rm, out_rm, err_rm = self._run_audit(
            "--remove",
            "--report-fingerprint",
            fp,
            repo=wt_dir,
            seam_js_opts=CLEAN_PROCS_SEAM,
        )
        self.assertEqual(code_rm, 0, err_rm)
        baks = [p for p in rt.iterdir() if p.name.endswith(".bak")]
        self.assertEqual(len(baks), 1)
        self.assertEqual(baks[0].read_bytes(), orig_bytes)
        self.assertIn(str(baks[0]), out_rm)
        expected_after = (
            b'{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n'
            b'{"key":"acme-org/billing-web#11","repoSlug":"acme-org/billing-web","issue":11}\n'
        )
        self.assertEqual(ledger_path.read_bytes(), expected_after)
        self.assertEqual(_snapshot_tree(wt_dir), wt_before)

    def test_ac13_cli_failure_prints_every_copy_and_exits_2(self) -> None:
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        ledger_path = rt / "board_ledger.jsonl"
        op_path = rt / "operator_state.json"
        orig_ledger = (
            b'{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n'
            b'{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
        )
        orig_op = json.dumps({"dismissedEscalations": {f"{SWARM_GONE}:board:9": True}}).encode()
        ledger_path.write_bytes(orig_ledger)
        op_path.write_bytes(orig_op)

        _, out_r, _ = self._run_audit("--json")
        fp = json.loads(out_r)["reportFingerprint"]

        op_str = json.dumps(str(op_path))
        seam_fail = (
            "{ processProbe: () => ({ ok: true, processes: [{ pid: process.pid, "
            "uid: 0, args: ['node', '--test'], cmdline: 'node --test', "
            "cwd: process.cwd(), env: { HOME: process.env.HOME || '' } }] }), "
            "ioHooks: { beforeRename(p) { "
            f"if (p === {op_str}) throw new Error('simulated failure on operator_state.json'); "
            "} } }"
        )
        code_f, out_f, err_f = self._run_audit(
            "--remove", "--report-fingerprint", fp, seam_js_opts=seam_fail
        )
        self.assertEqual(code_f, 2)
        combined = out_f + "\n" + err_f
        self.assertIn("operator_state.json", combined)
        self.assertIn("acme-org/orders-api#101", err_f)
        self.assertIn("Unchanged files:", err_f)
        self.assertIn("fresh report", err_f.lower())
        baks = sorted(p for p in rt.iterdir() if p.name.endswith(".bak"))
        self.assertEqual(len(baks), 2)
        for bak in baks:
            self.assertIn(str(bak), combined)
        self.assertEqual(
            sorted(p.name for p in rt.iterdir()),
            sorted(
                [
                    "board_ledger.jsonl",
                    "operator_state.json",
                    "runtime.lock",
                    baks[0].name,
                    baks[1].name,
                ]
            ),
        )
        self.assertEqual(op_path.read_bytes(), orig_op)

    def test_b1_b2_b3_b4_b6_cli_regressions(self) -> None:
        # B6: read-only CLI errors stay identical to main (no "copies" key in JSON, raw stderr).
        missing_dir = self.base / "missing\x1bdir"
        code_j, out_j, _ = run_cli(
            self.cli, ["--repo-dir", str(missing_dir), "audit-project-data", "--json"]
        )
        self.assertEqual(code_j, 2)
        payload_j = json.loads(out_j)
        self.assertEqual(set(payload_j.keys()), {"ok", "errors"})
        code_t, _, err_t = run_cli(self.cli, ["--repo-dir", str(missing_dir), "audit-project-data"])
        self.assertEqual(code_t, 2)
        self.assertIn(str(missing_dir), err_t)

        # B1: host non-node binary with /pytest/ in path AND ps shape (cwd='', env=null)
        # refused via seam (no child process started).
        rt = self.billing / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {"seq": 1, "ts": "2026-11-01T10:00:00Z", "issue": 11, "event": "PLAN_APPROVED"}
            )
            + "\n",
            encoding="utf-8",
        )
        ledger_path = rt / "board_ledger.jsonl"
        op_path = rt / "operator_state.json"
        keep_collision = (
            b'{"key":"acme-org/billing-web#555","repoSlug":"acme-org/billing-web",'
            b'"issue":11,"title":"keep me"}\n'
        )
        drop_keyless = b'{"issue":555,"repoSlug":"acme-org/billing-web","title":"Keyless"}\n'
        ledger_path.write_bytes(
            b'{"ledgerFormat":2,"rows":3,"legacyImportedSlugs":[]}\n'
            + b'{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
            + keep_collision
            + drop_keyless
        )
        pre_op = b'{\n  "pausedIssues": { "11": { "reason": "caf'
        post_op = (
            b'" } },\n  "dismissedEscalations": {\n    "'
            + SWARM_GONE.encode()
            + b':board:9": true\n  }\n}\n'
        )
        op_path.write_bytes(pre_op + b"\xe9" + post_op)

        _, out_r, _ = self._run_audit("--json")
        fp = json.loads(out_r)["reportFingerprint"]

        seam_ps = (
            "{ processProbe: () => ({ ok: true, processes: [{ pid: 999908, "
            "uid: 0, args: ['/opt/host/node_basic', '--import=file:///opt/host/loader.js', "
            "'main.mjs'], cmdline: '/opt/host/node_basic --import=file:///opt/host/loader.js "
            "main.mjs', cwd: '', env: null }] }) }"
        )
        seam_env = json.dumps(
            {
                "HOME": str(self.home),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(self.data_dir),
            }
        )
        seam_pytest_path = (
            "{ processProbe: () => ({ ok: true, processes: [{ pid: 999909, "
            "uid: 0, args: ['/usr/bin/nodejs', "
            "'/opt/pytest/plugins/swarm-coordinator/sidecars/board/main.mjs'], "
            "cmdline: '/usr/bin/nodejs "
            "/opt/pytest/plugins/swarm-coordinator/sidecars/board/main.mjs', "
            f"cwd: {json.dumps(str(self.billing))}, "
            f"env: {seam_env} }}] }}) }}"
        )
        snap = _snapshot_tree(self.base)
        for seam in (seam_ps, seam_pytest_path):
            code_b1, _, err_b1 = self._run_audit(
                "--remove", "--report-fingerprint", fp, seam_js_opts=seam
            )
            self.assertEqual(code_b1, 2)
            self.assertRegex(err_b1.lower(), r"board sidecar|main\.mjs")
            self.assertEqual(_snapshot_tree(self.base), snap)

        # B2 + B3 end-to-end: keyless row #555 removed, keyed #11 kept byte-for-byte, and 0xe9 kept.
        code_ok, _, err_ok = self._run_audit(
            "--remove", "--report-fingerprint", fp, seam_js_opts=CLEAN_PROCS_SEAM
        )
        self.assertEqual(code_ok, 0, err_ok)
        self.assertEqual(
            ledger_path.read_bytes(),
            b'{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + keep_collision,
        )
        self.assertEqual(
            op_path.read_bytes(),
            pre_op + b"\xe9" + b'" } },\n  "dismissedEscalations": {}\n}\n',
        )
        code_r2, out_r2, _ = self._run_audit("--json")
        self.assertEqual(code_r2, 0)
        p_r2 = json.loads(out_r2)
        self.assertEqual(p_r2["historyRows"], [])
        self.assertEqual(p_r2["dismissedBanners"], [])

        # B4: symlinked operator_state.json outside runtime refuses.
        outside_op = self.base / "outside_op.json"
        outside_orig = b'{"dismissedEscalations":{"' + SWARM_GONE.encode() + b':board:9":true}}\n'
        outside_op.write_bytes(outside_orig)
        op_path.unlink()
        os.symlink(outside_op, op_path)
        _, out_s, _ = self._run_audit("--json")
        fp_s = json.loads(out_s)["reportFingerprint"]
        code_s, _, err_s = self._run_audit(
            "--remove", "--report-fingerprint", fp_s, seam_js_opts=CLEAN_PROCS_SEAM
        )
        self.assertEqual(code_s, 2)
        self.assertIn("symlink", err_s.lower())
        self.assertEqual(outside_op.read_bytes(), outside_orig)


if __name__ == "__main__":
    unittest.main()
