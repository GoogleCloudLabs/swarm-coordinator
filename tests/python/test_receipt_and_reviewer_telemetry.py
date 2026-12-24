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

"""Acceptance tests for Issue #281: verification receipt and reviewer telemetry."""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    commit_file,
    git,
    load_cli,
    make_repo,
    pr_node,
    run_cli,
    set_origin_main,
    write_config,
)


def _read_receipt_lines(repo: Path) -> list[str]:
    path = repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
    if not path.is_file():
        return []
    return [ln for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


def _read_receipts(repo: Path) -> list[dict[str, Any]]:
    return [json.loads(ln) for ln in _read_receipt_lines(repo)]


def _offline_rest(*_args: Any, **_kwargs: Any) -> Any:
    raise RuntimeError("mock rest offline")


def _fake_agentapi_success(conv_id: str) -> Any:
    def _exec(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
        stdout = json.dumps({"response": {"newConversation": {"conversationId": conv_id}}})
        return subprocess.CompletedProcess(cmd_args, 0, stdout=stdout, stderr="")

    return _exec


def _sample_models(
    *, claude_pct: int = 80, opus_pct: int = 80, gemini_pct: int = 90
) -> list[dict[str, Any]]:
    return [
        {
            "catalog_id": "claude-sonnet-high",
            "label": "Claude Sonnet (High)",
            "vendor_family": "Claude",
            "tier": "frontier",
            "cost_rank": 0,
            "pct": claude_pct,
            "quota_pool": "Claude Sonnet",
            "quota_source": "quota_summary",
        },
        {
            "catalog_id": "claude-opus-max",
            "label": "Claude Opus (Max)",
            "vendor_family": "Claude",
            "tier": "frontier",
            "cost_rank": 1,
            "pct": opus_pct,
            "quota_pool": "Claude Opus",
            "quota_source": "quota_summary",
        },
        {
            "catalog_id": "gemini-pro-high",
            "label": "Gemini Pro (High)",
            "vendor_family": "Gemini",
            "tier": "frontier",
            "cost_rank": 0,
            "pct": gemini_pct,
            "quota_pool": "Gemini Pro",
            "quota_source": "quota_summary",
        },
    ]


@dataclass(frozen=True)
class _CFCase:
    label: str
    want_selected: str
    want_cfg: bool
    want_eff: bool | None
    cfg_cf: bool = True
    claude_pct: int = 80
    opus_pct: int = 80
    gemini_pct: int = 90
    extra: tuple[str, ...] = ("--dev-model", "gemini-pro-high")
    extra_cfg: tuple[tuple[str, Any], ...] = ()
    want_ovr: str | None = None
    want_mod_ovr: bool = False
    want_qfb: bool = False


class VerifyGateReceiptTelemetryTests(unittest.TestCase):
    """AC1: verification receipt command source, separate queue wait, and legacy reads."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        write_config(
            self.repo,
            gate_command="true",
            scoped_gates={"docs/**": "true"},
            settle_seconds=0,
            default_reviewers=[],
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

    def test_ac1_command_source_categories_and_no_command_or_env_leak(self) -> None:
        default_cmd = "python3 -c 'import sys; sys.exit(0)' --default-sentinel-281"
        scoped_cmd = "python3 -c 'import sys; sys.exit(0)' --scoped-sentinel-281"
        override_cmd = "python3 -c 'import sys; sys.exit(0)' --override-sentinel-281"
        std_cfg = {"gate_command": default_cmd, "scoped_gates": {"docs/**": scoped_cmd}}
        cases = [
            ("default", "src/app.py", std_cfg, [], "default", None),
            ("scoped", "docs/guide.md", std_cfg, [], "scoped", "docs/**"),
            (
                "empty_override_scoped",
                "docs/empty.md",
                std_cfg,
                ["--gate-command", ""],
                "scoped",
                "docs/**",
            ),
            (
                "empty_override_default",
                "src/empty.py",
                std_cfg,
                ["--gate-command", ""],
                "default",
                None,
            ),
            (
                "whitespace_override",
                "docs/ws.md",
                std_cfg,
                ["--gate-command", "   "],
                "unknown",
                None,
            ),
            (
                "override_over_scoped",
                "docs/ovr.md",
                std_cfg,
                ["--gate-command", override_cmd],
                "override",
                None,
            ),
            (
                "override_same_as_default",
                "src/same.py",
                std_cfg,
                ["--gate-command", default_cmd],
                "override",
                None,
            ),
            (
                "unknown_blank_cfg",
                "src/blank.py",
                {"gate_command": "   ", "path_gates": {"src/**": "true"}},
                [],
                "unknown",
                None,
            ),
        ]
        env_key, env_val = "COORD_TEST_ENV_SENTINEL_281", "env-value-must-not-leak-281"
        for idx, (label, rel_path, cfg_dict, extra_args, want_src, want_pat) in enumerate(cases, 1):
            with self.subTest(case=label):
                git(self.repo, "checkout", "-q", "-B", f"feat/281-{idx}", "origin/main")
                write_config(self.repo, settle_seconds=0, default_reviewers=[], **cfg_dict)
                sha = commit_file(self.repo, rel_path, f"v={idx}\n", f"feat: {label}")
                with mock.patch.dict(os.environ, {env_key: env_val}):
                    rc, out, err = run_cli(
                        self.cli,
                        [
                            "--repo-dir",
                            str(self.repo),
                            "verify-gate",
                            "--issue",
                            str(280 + idx),
                            *extra_args,
                            "--json",
                        ],
                    )
                self.assertEqual(rc, 0, err or out)
                payload = json.loads(out)
                self.assertTrue(payload["receipt_recorded"])
                self.assertEqual(payload.get("gate_command_source"), want_src)
                self.assertEqual(payload["scoped_gate_pattern"], want_pat)

                raw_line = _read_receipt_lines(self.repo)[-1]
                row = json.loads(raw_line)
                self.assertEqual(row["head_oid"], sha)
                self.assertEqual(row.get("gate_command_source"), want_src)
                self.assertIn("queue_wait_seconds", row)
                self.assertIsInstance(row.get("queue_wait_seconds"), (int, float))
                self.assertNotIsInstance(row.get("queue_wait_seconds"), bool)
                self.assertGreaterEqual(row["queue_wait_seconds"], 0.0)
                for forbidden in (
                    "default-sentinel-281",
                    "scoped-sentinel-281",
                    "override-sentinel-281",
                    "python3 -c",
                    env_key,
                    env_val,
                    '"gate_command"',
                ):
                    self.assertNotIn(forbidden, raw_line)

        # --skip-command records no receipt and reports None command source.
        git(self.repo, "checkout", "-q", "-B", "feat/281-skip", "origin/main")
        commit_file(self.repo, "src/skip.py", "x=1\n", "feat: skip")
        before_count = len(_read_receipts(self.repo))
        rc_skip, out_skip, err_skip = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "299",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(rc_skip, 0, err_skip or out_skip)
        skip_payload = json.loads(out_skip)
        self.assertFalse(skip_payload["receipt_recorded"])
        self.assertIn("gate_command_source", skip_payload)
        self.assertIsNone(skip_payload.get("gate_command_source"))
        self.assertEqual(len(_read_receipts(self.repo)), before_count)

    def test_ac1_queue_wait_saved_separately_from_execution_time(self) -> None:
        wg = sys.modules["coord_lib.worktrees_gates"]

        @contextlib.contextmanager
        def _fake_slot(*_a: Any, **_kw: Any) -> Iterator[tuple[int, float, int]]:
            yield 0, 4.75, 1

        git(self.repo, "checkout", "-q", "-B", "feat/281-queue-pass", "origin/main")
        write_config(
            self.repo,
            gate_command="true",
            path_gates={"src/**": "true"},
            settle_seconds=0,
            default_reviewers=[],
        )
        sha_pass = commit_file(self.repo, "src/timed.py", "a=1\n", "feat: timed")
        run_results = iter(
            [
                {"exit_code": 0, "duration_seconds": 1.25, "output_tail": "", "timed_out": False},
                {"exit_code": 0, "duration_seconds": 0.50, "output_tail": "", "timed_out": False},
            ]
        )
        with (
            mock.patch.object(wg, "_verify_gate_fifo_slot", side_effect=_fake_slot),
            mock.patch.object(
                wg, "run_gate_command", side_effect=lambda *_a, **_k: next(run_results)
            ),
        ):
            rc, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "verify-gate", "--issue", "281", "--json"],
            )
        self.assertEqual(rc, 0, err or out)
        payload = json.loads(out)
        self.assertEqual(
            (
                payload["queue_wait_seconds"],
                payload["gate_cmd_seconds"],
                payload["path_gates_seconds"],
                payload["duration_seconds"],
            ),
            (4.75, 1.25, 0.5, 1.75),
        )
        row = _read_receipts(self.repo)[-1]
        self.assertEqual(
            (
                row.get("queue_wait_seconds"),
                row["gate_cmd_seconds"],
                row["path_gates_seconds"],
                row["duration_seconds"],
                row.get("gate_command_source"),
            ),
            (4.75, 1.25, 0.5, 1.75, "default"),
        )
        rmap = self.cli._read_gate_receipt_map(self.repo)
        self.assertEqual(rmap[sha_pass].get("queue_wait_seconds"), 4.75)
        self.assertEqual(rmap[sha_pass]["duration_seconds"], 1.75)
        self.assertEqual(rmap[sha_pass].get("gate_command_source"), "default")

        # Failing execution records queue_wait_seconds separately and never unlocks push receipts.
        git(self.repo, "checkout", "-q", "-B", "feat/281-queue-fail", "origin/main")
        sha_fail = commit_file(self.repo, "src/fail.py", "b=2\n", "feat: fail")
        with (
            mock.patch.object(wg, "_verify_gate_fifo_slot", side_effect=_fake_slot),
            mock.patch.object(
                wg,
                "run_gate_command",
                return_value={
                    "exit_code": 1,
                    "duration_seconds": 0.85,
                    "output_tail": "failed",
                    "timed_out": False,
                },
            ),
        ):
            rc_fail, out_fail, _ = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "verify-gate", "--issue", "282", "--json"],
            )
        self.assertEqual(rc_fail, 1, out_fail)
        fail_row = _read_receipts(self.repo)[-1]
        self.assertFalse(fail_row["passed"])
        self.assertEqual(fail_row.get("queue_wait_seconds"), 4.75)
        self.assertEqual(fail_row["duration_seconds"], 0.85)
        self.assertEqual(fail_row.get("gate_command_source"), "default")
        self.assertNotIn(sha_fail, self.cli._read_gate_receipt_map(self.repo))
        rc_cpr, out_cpr, _ = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "check-push-receipt", "--sha", sha_fail, "--json"],
        )
        self.assertEqual(rc_cpr, 1)
        self.assertFalse(json.loads(out_cpr)["verified"])

    def test_ac1_legacy_malformed_append_only_and_prs_compatibility(self) -> None:
        receipt_path = self.repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
        receipt_path.parent.mkdir(parents=True, exist_ok=True)
        base = {"ts": "2026-12-20T00:00:00Z", "passed": True, "duration_seconds": 1.0}
        lines = [
            json.dumps(
                {
                    **base,
                    "issue": 100,
                    "head_oid": "0000000000000001",
                    "duration_seconds": 2.5,
                    "gate_cmd_seconds": 2.5,
                    "path_gates_seconds": 0.0,
                    "scoped_gate_pattern": None,
                    "changed_files": ["src/a.py"],
                }
            ),
            json.dumps(
                {
                    **base,
                    "issue": 101,
                    "head_oid": "0000000000000002",
                    "gate_command_source": "./scripts/check.sh",
                    "queue_wait_seconds": True,
                }
            ),
            json.dumps(
                {
                    **base,
                    "issue": 102,
                    "head_oid": "0000000000000003",
                    "gate_command_source": 123,
                    "queue_wait_seconds": False,
                }
            ),
            json.dumps(
                {**base, "issue": 103, "head_oid": "0000000000000004", "queue_wait_seconds": -2.0}
            ),
            '{"ts":"2026-12-20T00:03:00Z","issue":104,"head_oid":"0000000000000005",'
            '"passed":true,"duration_seconds":1.0,"queue_wait_seconds":NaN}',
            '{"ts":"2026-12-20T00:04:00Z","issue":105,"head_oid":"0000000000000006",'
            '"passed":true,"duration_seconds":1.0,"queue_wait_seconds":Infinity}',
            json.dumps(
                {**base, "issue": 106, "head_oid": "0000000000000007", "queue_wait_seconds": "bad"}
            ),
            json.dumps(
                {
                    **base,
                    "issue": 107,
                    "head_oid": "0000000000000008",
                    "gate_command_source": "scoped",
                    "queue_wait_seconds": 0.0,
                }
            ),
        ]
        raw_before = "\n".join(lines) + "\n"
        receipt_path.write_text(raw_before, encoding="utf-8")

        rmap = self.cli._read_gate_receipt_map(self.repo)
        self.assertEqual(receipt_path.read_text(encoding="utf-8"), raw_before)
        for oid in (
            "0000000000000001",
            "0000000000000002",
            "0000000000000003",
            "0000000000000004",
            "0000000000000005",
            "0000000000000006",
            "0000000000000007",
        ):
            with self.subTest(oid=oid):
                self.assertEqual(rmap[oid].get("gate_command_source"), "unknown")
                self.assertIn("queue_wait_seconds", rmap[oid])
                self.assertIsNone(rmap[oid].get("queue_wait_seconds"))
        # Zero queue wait and valid enum are preserved, never treated as missing.
        with self.subTest(part="zero_queue_wait"):
            self.assertEqual(rmap["0000000000000008"].get("gate_command_source"), "scoped")
            self.assertEqual(rmap["0000000000000008"].get("queue_wait_seconds"), 0.0)

        # Append a new receipt and verify existing legacy lines remain untouched byte-for-byte.
        git(self.repo, "checkout", "-q", "-B", "feat/281-append", "origin/main")
        new_sha = commit_file(self.repo, "src/new.py", "x = 1\n", "feat: new")
        rc_vg, out_vg, err_vg = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "verify-gate", "--issue", "281", "--json"],
        )
        self.assertEqual(rc_vg, 0, err_vg or out_vg)
        with self.subTest(part="append_only_and_cpr"):
            self.assertTrue(receipt_path.read_text(encoding="utf-8").startswith(raw_before))
            for sha in ("0000000000000001", "0000000000000002", new_sha):
                rc_c, out_c, err_c = run_cli(
                    self.cli,
                    ["--repo-dir", str(self.repo), "check-push-receipt", "--sha", sha, "--json"],
                )
                self.assertEqual(rc_c, 0, err_c or out_c)
                self.assertTrue(json.loads(out_c)["verified"])

        # Offline `prs --no-fetch --json` treats legacy and new receipts identically.
        with self.subTest(part="prs_consumer"):
            fake_gql = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                pr_node(141, "0000000000000001", files=["src/a.py"]),
                                pr_node(142, new_sha, files=["src/a.py"]),
                            ]
                        }
                    }
                }
            }
            with (
                mock.patch.object(self.cli, "gql", return_value=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
            ):
                rc_prs, out_prs, err_prs = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "prs", "--no-fetch", "--json"]
                )
            self.assertEqual(rc_prs, 0, err_prs or out_prs)
            by_pr = {row["number"]: row for row in json.loads(out_prs)}
            self.assertTrue(by_pr[141]["verified_local_gate_on_head"])
            self.assertTrue(by_pr[142]["verified_local_gate_on_head"])
            self.assertEqual(by_pr[141]["next_action"], by_pr[142]["next_action"])
            self.assertEqual(by_pr[141]["head_gate_receipt"].get("gate_command_source"), "unknown")
            self.assertIsNone(by_pr[141]["head_gate_receipt"].get("queue_wait_seconds"))
            self.assertEqual(by_pr[142]["head_gate_receipt"].get("gate_command_source"), "default")
            self.assertIsInstance(
                by_pr[142]["head_gate_receipt"].get("queue_wait_seconds"), (int, float)
            )


class _ReviewerTelemetryBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        write_config(self.repo, cross_family_review=True, min_cross_family_quota_pct=15)

    def _spawn(
        self,
        *,
        issue: int,
        models: list[dict[str, Any]],
        extra_args: list[str] | tuple[str, ...],
        conv_id: str,
        cfg: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any], str, list[dict[str, Any]]]:
        if cfg is not None:
            write_config(self.repo, **cfg)
        before_events, _ = self.cli.read_telemetry_events(self.repo)
        before_caps = sum(1 for e in before_events if e.get("kind") == "CAPACITY_SNAPSHOT")
        with (
            mock.patch.object(
                self.cli, "discover_available_models", return_value=models
            ) as mock_disc,
            mock.patch.object(self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"),
            mock.patch.object(
                self.cli, "_exec_agentapi", side_effect=_fake_agentapi_success(conv_id)
            ),
        ):
            rc, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    str(issue),
                    "--role",
                    "adv-rev",
                    "--prompt",
                    f"Review issue #{issue}.",
                    *extra_args,
                    "--json",
                ],
            )
        mock_disc.assert_called_once_with()
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap_events = [e for e in events if e.get("kind") == "CAPACITY_SNAPSHOT"]
        self.assertEqual(len(cap_events), before_caps + 1)
        return rc, (json.loads(out) if out.strip() else {}), err, cap_events


class SpawnReviewerTelemetryTests(_ReviewerTelemetryBase):
    """AC2 & AC3: PR envelope, effective cross-family settings, and selected model family."""

    def test_ac2_pr_envelope_present_when_supplied_and_null_otherwise(self) -> None:
        models = _sample_models()
        cases = [
            ("with_pr", 31, ["--pr", "42", "--dev-model", "gemini-pro-high"], 42),
            ("without_pr", 32, ["--dev-model", "gemini-pro-high"], None),
            ("zero_pr", 33, ["--pr", "0", "--dev-model", "gemini-pro-high"], None),
            ("negative_pr", 34, ["--pr", "-5", "--dev-model", "gemini-pro-high"], None),
        ]
        for label, issue, extra, want_pr in cases:
            with self.subTest(case=label):
                rc, out, err, caps = self._spawn(
                    issue=issue, models=models, extra_args=extra, conv_id=f"conv-pr-{issue}"
                )
                self.assertEqual(rc, 0, err or out)
                self.assertEqual(caps[-1]["issue"], issue)
                self.assertEqual(caps[-1]["pr"], want_pr)

        with self.subTest(case="bool_pr_direct"):
            with mock.patch.object(
                self.cli, "discover_available_models", side_effect=AssertionError("no RPC")
            ):
                self.cli.record_spawn_capacity_snapshot(
                    self.repo,
                    {},
                    models=models,
                    issue_num=35,
                    pr_num=True,
                    worker_name="adv-rev-35",
                    role="adv-rev",
                    selected_model="claude-sonnet-high",
                    conversation_id="conv-pr-bool",
                )
            events, _ = self.cli.read_telemetry_events(self.repo)
            caps = [e for e in events if e.get("kind") == "CAPACITY_SNAPSHOT"]
            self.assertEqual(caps[-1]["issue"], 35)
            self.assertIsNone(caps[-1]["pr"])

    def test_ac2_cross_family_configured_vs_effective_matrix(self) -> None:
        cases = [
            _CFCase("default_true", "claude-sonnet-high", True, True),
            _CFCase(
                "no_cf_picks_same",
                "gemini-pro-high",
                True,
                False,
                extra=("--dev-model", "gemini-pro-high", "--no-cross-family"),
                want_ovr="no_cross_family",
            ),
            _CFCase(
                "no_cf_higher_opposite_quota",
                "claude-sonnet-high",
                True,
                False,
                claude_pct=95,
                gemini_pct=80,
                extra=("--dev-model", "gemini-pro-high", "--no-cross-family"),
                want_ovr="no_cross_family",
            ),
            _CFCase(
                "cfg_false_higher_opposite_quota",
                "claude-sonnet-high",
                False,
                False,
                cfg_cf=False,
                claude_pct=95,
                gemini_pct=80,
            ),
            _CFCase(
                "cfg_false_opposite_model_override",
                "claude-opus-max",
                False,
                False,
                cfg_cf=False,
                extra=("--dev-model", "gemini-pro-high", "--model", "claude-opus-max"),
                want_mod_ovr=True,
            ),
            _CFCase(
                "force_cf_over_false",
                "claude-sonnet-high",
                False,
                True,
                cfg_cf=False,
                extra=("--dev-model", "gemini-pro-high", "--force-cross-family"),
                want_ovr="force_cross_family",
            ),
            _CFCase(
                "quota_fallback_same_family",
                "gemini-pro-high",
                True,
                False,
                claude_pct=5,
                opus_pct=5,
                want_qfb=True,
            ),
            _CFCase(
                "force_cf_then_quota_fallback_same",
                "gemini-pro-high",
                False,
                False,
                cfg_cf=False,
                claude_pct=5,
                opus_pct=5,
                extra=("--dev-model", "gemini-pro-high", "--force-cross-family"),
                want_ovr="force_cross_family",
                want_qfb=True,
            ),
            _CFCase(
                "quota_fallback_other_opposite_bucket",
                "claude-sonnet-high",
                True,
                True,
                claude_pct=80,
                opus_pct=5,
                extra_cfg=(("quota_fallback_models", ["claude-opus-max", "claude-sonnet-high"]),),
                want_qfb=True,
            ),
            _CFCase(
                "model_override_same_family",
                "gemini-pro-high",
                True,
                False,
                extra=("--dev-model", "gemini-pro-high", "--model", "gemini-pro-high"),
                want_mod_ovr=True,
            ),
            _CFCase(
                "model_override_opposite_family",
                "claude-opus-max",
                True,
                True,
                extra=("--dev-model", "gemini-pro-high", "--model", "claude-opus-max"),
                want_mod_ovr=True,
            ),
            _CFCase(
                "model_override_unknown_family",
                "custom-local-v1",
                True,
                None,
                extra=("--dev-model", "gemini-pro-high", "--model", "custom-local-v1"),
                want_mod_ovr=True,
            ),
            _CFCase("missing_dev_model", "gemini-pro-high", True, None, extra=()),
        ]
        for idx, case in enumerate(cases, 1):
            with self.subTest(case=case.label):
                cfg: dict[str, Any] = {
                    "cross_family_review": case.cfg_cf,
                    "min_cross_family_quota_pct": 15,
                    **dict(case.extra_cfg),
                }
                models = _sample_models(
                    claude_pct=case.claude_pct, opus_pct=case.opus_pct, gemini_pct=case.gemini_pct
                )
                rc, out, err, caps = self._spawn(
                    issue=40 + idx,
                    models=models,
                    extra_args=case.extra,
                    conv_id=f"conv-cf-{idx}",
                    cfg=cfg,
                )
                self.assertEqual(rc, 0, err or out)
                self.assertEqual(caps[-1]["issue"], 40 + idx)
                self.assertEqual(out["selected_model"], case.want_selected)
                pl = caps[-1]["payload"]
                self.assertEqual(pl["cross_family_review"], case.want_cfg)
                self.assertEqual(pl.get("configured_cross_family_review"), case.want_cfg)
                self.assertIn("effective_cross_family_review", pl)
                self.assertEqual(pl.get("effective_cross_family_review"), case.want_eff)
                self.assertIn("cross_family_override", pl)
                self.assertEqual(pl.get("cross_family_override"), case.want_ovr)
                self.assertEqual(pl.get("model_override"), case.want_mod_ovr)
                self.assertEqual(pl.get("quota_fallback"), case.want_qfb)
                self.assertEqual(out.get("configured_cross_family_review"), case.want_cfg)
                self.assertIn("effective_cross_family_review", out)
                self.assertEqual(out.get("effective_cross_family_review"), case.want_eff)

    def test_ac3_selected_model_family_no_misattribution_and_unknowns(self) -> None:
        base_models = _sample_models()
        conflicting_catalog = [
            *base_models,
            {"catalog_id": "shared-alias", "label": "Shared A", "vendor_family": "Claude"},
            {"catalog_id": "shared-alias", "label": "Shared B", "vendor_family": "Gemini"},
        ]
        cases: list[tuple[str, list[dict[str, Any]], str | None, str, str]] = [
            ("router_default_claude", base_models, None, "claude-sonnet-high", "Claude"),
            (
                "override_catalog_gemini",
                base_models,
                "gemini-pro-high",
                "gemini-pro-high",
                "Gemini",
            ),
            ("override_openai_o3_pro", base_models, "o3-pro", "o3-pro", "OpenAI"),
            ("override_openai_gpt", base_models, "gpt-4o", "gpt-4o", "OpenAI"),
            (
                "override_anthropic_claude",
                base_models,
                "anthropic/claude-sonnet-4",
                "anthropic/claude-sonnet-4",
                "Claude",
            ),
            ("override_gemini_id", base_models, "gemini-2.5-pro", "gemini-2.5-pro", "Gemini"),
            ("generic_pro_is_unknown", base_models, "acme-pro", "acme-pro", "unknown"),
            (
                "conflicting_tokens_unknown",
                base_models,
                "claude-gemini-mix",
                "claude-gemini-mix",
                "unknown",
            ),
            (
                "unrecognized_id_unknown",
                base_models,
                "custom-local-v1",
                "custom-local-v1",
                "unknown",
            ),
            (
                "placeholder_is_unknown",
                base_models,
                "MODEL_PLACEHOLDER_M101",
                "MODEL_PLACEHOLDER_M101",
                "unknown",
            ),
            (
                "conflicting_catalog_unknown",
                conflicting_catalog,
                "shared-alias",
                "shared-alias",
                "unknown",
            ),
        ]
        board_path = self.repo / ".agents" / "coordinator" / "runtime" / "board.jsonl"
        for idx, (label, models, override_id, want_model, want_family) in enumerate(cases, 1):
            with self.subTest(case=label):
                extra = ["--dev-model", "gemini-pro-high"]
                if override_id is not None:
                    extra.extend(["--model", override_id])
                rc, out, err, caps = self._spawn(
                    issue=70 + idx, models=models, extra_args=extra, conv_id=f"conv-fam-{idx}"
                )
                self.assertEqual(rc, 0, err or out)
                pl = caps[-1]["payload"]
                self.assertEqual(pl["selected_model"], want_model)
                self.assertEqual(pl.get("selected_model_family"), want_family)
                self.assertEqual(out["vendor_family"], want_family)
                self.assertEqual(out.get("selected_model_family"), want_family)
                for forbidden in ("served_model", "served_model_family"):
                    self.assertNotIn(forbidden, pl)
                    self.assertNotIn(forbidden, out)
                last_board = json.loads(
                    board_path.read_text(encoding="utf-8").strip().splitlines()[-1]
                )
                self.assertIn(f"({want_family})", last_board["text"])
                if want_family != "Claude":
                    self.assertNotIn("(Claude)", last_board["text"])


class TelemetrySafetyAndIsolationTests(_ReviewerTelemetryBase):
    """AC4: non-blocking telemetry failures, zero extra RPCs, and read-only safety."""

    def test_ac4_telemetry_failures_never_block_spawn_reviewer(self) -> None:
        tel = sys.modules["coord_lib.telemetry"]
        models = _sample_models()

        @contextlib.contextmanager
        def _contended_lock(*_a: Any, **_kw: Any) -> Iterator[bool]:
            yield False

        failure_modes: list[tuple[str, Any, bool]] = [
            (
                "append_os_error",
                mock.patch.object(
                    self.cli, "append_telemetry_event", side_effect=OSError("disk full")
                ),
                True,
            ),
            (
                "payload_runtime_error",
                mock.patch.object(tel, "_build_capacity_payload", side_effect=RuntimeError("boom")),
                True,
            ),
            (
                "lock_contended",
                mock.patch.object(tel, "_try_telemetry_lock", side_effect=_contended_lock),
                False,
            ),
        ]
        for idx, (label, patcher, expect_stderr_warning) in enumerate(failure_modes, 1):
            with self.subTest(mode=label):
                with (
                    patcher,
                    mock.patch.object(
                        self.cli, "discover_available_models", return_value=models
                    ) as mock_disc,
                    mock.patch.object(
                        self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"
                    ),
                    mock.patch.object(
                        self.cli,
                        "_exec_agentapi",
                        side_effect=_fake_agentapi_success(f"conv-fail-{idx}"),
                    ),
                ):
                    rc, out, err = run_cli(
                        self.cli,
                        [
                            "--repo-dir",
                            str(self.repo),
                            "spawn-reviewer",
                            "--issue",
                            str(90 + idx),
                            "--pr",
                            str(190 + idx),
                            "--role",
                            "adv-rev",
                            "--dev-model",
                            "gemini-pro-high",
                            "--prompt",
                            "Review change.",
                            "--json",
                        ],
                    )
                self.assertEqual(rc, 0, err or out)
                parsed = json.loads(out)
                self.assertTrue(parsed["dispatched"])
                self.assertEqual(parsed["selected_model"], "claude-sonnet-high")
                self.assertEqual(parsed["vendor_family"], "Claude")
                mock_disc.assert_called_once_with()
                self.assertEqual(self.cli.read_telemetry_events(self.repo)[0], [])
                members = json.loads(
                    (self.repo / ".agents" / "coordinator" / "runtime" / "members.json").read_text(
                        encoding="utf-8"
                    )
                )["members"]
                self.assertEqual(members[f"adv-rev-{90 + idx}"]["model"], "claude-sonnet-high")
                if expect_stderr_warning:
                    self.assertIn("warning:", err.lower())

    def test_ac4_readonly_commands_and_view_only_write_nothing(self) -> None:
        models = _sample_models()
        runtime_dir = self.repo / ".agents" / "coordinator" / "runtime"

        with mock.patch.object(self.cli, "discover_available_models", return_value=models):
            rc, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--dev-model",
                    "gemini-pro-high",
                    "--role",
                    "adv-rev",
                    "--json",
                ],
            )
        self.assertEqual(rc, 0, err or out)
        self.assertEqual(self.cli._read_gate_receipt_map(self.repo), {})
        rc_cpr, out_cpr, err_cpr = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "check-push-receipt",
                "--sha",
                "0000000000000001",
                "--json",
            ],
        )
        self.assertEqual(rc_cpr, 1, err_cpr or out_cpr)
        self.assertFalse(json.loads(out_cpr)["verified"])
        self.assertFalse(runtime_dir.exists())

        with (
            mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}),
            mock.patch.object(
                self.cli, "discover_available_models", side_effect=AssertionError("no RPC")
            ),
        ):
            res = self.cli.record_spawn_capacity_snapshot(
                self.repo,
                {},
                models=models,
                issue_num=99,
                worker_name="adv-rev-99",
                role="adv-rev",
                selected_model="claude-sonnet-high",
                conversation_id="conv-vo-99",
            )
        self.assertIsNotNone(res)
        self.assertFalse(res.get("written"))
        self.assertFalse(runtime_dir.exists())


if __name__ == "__main__":
    unittest.main()
