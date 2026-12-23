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

"""Issues #195, #196, #197: Level-2 agent-optimized settings, capsules, facades, unattended mode.

Every behavioral test drives the public CLI (`info`, `verify-wave`, `verify-gate`, `models`,
`spawn-reviewer`) or documented public helpers on throwaway git repositories.
"""

from __future__ import annotations

import ast
import importlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import REPO_ROOT, git, load_cli, make_repo, run_cli, write_config

SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"
LIB_DIR = SCRIPTS_DIR / "coord_lib"
SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
SKILL_MD = SKILL_DIR / "SKILL.md"
REFS_DIR = SKILL_DIR / "references"
AGENTS_TEMPLATE = SKILL_DIR / "templates" / "AGENTS.starter.md"

RECEIPT_KEYS = {"ts", "branch", "head_oid", "passed", "exit_code", "duration_seconds", "timed_out"}
SKILL_HEADROOM_LIMIT = 20_000
REF_LIMIT = 24_000


def _body_of(text: str) -> str:
    match = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[match.end() :] if match else text


def _write_local_config(repo: Path, **settings: Any) -> None:
    coord_dir = repo / ".agents" / "coordinator"
    coord_dir.mkdir(parents=True, exist_ok=True)
    (coord_dir / "coordinator.local.json").write_text(json.dumps(settings), encoding="utf-8")


def _commit_files(repo: Path, files: dict[str, str], message: str) -> str:
    """Write and commit a batch of files in one git commit to keep fixtures fast."""
    rels: list[str] = []
    for rel, content in files.items():
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        rels.append(rel)
    git(repo, "add", "--", *rels)
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD")


def _paths(payload: dict[str, Any], kind: str) -> list[str]:
    return sorted(f["path"] for f in payload.get("structural_findings") or [] if f["kind"] == kind)


def _workflow_profiles_module() -> Any:
    if str(SCRIPTS_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPTS_DIR))
    return importlib.import_module("coord_lib.workflow_profiles")


class _RepoCase(unittest.TestCase):
    """Reuses one base git repo per test class and resets it cleanly in setUp."""

    _BASE_FILES: dict[str, str] = {".agents/coordinator/coordinator.json": "{}\n"}
    _FEATURE_BRANCH: str | None = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.tmp = Path(tmp.name)
        cls.repo = make_repo(cls.tmp / "repo", remote_url="")
        cls.base_oid = _commit_files(cls.repo, cls._BASE_FILES, "base fixture")
        git(cls.repo, "update-ref", "refs/remotes/origin/main", cls.base_oid)

    def setUp(self) -> None:
        git(self.repo, "checkout", "-qf", "main")
        git(self.repo, "reset", "--hard", "-q", self.base_oid)
        git(self.repo, "clean", "-fdx", "-q")
        if self._FEATURE_BRANCH:
            git(self.repo, "checkout", "-q", "-B", self._FEATURE_BRANCH, self.base_oid)

    def _info(self) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)


# ---------------------------------------------------------------------------
# Issue #195 (AC1, AC2): semantic_graph_path, semantic_graph_check_cmd, auto-detection
# ---------------------------------------------------------------------------


class SemanticGraphConfigAndDetectionTests(_RepoCase):
    def test_ac1_defaults_and_normalization_for_semantic_graph_settings(self) -> None:
        self.assertIn("semantic_graph_path", self.cli.DEFAULT_CONFIG)
        self.assertEqual(self.cli.DEFAULT_CONFIG["semantic_graph_path"], ".agent/graph.json")
        self.assertIn("semantic_graph_check_cmd", self.cli.DEFAULT_CONFIG)
        self.assertIsNone(self.cli.DEFAULT_CONFIG["semantic_graph_check_cmd"])

        info = self._info()
        self.assertEqual(info.get("semantic_graph_path"), ".agent/graph.json")
        self.assertIn("semantic_graph_check_cmd", info)
        self.assertIsNone(info["semantic_graph_check_cmd"])
        self.assertFalse(
            [w for w in info["config_warnings"] if "semantic_graph" in w],
            info["config_warnings"],
        )

        write_config(
            self.repo,
            semantic_graph_path=" ./.agent/custom/graph.json ",
            semantic_graph_check_cmd="  python3 scripts/gen_graph.py --check  ",
        )
        custom = self._info()
        # Preserves leading dot on dot-directory after stripping "./".
        self.assertEqual(custom.get("semantic_graph_path"), ".agent/custom/graph.json")
        self.assertEqual(
            custom.get("semantic_graph_check_cmd"),
            "python3 scripts/gen_graph.py --check",
        )
        self.assertFalse(
            [w for w in custom["config_warnings"] if "semantic_graph" in w],
            custom["config_warnings"],
        )

    def test_ac1_invalid_semantic_graph_settings_warn_in_info_and_refuse_verify_wave(self) -> None:
        bad_cases: list[dict[str, Any]] = [
            {"semantic_graph_path": ""},
            {"semantic_graph_path": "   "},
            {"semantic_graph_path": 123},
            {"semantic_graph_path": "/abs/graph.json"},
            {"semantic_graph_path": "../outside.json"},
            {"semantic_graph_path": ".agent/../secret.json"},
            {"semantic_graph_check_cmd": ""},
            {"semantic_graph_check_cmd": "   "},
            {"semantic_graph_check_cmd": 42},
            {"semantic_graph_check_cmd": ["python3", "scripts/gen_graph.py"]},
        ]
        receipts_path = self.repo / ".agents" / "coordinator" / "runtime" / "wave_receipts.jsonl"
        marker = self.tmp / "graph-invalid-preflight.marker"
        for bad in bad_cases:
            with self.subTest(bad=bad):
                marker.unlink(missing_ok=True)
                cfg_payload = dict(bad)
                if "semantic_graph_path" in bad:
                    cfg_payload["semantic_graph_check_cmd"] = f"touch '{marker}'"
                write_config(self.repo, **cfg_payload)
                key = next(iter(bad))
                info = self._info()
                matching_warnings = [w for w in info["config_warnings"] if key in w]
                self.assertEqual(len(matching_warnings), 1, info["config_warnings"])

                code, out, err = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "verify-wave", "--json"]
                )
                self.assertEqual(code, 2, f"{bad}: stdout={out} stderr={err}")
                payload = json.loads(out)
                self.assertIs(payload["ok"], False)
                self.assertIs(payload["receipt_recorded"], False)
                self.assertIn(key, payload.get("error") or "")
                self.assertFalse(marker.exists(), "invalid path must refuse before running command")
                self.assertFalse(receipts_path.exists())

    def test_ac2_info_auto_detects_single_and_sharded_semantic_graphs(self) -> None:
        absent = self._info()
        self.assertIn("semantic_graph_present", absent)
        self.assertIs(absent["semantic_graph_present"], False)
        self.assertIsNone(absent.get("semantic_graph_detected_path"))
        self.assertIs(absent.get("semantic_graph_sharded"), False)
        self.assertIsNone(absent.get("semantic_graph_orientation"))

        graph_file = self.repo / ".agent" / "graph.json"
        graph_file.parent.mkdir(parents=True, exist_ok=True)
        graph_file.write_text(json.dumps({"units": [{"id": "auth"}]}), encoding="utf-8")

        single = self._info()
        self.assertIs(single.get("semantic_graph_present"), True)
        self.assertEqual(single.get("semantic_graph_detected_path"), ".agent/graph.json")
        self.assertIs(single.get("semantic_graph_sharded"), False)
        orientation = str(single.get("semantic_graph_orientation") or "")
        self.assertIn(".agent/graph.json", orientation)
        self.assertRegex(orientation, r"(?i)turn[- ]?1")

        # Sharded 2-tier index auto-detected when default .agent/graph.json is absent.
        graph_file.unlink()
        index_file = self.repo / ".agent" / "graph.index.json"
        index_file.write_text(
            json.dumps({"domains": {"auth": ".agent/graphs/auth.json"}}),
            encoding="utf-8",
        )
        sharded = self._info()
        self.assertIs(sharded.get("semantic_graph_present"), True)
        self.assertEqual(sharded.get("semantic_graph_detected_path"), ".agent/graph.index.json")
        self.assertIs(sharded.get("semantic_graph_sharded"), True)
        sharded_note = str(sharded.get("semantic_graph_orientation") or "")
        self.assertIn(".agent/graph.index.json", sharded_note)
        self.assertIn(".agent/graphs/", sharded_note)

        # Explicit custom path does not silently fall back to .agent/graph.index.json.
        write_config(self.repo, semantic_graph_path="meta/graph.json")
        custom_missing = self._info()
        self.assertIs(custom_missing.get("semantic_graph_present"), False)
        self.assertIsNone(custom_missing.get("semantic_graph_detected_path"))

        custom_file = self.repo / "meta" / "graph.json"
        custom_file.parent.mkdir(parents=True, exist_ok=True)
        custom_file.write_text(json.dumps({"units": []}), encoding="utf-8")
        custom_present = self._info()
        self.assertIs(custom_present.get("semantic_graph_present"), True)
        self.assertEqual(custom_present.get("semantic_graph_detected_path"), "meta/graph.json")
        custom_note = str(custom_present.get("semantic_graph_orientation") or "")
        self.assertIn("meta/graph.json", custom_note)

    def test_ac2_corrupt_semantic_graph_warns_fail_closed(self) -> None:
        graph_file = self.repo / ".agent" / "graph.json"
        graph_file.parent.mkdir(parents=True, exist_ok=True)
        graph_file.write_text("{not valid json", encoding="utf-8")

        info = self._info()
        self.assertIn("semantic_graph_present", info)
        self.assertIs(info["semantic_graph_present"], False)
        warnings = [
            w for w in info["config_warnings"] if "semantic_graph" in w or ".agent/graph.json" in w
        ]
        self.assertTrue(warnings, info["config_warnings"])

        # JSON scalar (non-object/array) also fails closed with a warning.
        graph_file.write_text('"just-a-string"', encoding="utf-8")
        scalar_info = self._info()
        self.assertIs(scalar_info["semantic_graph_present"], False)
        self.assertTrue(
            [w for w in scalar_info["config_warnings"] if "semantic_graph" in w],
            scalar_info["config_warnings"],
        )

    def test_ac1_ac2_b1_symlink_escape_and_invalid_graph_paths_fail_closed(self) -> None:
        # 1. File symlink escaping repo_root must fail closed with warning and no orientation.
        outside_dir = Path(tempfile.mkdtemp(prefix="coord-outside-graph-"))
        self.addCleanup(shutil.rmtree, outside_dir, True)
        outside_file = outside_dir / "outside_creds.json"
        outside_file.write_text(json.dumps({"secret": "do-not-read"}), encoding="utf-8")

        agent_dir = self.repo / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        link_file = agent_dir / "graph.json"
        link_file.symlink_to(outside_file)

        esc_info = self._info()
        self.assertIs(esc_info["semantic_graph_present"], False)
        self.assertIsNone(esc_info["semantic_graph_detected_path"])
        self.assertIsNone(esc_info["semantic_graph_orientation"])
        self.assertTrue(
            [w for w in esc_info["config_warnings"] if "outside" in w or "symlink" in w],
            esc_info["config_warnings"],
        )

        # 2. Broken symlink fails closed with warning.
        link_file.unlink()
        link_file.symlink_to(outside_dir / "nonexistent.json")
        broken_info = self._info()
        self.assertIs(broken_info["semantic_graph_present"], False)
        self.assertTrue(
            [w for w in broken_info["config_warnings"] if "semantic_graph_path" in w],
            broken_info["config_warnings"],
        )

        # 3. Directory symlink escaping repo_root fails closed.
        shutil.rmtree(agent_dir)
        outside_sub = outside_dir / "agent_dir"
        outside_sub.mkdir()
        (outside_sub / "graph.json").write_text(json.dumps({"units": []}), encoding="utf-8")
        agent_dir.symlink_to(outside_sub)
        dir_esc_info = self._info()
        self.assertIs(dir_esc_info["semantic_graph_present"], False)
        self.assertIsNone(dir_esc_info["semantic_graph_detected_path"])
        self.assertTrue(
            [w for w in dir_esc_info["config_warnings"] if "outside" in w or "symlink" in w],
            dir_esc_info["config_warnings"],
        )
        agent_dir.unlink()

        # 4. Control chars, drive prefixes, and empty/dot segments warn in info and refuse
        #    verify-wave with exit 2 (matching settings.mjs).
        bad_paths = [
            ".agent/\x00graph.json",
            ".agent/\ngraph.json",
            ".agent/\tgraph.json",
            "C:/evil.json",
            "C:evil.json",
            ".agent//graph.json",
            ".agent/./graph.json",
        ]
        for bad_path in bad_paths:
            with self.subTest(semantic_graph_path=bad_path):
                write_config(self.repo, semantic_graph_path=bad_path)
                info = self._info()
                self.assertTrue(
                    [w for w in info["config_warnings"] if "semantic_graph_path" in w],
                    f"{bad_path!r} produced no warning: {info['config_warnings']}",
                )
                code, out, err = run_cli(
                    self.cli,
                    ["--repo-dir", str(self.repo), "verify-wave", "--branch", "main", "--json"],
                )
                self.assertEqual(code, 2, f"{bad_path!r}: out={out} err={err}")
                payload = json.loads(out)
                self.assertIs(payload["ok"], False)
                self.assertIs(payload["receipt_recorded"], False)
                self.assertIn("semantic_graph_path", payload.get("error") or "")

    def test_ac2_spawn_reviewer_auto_injects_turn1_graph_orientation(self) -> None:
        def fake_rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
            if method == "GetAvailableModels":
                return {
                    "response": {
                        "models": {
                            "claude-sonnet-4": {"model": "MODEL_CLAUDE_1"},
                            "gemini-2.5-pro": {"model": "MODEL_GEMINI_1"},
                        }
                    }
                }
            if method == "GetCascadeModelConfigData":
                return {
                    "clientModelConfigs": [
                        {
                            "label": "Claude Sonnet 4",
                            "modelOrAlias": {"model": "MODEL_CLAUDE_1"},
                            "quotaInfo": {"remainingFraction": 0.85},
                        },
                        {
                            "label": "Gemini 2.5 Pro",
                            "modelOrAlias": {"model": "MODEL_GEMINI_1"},
                            "quotaInfo": {"remainingFraction": 0.90},
                        },
                    ]
                }
            return {}

        captured: list[list[str]] = []

        def fake_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
            captured.append(cmd_args)
            return subprocess.CompletedProcess(
                cmd_args,
                0,
                stdout=json.dumps(
                    {"response": {"newConversation": {"conversationId": "conv-test-0001"}}}
                ),
                stderr="",
            )

        # Without graph file -> no injection, explicit null field in payload.
        with (
            mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_rpc),
            mock.patch.object(self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"),
            mock.patch.object(self.cli, "_exec_agentapi", side_effect=fake_agentapi),
        ):
            code_no, out_no, err_no = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    "195",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "gemini-2.5-pro",
                    "--prompt",
                    "Review PR #195.",
                    "--json",
                ],
            )
        self.assertEqual(code_no, 0, err_no)
        pay_no = json.loads(out_no)
        self.assertIn("semantic_graph_path", pay_no)
        self.assertIsNone(pay_no["semantic_graph_path"])
        self.assertNotIn(".agent/graph.json", captured[-1][-1])

        # With .agent/graph.json present -> auto-injected for both adv-rev and test-rev.
        graph_file = self.repo / ".agent" / "graph.json"
        graph_file.parent.mkdir(parents=True, exist_ok=True)
        graph_file.write_text(json.dumps({"units": [{"id": "core"}]}), encoding="utf-8")

        for role in ("test-rev", "adv-rev"):
            with self.subTest(role=role):
                with (
                    mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_rpc),
                    mock.patch.object(
                        self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"
                    ),
                    mock.patch.object(self.cli, "_exec_agentapi", side_effect=fake_agentapi),
                ):
                    code, out, err = run_cli(
                        self.cli,
                        [
                            "--repo-dir",
                            str(self.repo),
                            "spawn-reviewer",
                            "--issue",
                            "195",
                            "--role",
                            role,
                            "--dev-model",
                            "gemini-2.5-pro",
                            "--prompt",
                            f"Audit {role} scope.",
                            "--json",
                        ],
                    )
                self.assertEqual(code, 0, err)
                pay = json.loads(out)
                self.assertEqual(pay.get("semantic_graph_path"), ".agent/graph.json")
                self.assertIn(".agent/graph.json", str(pay.get("semantic_graph_orientation") or ""))
                sent_prompt = captured[-1][-1]
                self.assertIn(".agent/graph.json", sent_prompt)
                self.assertRegex(sent_prompt, r"(?i)turn[- ]?1")

        # Fallback payload (agentapi unavailable) also surfaces semantic graph orientation.
        with (
            mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_rpc),
            mock.patch.object(self.cli, "_resolve_agentapi_bin", return_value=None),
        ):
            code_fb, out_fb, err_fb = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    "195",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "gemini-2.5-pro",
                    "--prompt",
                    "Audit PR #195.",
                    "--json",
                ],
            )
        self.assertEqual(code_fb, 0, err_fb)
        pay_fb = json.loads(out_fb)
        self.assertIs(pay_fb["dispatched"], False)
        self.assertEqual(pay_fb.get("semantic_graph_path"), ".agent/graph.json")
        self.assertIn(".agent/graph.json", str(pay_fb.get("semantic_graph_orientation") or ""))

        # Deduplication: if prompt already names .agent/graph.json, do not prepend duplicate header.
        with (
            mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_rpc),
            mock.patch.object(self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"),
            mock.patch.object(self.cli, "_exec_agentapi", side_effect=fake_agentapi),
        ):
            code_dup, _, err_dup = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    "195",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "gemini-2.5-pro",
                    "--prompt",
                    "Read .agent/graph.json first on Turn 1, then audit PR #195.",
                    "--json",
                ],
            )
        self.assertEqual(code_dup, 0, err_dup)
        self.assertEqual(captured[-1][-1].count(".agent/graph.json"), 1)


# ---------------------------------------------------------------------------
# Issue #195 (AC3): verify-wave runs semantic_graph_check_cmd
# ---------------------------------------------------------------------------


class VerifyWaveSemanticGraphTests(_RepoCase):
    def setUp(self) -> None:
        super().setUp()
        self.receipts_path = (
            self.repo / ".agents" / "coordinator" / "runtime" / "wave_receipts.jsonl"
        )

    def _wave(self, *extra: str, as_json: bool = True) -> tuple[int, Any]:
        argv = ["--repo-dir", str(self.repo), "verify-wave", *extra]
        if as_json:
            argv.append("--json")
        code, out, err = run_cli(self.cli, argv)
        if not as_json:
            return code, out + err
        self.assertTrue(out.strip(), f"no JSON output (exit {code}): {err}")
        return code, json.loads(out)

    def _rows(self) -> list[dict[str, Any]]:
        if not self.receipts_path.is_file():
            return []
        return [
            json.loads(ln)
            for ln in self.receipts_path.read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]

    def test_ac3_verify_wave_runs_semantic_graph_check_standalone_and_records_receipt(self) -> None:
        write_config(self.repo, semantic_graph_check_cmd="echo graph-fresh")
        head = git(self.repo, "rev-parse", "HEAD")
        code, payload = self._wave()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["skipped"], False)
        self.assertIs(payload["passed"], True)
        self.assertIs(payload["receipt_recorded"], True)
        self.assertEqual(payload["head_oid"], head)
        graph_check = payload.get("semantic_graph_check")
        self.assertIsInstance(graph_check, dict, payload)
        self.assertEqual(graph_check["command"], "echo graph-fresh")
        self.assertIs(graph_check["passed"], True)
        self.assertEqual(graph_check["exit_code"], 0)
        self.assertIn("graph-fresh", graph_check["output_tail"])
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertIs(rows[0]["passed"], True)
        self.assertEqual(rows[0]["head_oid"], head)

    def test_ac3_verify_wave_fails_fast_on_stale_graph_and_skips_wave_gate_cmd(self) -> None:
        wave_marker = self.tmp / "wave-cmd-ran.marker"
        wave_marker.unlink(missing_ok=True)
        write_config(
            self.repo,
            wave_gate_command=f"touch '{wave_marker}'",
            semantic_graph_check_cmd="echo stale-graph-index >&2; exit 4",
        )
        code, payload = self._wave()
        self.assertEqual(code, 1, payload)
        self.assertIs(payload["passed"], False)
        self.assertEqual(payload["exit_code"], 4)
        self.assertFalse(
            wave_marker.exists(), "stale graph must fail fast before wave_gate_command"
        )
        graph_check = payload.get("semantic_graph_check") or {}
        self.assertIs(graph_check.get("passed"), False)
        self.assertEqual(graph_check.get("exit_code"), 4)
        self.assertIn("stale-graph-index", payload["output_tail"])
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertIs(rows[0]["passed"], False)
        self.assertEqual(rows[0]["exit_code"], 4)

        code_txt, out_txt = self._wave(as_json=False)
        self.assertEqual(code_txt, 1, out_txt)
        self.assertIn("stale-graph-index", out_txt)

    def test_ac3_verify_wave_runs_both_graph_check_and_wave_gate_when_fresh(self) -> None:
        graph_marker = self.tmp / "graph-ran.marker"
        wave_marker = self.tmp / "wave-ran.marker"
        graph_marker.unlink(missing_ok=True)
        wave_marker.unlink(missing_ok=True)
        write_config(
            self.repo,
            semantic_graph_check_cmd=f"touch '{graph_marker}'",
            wave_gate_command=f"touch '{wave_marker}'",
        )
        code, payload = self._wave()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["passed"], True)
        self.assertTrue(graph_marker.exists())
        self.assertTrue(wave_marker.exists())
        self.assertIs((payload.get("semantic_graph_check") or {}).get("passed"), True)

        # Fresh graph + failing wave_gate_command -> exit 1 with graph passed, wave failed.
        write_config(
            self.repo,
            semantic_graph_check_cmd="echo fresh",
            wave_gate_command="echo e2e-broke; exit 3",
        )
        code2, payload2 = self._wave()
        self.assertEqual(code2, 1, payload2)
        self.assertIs(payload2["passed"], False)
        self.assertEqual(payload2["exit_code"], 3)
        self.assertIs((payload2.get("semantic_graph_check") or {}).get("passed"), True)
        self.assertIn("e2e-broke", payload2["output_tail"])

    def test_ac3_verify_wave_graph_check_enforces_clean_tree_branch_timeout_and_receipt_keys(
        self,
    ) -> None:
        marker = self.tmp / "should-not-run.marker"
        marker.unlink(missing_ok=True)
        write_config(self.repo, semantic_graph_check_cmd=f"touch '{marker}'")
        code_br, pay_br = self._wave("--branch", "preview/wave-9")
        self.assertEqual(code_br, 2, pay_br)
        self.assertFalse(marker.exists())
        self.assertFalse(self.receipts_path.exists())

        (self.repo / "README.md").write_text("# dirty\n", encoding="utf-8")
        code_dirty, pay_dirty = self._wave()
        self.assertEqual(code_dirty, 2, pay_dirty)
        self.assertFalse(marker.exists())
        self.assertFalse(self.receipts_path.exists())
        git(self.repo, "checkout", "--", "README.md")

        # Timeout on semantic_graph_check_cmd records timed_out=True and exit 1.
        write_config(self.repo, semantic_graph_check_cmd="sleep 20")
        code_to, pay_to = self._wave("--timeout-seconds", "1")
        self.assertEqual(code_to, 1, pay_to)
        self.assertIs(pay_to["timed_out"], True)
        self.assertIs((pay_to.get("semantic_graph_check") or {}).get("timed_out"), True)
        self.assertIs(self._rows()[-1]["timed_out"], True)

        # Unset semantic_graph_check_cmd preserves exact RECEIPT_KEYS on wave_receipts.jsonl rows.
        self.receipts_path.unlink()
        write_config(self.repo, wave_gate_command="true")
        code_ok, pay_ok = self._wave()
        self.assertEqual(code_ok, 0, pay_ok)
        self.assertEqual(set(self._rows()[0]), RECEIPT_KEYS)

    def test_ac3_verify_wave_refuses_when_semantic_graph_check_moves_head(self) -> None:
        wave_marker = self.tmp / "wave-after-drift.marker"
        wave_marker.unlink(missing_ok=True)
        write_config(
            self.repo,
            semantic_graph_check_cmd="git commit --allow-empty -q -m drift",
            wave_gate_command=f"touch '{wave_marker}'",
        )
        code, payload = self._wave()
        self.assertEqual(code, 2, payload)
        self.assertIs(payload["ok"], False)
        self.assertIs(payload["receipt_recorded"], False)
        self.assertFalse(self.receipts_path.exists())
        self.assertFalse(wave_marker.exists(), "HEAD drift must stop before wave_gate_command")


# ---------------------------------------------------------------------------
# Issue #196 (AC5, AC6): capsule_test_cmd, units/ capsules, clarified forbid_barrel_files
# ---------------------------------------------------------------------------


class CapsuleAndFacadeRuleTests(_RepoCase):
    _BASE_FILES = {
        ".agents/coordinator/coordinator.json": "{}\n",
        "pkg/__init__.py": "",
        "pkg/domain/__init__.py": "",
        "pkg/domain/sub/__init__.py": "",
        "src/billing.py": "def charge():\n    return 1\n",
    }
    _FEATURE_BRANCH = "feat/196-capsules"

    def setUp(self) -> None:
        super().setUp()
        self.marker = self.tmp / "gate-ran.marker"
        self.marker.unlink(missing_ok=True)

    def _gate(self, *extra: str, skip: bool = True) -> tuple[int, dict[str, Any]]:
        argv = ["--repo-dir", str(self.repo), "verify-gate", "--issue", "196", "--json", *extra]
        if skip:
            argv.append("--skip-command")
        code, out, err = run_cli(self.cli, argv)
        self.assertTrue(out.strip(), err)
        return code, json.loads(out)

    def test_ac5_capsule_test_cmd_defaults_validation_and_safe_formatting(self) -> None:
        self.assertIn("capsule_test_cmd", self.cli.DEFAULT_CONFIG)
        self.assertIsNone(self.cli.DEFAULT_CONFIG["capsule_test_cmd"])
        self.assertIn("capsule_test_cmd", self._info())
        self.assertIsNone(self._info()["capsule_test_cmd"])

        write_config(self.repo, capsule_test_cmd="  ./scripts/test_capsule.sh <name>  ")
        info = self._info()
        self.assertEqual(info["capsule_test_cmd"], "./scripts/test_capsule.sh <name>")
        self.assertFalse(
            [w for w in info["config_warnings"] if "capsule_test_cmd" in w],
            info["config_warnings"],
        )

        # Invalid capsule_test_cmd warns in info and refuses verify-gate before gate_command runs.
        _commit_files(self.repo, {"units/auth/handler.py": "# AGENT_UNIT: auth\nx = 1\n"}, "unit")
        for bad in ("", "   ", 99, ["pytest"]):
            with self.subTest(bad=bad):
                write_config(
                    self.repo,
                    gate_command=f"touch '{self.marker}'",
                    capsule_test_cmd=bad,
                )
                info_bad = self._info()
                self.assertTrue(
                    [w for w in info_bad["config_warnings"] if "capsule_test_cmd" in w],
                    info_bad["config_warnings"],
                )
                code, payload = self._gate(skip=False)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["passed"])
                self.assertFalse(self.marker.exists())
                invalid_findings = [
                    f for f in payload["structural_findings"] if f["kind"] == "invalid_setting"
                ]
                self.assertTrue(
                    any("capsule_test_cmd" in f["detail"] for f in invalid_findings),
                    payload["structural_findings"],
                )

        # Public helper resolve_capsule_test_command formats safely and rejects unsafe names.
        wf = _workflow_profiles_module()
        resolver = getattr(wf, "resolve_capsule_test_command", None)
        self.assertIsNotNone(resolver, "workflow_profiles must export resolve_capsule_test_command")
        assert resolver is not None

        cmd1, err1 = resolver({"capsule_test_cmd": "./scripts/test_capsule.sh <name>"}, "auth")
        self.assertIsNone(err1)
        self.assertEqual(cmd1, "./scripts/test_capsule.sh auth")

        cmd2, err2 = resolver({"capsule_test_cmd": "pytest units/{capsule}"}, "billing/invoices")
        self.assertIsNone(err2)
        self.assertEqual(cmd2, "pytest units/billing/invoices")

        cmd3, err3 = resolver({"capsule_test_cmd": "./scripts/test_capsule.sh"}, "payments")
        self.assertIsNone(err3)
        self.assertEqual(cmd3, "./scripts/test_capsule.sh payments")

        cmd_none, err_none = resolver({"capsule_test_cmd": None}, "auth")
        self.assertIsNone(cmd_none)
        self.assertIsNone(err_none)

        for unsafe in ("", "   ", "../auth", "/abs/auth", "auth; rm -rf /", "auth$(id)"):
            with self.subTest(unsafe=unsafe):
                bad_cmd, bad_err = resolver(
                    {"capsule_test_cmd": "./scripts/test_capsule.sh <name>"}, unsafe
                )
                self.assertIsNone(bad_cmd)
                self.assertIsNotNone(bad_err)

    def test_ac5_verify_gate_reports_touched_capsules_for_flat_and_sharded_units(self) -> None:
        write_config(self.repo, capsule_test_cmd="./scripts/test_capsule.sh <name>")
        _commit_files(
            self.repo,
            {
                "units/auth/handler.py": (
                    "# AGENT_UNIT: auth handler\ndef handle():\n    return True\n"
                ),
                "units/auth/test_handler.py": "def test_handle():\n    assert True\n",
                "units/billing/invoices/calc.py": (
                    "# AGENT_UNIT: invoice totals\ndef total():\n    return 0\n"
                ),
            },
            "add capsules",
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload.get("capsule_test_cmd"), "./scripts/test_capsule.sh <name>")
        self.assertEqual(payload.get("touched_capsules"), ["auth", "billing/invoices"])

    def test_272_detect_touched_capsules_domain_init_and_input_orders(self) -> None:
        detect = _workflow_profiles_module().detect_touched_capsules

        # AC4 + AC7: domain initializer + single nested capsule in both input orders.
        expected_single = ["billing/invoices"]
        self.assertEqual(detect(["units/billing/invoices/handler.py"]), expected_single)
        self.assertEqual(
            detect(["units/billing/__init__.py", "units/billing/invoices/handler.py"]),
            expected_single,
        )
        self.assertEqual(
            detect(["units/billing/invoices/handler.py", "units/billing/__init__.py"]),
            expected_single,
        )

        # AC5 + AC7: multiple nested capsules + duplicate files in sorted order, both orders.
        expected_two = ["billing/invoices", "billing/refunds"]
        self.assertEqual(
            detect(
                [
                    "units/billing/__init__.py",
                    "units/billing/invoices/handler.py",
                    "units/billing/refunds/handler.py",
                    "units/billing/invoices/test_handler.py",
                ]
            ),
            expected_two,
        )
        self.assertEqual(
            detect(
                [
                    "units/billing/refunds/handler.py",
                    "units/billing/invoices/test_handler.py",
                    "units/billing/invoices/handler.py",
                    "units/billing/__init__.py",
                ]
            ),
            expected_two,
        )

        # AC6 + AC7: nested capsules with domain initializer + sibling flat capsule, mixed orders.
        expected_mixed = ["billing/invoices", "billing/refunds", "search"]
        self.assertEqual(
            detect(
                [
                    "units/billing/__init__.py",
                    "units/billing/invoices/handler.py",
                    "units/billing/refunds/handler.py",
                    "units/search/query.py",
                ]
            ),
            expected_mixed,
        )
        self.assertEqual(
            detect(
                [
                    "units/search/query.py",
                    "units/billing/refunds/handler.py",
                    "units/billing/invoices/handler.py",
                    "units/billing/__init__.py",
                ]
            ),
            expected_mixed,
        )

        # AC6: flat-only (including __init__.py alone) and nested-only stay intact.
        self.assertEqual(detect(["units/auth/handler.py", "units/auth/test_handler.py"]), ["auth"])
        self.assertEqual(detect(["units/auth/__init__.py"]), ["auth"])
        self.assertEqual(detect(["units/billing/invoices/calc.py"]), ["billing/invoices"])

        # AC6 + AC7: flat capsule with direct file + helper subdirectory stays flat, both orders.
        for paths in (
            ["units/auth/handler.py", "units/auth/helpers/token.py"],
            ["units/auth/helpers/token.py", "units/auth/handler.py"],
            ["units/auth/__init__.py", "units/auth/handler.py", "units/auth/helpers/token.py"],
            ["units/auth/helpers/token.py", "units/auth/__init__.py", "units/auth/handler.py"],
        ):
            with self.subTest(paths=paths):
                self.assertEqual(detect(paths), ["auth"])

    def test_272_verify_gate_keeps_nested_capsules_when_domain_initializer_changes(self) -> None:
        write_config(self.repo, capsule_test_cmd="./scripts/test_capsule.sh <name>")
        _commit_files(
            self.repo,
            {
                "units/billing/__init__.py": "",
                "units/billing/invoices/handler.py": (
                    "# AGENT_UNIT: invoice handler\ndef run():\n    return True\n"
                ),
            },
            "touch billing domain init and invoices capsule",
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload.get("touched_capsules"), ["billing/invoices"])

        _commit_files(
            self.repo,
            {
                "units/billing/refunds/handler.py": (
                    "# AGENT_UNIT: refund handler\ndef run():\n    return True\n"
                ),
                "units/billing/invoices/test_handler.py": "def test_run():\n    assert True\n",
                "units/search/query.py": (
                    "# AGENT_UNIT: search query\ndef search():\n    return []\n"
                ),
            },
            "add refunds capsule and search flat capsule",
        )
        code2, payload2 = self._gate()
        self.assertEqual(code2, 0, payload2)
        self.assertEqual(
            payload2.get("touched_capsules"), ["billing/invoices", "billing/refunds", "search"]
        )

        _commit_files(
            self.repo,
            {
                "units/auth/handler.py": (
                    "# AGENT_UNIT: auth handler\ndef handle():\n    return True\n"
                ),
                "units/auth/helpers/token.py": (
                    "# AGENT_UNIT: token helper\ndef parse():\n    return ''\n"
                ),
            },
            "add flat auth capsule with helper subdir",
        )
        code3, payload3 = self._gate()
        self.assertEqual(code3, 0, payload3)
        self.assertEqual(
            payload3.get("touched_capsules"),
            ["auth", "billing/invoices", "billing/refunds", "search"],
        )

    def test_ac6_forbid_barrel_files_allows_small_python_leaf_subpackages_and_capsules(
        self,
    ) -> None:
        write_config(
            self.repo,
            forbid_barrel_files=True,
            max_unit_lines=150,
            require_agent_unit_headers=True,
        )
        _commit_files(
            self.repo,
            {
                "pkg/billing/calc.py": "# AGENT_UNIT: billing math\ndef total():\n    return 42\n",
                "pkg/billing/__init__.py": (
                    "# AGENT_UNIT: billing leaf subpackage facade\n"
                    "from __future__ import annotations\n"
                    "from .calc import total\n\n"
                    '__all__ = ["total"]\n'
                ),
                "units/auth/verify.py": (
                    "# AGENT_UNIT: auth verify\ndef check():\n    return True\n"
                ),
                "units/auth/__init__.py": (
                    "# AGENT_UNIT: auth capsule exports\nfrom .verify import check\n"
                ),
                "units/billing/refunds/refund.py": (
                    "# AGENT_UNIT: refund processor\ndef run():\n    return True\n"
                ),
                "units/billing/refunds/__init__.py": (
                    "# AGENT_UNIT: refunds capsule exports\nfrom .refund import run\n"
                ),
                "src/legacy_facade.py": (
                    "# AGENT_UNIT: strangler-fig facade for billing\n"
                    "from pkg.billing import total\n"
                ),
            },
            "add leaf subpackages, capsules, and facade",
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["structural_findings"], [])

    def test_ac6_forbid_barrel_files_allows_brownfield_strangler_module_to_package_conversion(
        self,
    ) -> None:
        write_config(
            self.repo,
            forbid_barrel_files=True,
            max_unit_lines=150,
            require_agent_unit_headers=True,
        )
        # Convert monolith src/billing.py (no src/__init__.py!) into leaf package src/billing/.
        git(self.repo, "rm", "-q", "src/billing.py")
        _commit_files(
            self.repo,
            {
                "src/billing/core.py": (
                    "# AGENT_UNIT: billing charge\ndef charge():\n    return 1\n"
                ),
                "src/billing/__init__.py": (
                    "# AGENT_UNIT: strangler-fig facade for billing package\n"
                    "from .core import charge\n"
                    '__all__ = ["charge"]\n'
                ),
            },
            "strangler module-to-package conversion",
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["structural_findings"], [])

    def test_ac6_forbid_barrel_files_still_blocks_central_nonleaf_crosspkg_and_oversized(
        self,
    ) -> None:
        write_config(self.repo, forbid_barrel_files=True, max_unit_lines=6)
        _commit_files(
            self.repo,
            {
                # Valid leaf subpackage in the same commit must NOT be flagged.
                "pkg/leaf_ok/__init__.py": "from .helper import ok\n",
                "pkg/leaf_ok/helper.py": "def ok():\n    return 1\n",
                # Central & repo-wide barrels: must remain blocked.
                "web/index.ts": "export * from './a';\n",
                "web/ui/index.tsx": "export { Btn } from './Btn';\n",
                "rootpkg/__init__.py": "from .a import x\n",
                "src/central/__init__.py": "from .a import x\n",
                # Non-leaf package: pkg/domain/mid/ has child subpackage child/__init__.py.
                "pkg/domain/mid/__init__.py": "from .leaf import y\n",
                "pkg/domain/mid/child/__init__.py": "",
                # Leaf subpackage importing outside direct local siblings.
                "pkg/leaf_parent/__init__.py": "from ..domain import x\n",
                "pkg/leaf_ext/__init__.py": "import json\n",
                "pkg/leaf_nested/__init__.py": "from .sub.mod import y\n",
                # Oversized leaf subpackage (> max_unit_lines=6).
                "pkg/leaf_big/__init__.py": "".join(f"from .m{i} import fn{i}\n" for i in range(8)),
                # Unparsable leaf subpackage fails closed as unreadable_file.
                "pkg/leaf_bad/__init__.py": "def broken(:\n",
            },
            "mixed valid leaf and blocked barrels",
        )

        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            _paths(payload, "barrel_file"),
            [
                "pkg/domain/mid/__init__.py",
                "pkg/leaf_big/__init__.py",
                "pkg/leaf_ext/__init__.py",
                "pkg/leaf_nested/__init__.py",
                "pkg/leaf_parent/__init__.py",
                "rootpkg/__init__.py",
                "src/central/__init__.py",
                "web/index.ts",
                "web/ui/index.tsx",
            ],
        )
        self.assertEqual(_paths(payload, "unreadable_file"), ["pkg/leaf_bad/__init__.py"])


# ---------------------------------------------------------------------------
# Issue #197 (AC8, AC9, AC10): unattended mode and quota-bucket fallback routing
# ---------------------------------------------------------------------------


class UnattendedAndQuotaFallbackTests(_RepoCase):
    def _catalog_rpc(
        self,
        *,
        claude_frac: float = 0.80,
        openai_frac: float = 0.80,
        gemini_frac: float = 0.90,
        flash_frac: float = 0.98,
        shared_3p_pool: bool = False,
    ) -> Any:
        catalog = {
            "response": {
                "models": {
                    "claude-sonnet-4": {"model": "MODEL_CLAUDE_1", "disabled": False},
                    "gpt-4o": {"model": "MODEL_OPENAI_1", "disabled": False},
                    "gemini-2.5-pro": {"model": "MODEL_GEMINI_1", "disabled": False},
                    "gemini-2.5-flash": {"model": "MODEL_GEMINI_2", "disabled": False},
                },
                "agentModelSorts": [
                    {
                        "groups": [
                            {
                                "modelIds": [
                                    "claude-sonnet-4",
                                    "gpt-4o",
                                    "gemini-2.5-pro",
                                    "gemini-2.5-flash",
                                ]
                            }
                        ]
                    }
                ],
            }
        }
        cascade = {
            "clientModelConfigs": [
                {
                    "label": "Claude Sonnet 4",
                    "modelOrAlias": {"model": "MODEL_CLAUDE_1"},
                    "quotaInfo": {"remainingFraction": claude_frac},
                },
                {
                    "label": "GPT-4o",
                    "modelOrAlias": {"model": "MODEL_OPENAI_1"},
                    "quotaInfo": {"remainingFraction": openai_frac},
                },
                {
                    "label": "Gemini 2.5 Pro",
                    "modelOrAlias": {"model": "MODEL_GEMINI_1"},
                    "quotaInfo": {"remainingFraction": gemini_frac},
                },
                {
                    "label": "Gemini 2.5 Flash",
                    "modelOrAlias": {"model": "MODEL_GEMINI_2"},
                    "quotaInfo": {"remainingFraction": flash_frac},
                },
            ]
        }
        summary = (
            {
                "response": {
                    "groups": [
                        {
                            "displayName": "Third-Party Models",
                            "description": "Models within this group: Claude Sonnet 4, GPT-4o",
                            "buckets": [
                                {
                                    "bucketId": "3p-weekly",
                                    "window": "7d",
                                    "remainingFraction": min(claude_frac, openai_frac),
                                }
                            ],
                        },
                        {
                            "displayName": "Gemini Models",
                            "description": "Models within this group: Gemini 2.5 Pro",
                            "buckets": [
                                {
                                    "bucketId": "gemini-weekly",
                                    "window": "7d",
                                    "remainingFraction": gemini_frac,
                                }
                            ],
                        },
                    ]
                }
            }
            if shared_3p_pool
            else {}
        )

        def _rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
            if method == "GetAvailableModels":
                return catalog
            if method == "GetCascadeModelConfigData":
                return cascade
            if method == "RetrieveUserQuotaSummary":
                return summary
            return {}

        return _rpc

    def test_ac8_unattended_defaults_local_override_and_validation(self) -> None:
        self.assertIn("unattended", self.cli.DEFAULT_CONFIG)
        self.assertIs(self.cli.DEFAULT_CONFIG["unattended"], False)

        info = self._info()
        self.assertIs(info.get("unattended"), False)
        self.assertFalse(
            [w for w in info["config_warnings"] if "unattended" in w],
            info["config_warnings"],
        )

        write_config(self.repo, unattended=False)
        _write_local_config(self.repo, unattended=True)
        local_info = self._info()
        self.assertIs(local_info.get("unattended"), True)
        self.assertFalse(
            [w for w in local_info["config_warnings"] if "unattended" in w],
            local_info["config_warnings"],
        )

        for bad in ("true", 1, None, ["yes"]):
            with self.subTest(bad=bad):
                _write_local_config(self.repo, unattended=bad)
                bad_info = self._info()
                self.assertIs(bad_info.get("unattended"), False)
                warnings = [w for w in bad_info["config_warnings"] if "unattended" in w]
                self.assertEqual(len(warnings), 1, bad_info["config_warnings"])

    def test_ac9_quota_fallback_settings_defaults_local_override_and_fail_closed(self) -> None:
        self.assertIn("quota_fallback_models", self.cli.DEFAULT_CONFIG)
        self.assertEqual(self.cli.DEFAULT_CONFIG["quota_fallback_models"], [])
        self.assertIn("quota_threshold_pct", self.cli.DEFAULT_CONFIG)
        self.assertIsNone(self.cli.DEFAULT_CONFIG["quota_threshold_pct"])

        default_info = self._info()
        self.assertEqual(default_info.get("quota_fallback_models"), [])
        self.assertIn("quota_threshold_pct", default_info)
        self.assertIsNone(default_info["quota_threshold_pct"])
        self.assertFalse(
            [
                w
                for w in default_info["config_warnings"]
                if "quota_fallback_models" in w or "quota_threshold_pct" in w
            ],
            default_info["config_warnings"],
        )

        _write_local_config(
            self.repo,
            quota_fallback_models=[" claude-sonnet-4 ", "gemini-2.5-pro", "claude-sonnet-4"],
            quota_threshold_pct=20,
        )
        info = self._info()
        self.assertEqual(info.get("quota_fallback_models"), ["claude-sonnet-4", "gemini-2.5-pro"])
        self.assertEqual(info.get("quota_threshold_pct"), 20)
        self.assertFalse(
            [
                w
                for w in info["config_warnings"]
                if "quota_fallback_models" in w or "quota_threshold_pct" in w
            ],
            info["config_warnings"],
        )

        bad_cases: list[dict[str, Any]] = [
            {"quota_fallback_models": "gemini-2.5-pro"},
            {"quota_fallback_models": [""]},
            {"quota_fallback_models": ["   "]},
            {"quota_fallback_models": [7]},
            {"quota_threshold_pct": 0},
            {"quota_threshold_pct": -5},
            {"quota_threshold_pct": 101},
            {"quota_threshold_pct": True},
            {"quota_threshold_pct": "20"},
            {"quota_threshold_pct": 12.5},
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad):
                _write_local_config(self.repo, **bad)
                key = next(iter(bad))
                bad_info = self._info()
                warnings = [w for w in bad_info["config_warnings"] if key in w]
                self.assertEqual(len(warnings), 1, bad_info["config_warnings"])

                with mock.patch.object(self.cli, "_call_ls_rpc", side_effect=self._catalog_rpc()):
                    code, out, err = run_cli(
                        self.cli, ["--repo-dir", str(self.repo), "models", "--json"]
                    )
                self.assertEqual(code, 2, f"{bad}: out={out} err={err}")
                payload = json.loads(out)
                self.assertIn(key, payload.get("error") or "")

    def test_ac10_models_auto_failover_across_buckets_and_shared_pools(self) -> None:
        _write_local_config(
            self.repo,
            quota_fallback_models=["claude-sonnet-4", "gpt-4o", "gemini-2.5-pro"],
            quota_threshold_pct=25,
        )

        # Case A: primary healthy -> stays on primary, no bucket failover.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.60, openai_frac=0.80, gemini_frac=0.90),
        ):
            code_a, out_a, err_a = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_a, 0, err_a)
        pay_a = json.loads(out_a)
        self.assertEqual(pay_a["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIs(pay_a.get("bucket_fallback_active"), False)
        self.assertIs(pay_a["quota_fallback"], False)
        self.assertEqual(pay_a.get("quota_threshold_pct"), 25)
        self.assertEqual(pay_a.get("depleted_buckets"), [])

        # Case B: primary drops below 25% -> picks first healthy fallback (gpt-4o, in order).
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.18, openai_frac=0.75, gemini_frac=0.90),
        ):
            code_b, out_b, err_b = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_b, 0, err_b)
        pay_b = json.loads(out_b)
        self.assertEqual(pay_b["recommended"]["catalog_id"], "gpt-4o")
        self.assertIs(pay_b.get("bucket_fallback_active"), True)
        self.assertIs(pay_b["quota_fallback"], True)
        self.assertEqual(
            [b["catalog_id"] for b in (pay_b.get("healthy_fallback_buckets") or [])],
            ["gpt-4o", "gemini-2.5-pro"],
        )
        depleted_b = pay_b.get("depleted_buckets") or []
        self.assertTrue(
            any(d["catalog_id"] == "claude-sonnet-4" for d in depleted_b),
            depleted_b,
        )

        # Text output also mentions failover cleanly.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.18, openai_frac=0.75, gemini_frac=0.90),
        ):
            code_txt, out_txt, err_txt = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                ],
            )
        self.assertEqual(code_txt, 0, err_txt)
        self.assertIn("gpt-4o", out_txt)
        self.assertIn("25%", out_txt)

        # Case C: shared quota pool depletion skips all models in that depleted bucket.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(
                claude_frac=0.18, openai_frac=0.95, gemini_frac=0.85, shared_3p_pool=True
            ),
        ):
            code_c, out_c, err_c = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_c, 0, err_c)
        pay_c = json.loads(out_c)
        self.assertEqual(pay_c["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_c.get("bucket_fallback_active"), True)
        self.assertIs(pay_c["quota_fallback"], True)

        # Case D: vendor-family fallback entries + --dev-model as primary for role=dev.
        _write_local_config(
            self.repo,
            quota_fallback_models=["Claude", "Gemini"],
            quota_threshold_pct=20,
        )
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.10, openai_frac=0.10, gemini_frac=0.82),
        ):
            code_d, out_d, err_d = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_d, 0, err_d)
        pay_d = json.loads(out_d)
        self.assertEqual(pay_d["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_d.get("bucket_fallback_active"), True)

    def test_ac10_cross_family_review_and_spawn_reviewer_honor_fallback_and_threshold(self) -> None:
        _write_local_config(
            self.repo,
            cross_family_review=True,
            quota_fallback_models=["gpt-4o", "gemini-2.5-pro", "claude-sonnet-4"],
            quota_threshold_pct=30,
        )
        # Opposite family #1 (gpt-4o=20%) is below 30% -> picks #2 (gemini-2.5-pro=70%).
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.85, openai_frac=0.20, gemini_frac=0.70),
        ):
            code1, out1, err1 = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code1, 0, err1)
        pay1 = json.loads(out1)
        self.assertEqual(pay1["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertEqual(pay1.get("quota_threshold_pct"), 30)

        # Both opposite families below 30% -> falls back to healthy configured claude-sonnet-4.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.85, openai_frac=0.20, gemini_frac=0.25),
        ):
            code2, out2, err2 = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code2, 0, err2)
        pay2 = json.loads(out2)
        self.assertEqual(pay2["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIs(pay2["quota_fallback"], True)
        self.assertIs(pay2.get("bucket_fallback_active"), True)

        # spawn-reviewer propagates the same fallback selection.
        captured: list[list[str]] = []

        def fake_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
            captured.append(cmd_args)
            return subprocess.CompletedProcess(
                cmd_args,
                0,
                stdout=json.dumps(
                    {"response": {"newConversation": {"conversationId": "conv-test-0002"}}}
                ),
                stderr="",
            )

        with (
            mock.patch.object(
                self.cli,
                "_call_ls_rpc",
                side_effect=self._catalog_rpc(claude_frac=0.85, openai_frac=0.20, gemini_frac=0.25),
            ),
            mock.patch.object(self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"),
            mock.patch.object(self.cli, "_exec_agentapi", side_effect=fake_agentapi),
        ):
            code_sp, out_sp, err_sp = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    "197",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--prompt",
                    "Review #197.",
                    "--json",
                ],
            )
        self.assertEqual(code_sp, 0, err_sp)
        pay_sp = json.loads(out_sp)
        self.assertEqual(pay_sp["selected_model"], "claude-sonnet-4")
        self.assertIs(pay_sp["quota_fallback"], True)

    def test_ac9_ac10_threshold_defaults_inclusive_boundary_all_depleted_and_backwards_compat(
        self,
    ) -> None:
        # 1. quota_threshold_pct unset -> defaults to min_cross_family_quota_pct (15, or custom).
        _write_local_config(
            self.repo,
            quota_fallback_models=["claude-sonnet-4", "gemini-2.5-pro"],
        )
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.14, openai_frac=0.50, gemini_frac=0.80),
        ):
            code_def, out_def, err_def = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_def, 0, err_def)
        pay_def = json.loads(out_def)
        self.assertEqual(pay_def.get("quota_threshold_pct"), 15)
        self.assertEqual(pay_def["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_def.get("bucket_fallback_active"), True)

        _write_local_config(
            self.repo,
            min_cross_family_quota_pct=22,
            quota_fallback_models=["claude-sonnet-4", "gemini-2.5-pro"],
        )
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.21, openai_frac=0.50, gemini_frac=0.80),
        ):
            code_cust, out_cust, err_cust = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_cust, 0, err_cust)
        pay_cust = json.loads(out_cust)
        self.assertEqual(pay_cust.get("quota_threshold_pct"), 22)
        self.assertEqual(pay_cust["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_cust.get("bucket_fallback_active"), True)

        # 2. Inclusive boundary: pct == quota_threshold_pct stays healthy on primary.
        _write_local_config(
            self.repo,
            quota_fallback_models=["claude-sonnet-4", "gemini-2.5-pro"],
            quota_threshold_pct=25,
        )
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.25, openai_frac=0.50, gemini_frac=0.90),
        ):
            code_eq, out_eq, err_eq = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_eq, 0, err_eq)
        pay_eq = json.loads(out_eq)
        self.assertEqual(pay_eq["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIs(pay_eq.get("bucket_fallback_active"), False)
        self.assertIs(pay_eq["quota_fallback"], False)

        # 3. All configured fallback buckets depleted -> degrades gracefully to highest remaining.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.10, openai_frac=0.12, gemini_frac=0.14),
        ):
            code_low, out_low, err_low = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "dev",
                    "--primary-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_low, 0, err_low)
        pay_low = json.loads(out_low)
        self.assertIsNotNone(pay_low.get("recommended"))
        self.assertEqual(pay_low["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_low["quota_fallback"], True)
        self.assertIs(pay_low.get("bucket_fallback_active"), True)
        self.assertEqual(pay_low.get("healthy_fallback_buckets"), [])
        self.assertTrue(pay_low.get("depleted_buckets"))

        # 4. Backwards compatibility when quota_fallback_models is unset ([]).
        (self.repo / ".agents" / "coordinator" / "coordinator.local.json").unlink()
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.80, openai_frac=0.70, gemini_frac=0.90),
        ):
            code_bc, out_bc, err_bc = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "gemini-2.5-pro",
                    "--json",
                ],
            )
        self.assertEqual(code_bc, 0, err_bc)
        pay_bc = json.loads(out_bc)
        self.assertEqual(pay_bc["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIs(pay_bc["quota_fallback"], False)
        self.assertIs(pay_bc.get("bucket_fallback_active"), False)
        self.assertEqual(pay_bc.get("quota_fallback_models"), [])
        self.assertEqual(pay_bc.get("quota_threshold_pct"), 15)

        # Direct select_reviewer_model call with legacy kwargs remains backwards-compatible.
        legacy = self.cli.select_reviewer_model(
            pay_bc["models"],
            dev_model="gemini-2.5-pro",
            role="adv-rev",
            cross_family_review=True,
            min_quota_pct=15,
        )
        self.assertEqual(legacy["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIs(legacy["quota_fallback"], False)
        self.assertIs(legacy.get("bucket_fallback_active"), False)

    def test_ac10_b2_cross_family_priority_order_avoids_false_positive_failover(self) -> None:
        # #1 opposite-family choice (gemini-2.5-pro=90%) is healthy while lower-priority
        # #2 backup (gpt-4o=5%) is depleted -> must NOT flag bucket_fallback_active.
        _write_local_config(
            self.repo,
            cross_family_review=True,
            quota_fallback_models=["claude-sonnet-4", "gemini-2.5-pro", "gpt-4o"],
            quota_threshold_pct=25,
        )
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.85, gemini_frac=0.90, openai_frac=0.05),
        ):
            code_ok, out_ok, err_ok = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
            code_txt, out_txt, err_txt = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                ],
            )
        self.assertEqual(code_ok, 0, err_ok)
        self.assertEqual(code_txt, 0, err_txt)
        pay_ok = json.loads(out_ok)
        self.assertEqual(pay_ok["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(pay_ok["bucket_fallback_active"], False)
        self.assertIs(pay_ok["quota_fallback"], False)
        self.assertNotIn("failover active", out_txt.lower())

        # Flip priority: #1 opposite choice (gemini-2.5-pro=5%) depleted, #2 (gpt-4o=90%) healthy
        # -> MUST flag bucket_fallback_active=True and pick gpt-4o.
        with mock.patch.object(
            self.cli,
            "_call_ls_rpc",
            side_effect=self._catalog_rpc(claude_frac=0.85, gemini_frac=0.05, openai_frac=0.90),
        ):
            code_fb, out_fb, err_fb = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "models",
                    "--role",
                    "adv-rev",
                    "--dev-model",
                    "claude-sonnet-4",
                    "--json",
                ],
            )
        self.assertEqual(code_fb, 0, err_fb)
        pay_fb = json.loads(out_fb)
        self.assertEqual(pay_fb["recommended"]["catalog_id"], "gpt-4o")
        self.assertIs(pay_fb["bucket_fallback_active"], True)
        self.assertIs(pay_fb["quota_fallback"], True)

    def test_ac10_b3_fallback_branches_prefer_healthy_pool_over_depleted_shared_pool(self) -> None:
        shared_pool_models = [
            {
                "catalog_id": "claude-sonnet-4",
                "label": "Claude Sonnet 4",
                "vendor_family": "Claude",
                "tier": "frontier",
                "pct": 10,
                "quota_pool": "3P",
            },
            {
                "catalog_id": "gpt-4o",
                "label": "GPT-4o",
                "vendor_family": "OpenAI",
                "tier": "frontier",
                "pct": 90,
                "quota_pool": "3P",
            },
            {
                "catalog_id": "gemini-2.5-pro",
                "label": "Gemini 2.5 Pro",
                "vendor_family": "Gemini",
                "tier": "frontier",
                "pct": 80,
                "quota_pool": "Gemini",
            },
        ]

        # 1. fb_entries all-depleted branch (dev role): claude & gpt-4o share depleted "3P" pool;
        #    must pick healthy "Gemini" pool instead of gpt-4o (90% but trapped in depleted "3P").
        dev_decision = self.cli.select_reviewer_model(
            shared_pool_models,
            role="dev",
            quota_fallback_models=["claude-sonnet-4"],
            quota_threshold_pct=25,
        )
        self.assertEqual(dev_decision["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(dev_decision["quota_fallback"], True)
        self.assertIs(dev_decision["bucket_fallback_active"], True)

        # 2. Cross-family all-opposite-depleted branch: dev is Gemini, both opposite-family models
        #    share depleted "3P" pool -> must prefer healthy Gemini pool over depleted-pool gpt-4o.
        rev_decision = self.cli.select_reviewer_model(
            shared_pool_models,
            dev_model="gemini-2.5-pro",
            role="adv-rev",
            cross_family_review=True,
            quota_fallback_models=["claude-sonnet-4"],
            quota_threshold_pct=25,
        )
        self.assertEqual(rev_decision["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertIs(rev_decision["quota_fallback"], True)
        self.assertIs(rev_decision["bucket_fallback_active"], True)

        # 3. Healthy unknown-quota model (pct=None) in healthy family beats depleted shared pool.
        unknown_healthy_models = [
            {
                "catalog_id": "claude-sonnet-4",
                "label": "Claude Sonnet 4",
                "vendor_family": "Claude",
                "tier": "frontier",
                "pct": 10,
                "quota_pool": "3P",
            },
            {
                "catalog_id": "gpt-4o",
                "label": "GPT-4o",
                "vendor_family": "OpenAI",
                "tier": "frontier",
                "pct": 95,
                "quota_pool": "3P",
            },
            {
                "catalog_id": "gemini-2.5-pro",
                "label": "Gemini 2.5 Pro",
                "vendor_family": "Gemini",
                "tier": "frontier",
                "pct": None,
                "quota_pool": "Gemini",
            },
        ]
        unk_decision = self.cli.select_reviewer_model(
            unknown_healthy_models,
            role="dev",
            quota_fallback_models=["claude-sonnet-4"],
            quota_threshold_pct=25,
        )
        self.assertEqual(unk_decision["recommended"]["catalog_id"], "gemini-2.5-pro")


# ---------------------------------------------------------------------------
# AC4, AC7, AC11, AC12: Playbook docs, byte caps, module caps, and import DAG
# ---------------------------------------------------------------------------


class Level2PlaybookAndArchitectureTests(unittest.TestCase):
    def _ref(self, name: str) -> str:
        text = (REFS_DIR / name).read_text(encoding="utf-8")
        self.assertLessEqual(len(_body_of(text).encode("utf-8")), REF_LIMIT, name)
        return text

    def test_ac4_semantic_graph_and_sharding_documented_across_playbooks(self) -> None:
        playbook = self._ref("agent-optimized-dev.md")
        for token in (
            ".agent/graph.json",
            "semantic_graph_path",
            "semantic_graph_check_cmd",
            ".agent/graph.index.json",
            ".agent/graphs/<domain>.json",
            "500",
            "verify-wave",
        ):
            self.assertIn(token, playbook, f"agent-optimized-dev.md missing {token}")

        setup = self._ref("setup-and-backends.md")
        for token in ("semantic_graph_path", "semantic_graph_check_cmd", ".agent/graph.json"):
            self.assertIn(token, setup, f"setup-and-backends.md missing {token}")

        gates14 = self._ref("gates-1-to-4.md")
        self.assertIn(".agent/graph.json", gates14)
        self.assertIn("semantic_graph_present", gates14)

        gate5 = self._ref("gate-5-ready-and-merge.md")
        self.assertIn("semantic_graph_check_cmd", gate5)

        for role_doc in (
            "role-developer.md",
            "role-test-reviewer.md",
            "role-adversarial-reviewer.md",
        ):
            text = self._ref(role_doc)
            self.assertIn(".agent/graph.json", text, f"{role_doc} missing .agent/graph.json")
            self.assertRegex(text, r"(?i)turn[- ]?1", f"{role_doc} missing Turn-1 guidance")

        starter = AGENTS_TEMPLATE.read_text(encoding="utf-8")
        self.assertIn(".agent/graph.json", starter)

    def test_ac7_capsules_and_strangler_facade_documented_across_playbooks(self) -> None:
        playbook = self._ref("agent-optimized-dev.md")
        for token in (
            "units/<name>/",
            "units/<domain>/<name>/",
            "spec.md",
            "capsule_test_cmd",
            "strangler-fig",
            "__init__.py",
        ):
            self.assertIn(token, playbook, f"agent-optimized-dev.md missing {token}")

        setup = self._ref("setup-and-backends.md")
        self.assertIn("capsule_test_cmd", setup)
        self.assertRegex(setup, r"(?i)leaf subpackage|strangler-fig")

        dev = self._ref("role-developer.md")
        self.assertIn("capsule_test_cmd", dev)
        self.assertRegex(dev, r"(?i)leaf subpackage|strangler-fig")

        test_rev = self._ref("role-test-reviewer.md")
        self.assertIn("capsule_test_cmd", test_rev)

        adv_rev = self._ref("role-adversarial-reviewer.md")
        self.assertRegex(adv_rev, r"(?i)leaf subpackage")
        self.assertRegex(adv_rev, r"(?i)strangler-fig")

        starter = AGENTS_TEMPLATE.read_text(encoding="utf-8")
        self.assertIn("units/", starter)
        self.assertIn("capsule_test_cmd", starter)

    def test_ac11_unattended_and_quota_fallback_documented_with_hard_gate_guardrails(self) -> None:
        skill_body = _body_of(SKILL_MD.read_text(encoding="utf-8"))
        self.assertLessEqual(len(skill_body.encode("utf-8")), SKILL_HEADROOM_LIMIT)
        self.assertIn("unattended", skill_body)

        setup = self._ref("setup-and-backends.md")
        for token in (
            "unattended",
            "coordinator.local.json",
            "quota_fallback_models",
            "quota_threshold_pct",
        ):
            self.assertIn(token, setup, f"setup-and-backends.md missing {token}")

        loops = self._ref("review-loops-and-red-flags.md")
        for token in ("unattended", "verify-gate", "verify-wave", "auto_merge"):
            self.assertIn(token, loops, f"review-loops-and-red-flags.md missing {token}")

        routing = self._ref("model-routing.md")
        for token in ("quota_fallback_models", "quota_threshold_pct", "coordinator.local.json"):
            self.assertIn(token, routing, f"model-routing.md missing {token}")

    def test_ac12_module_caps_public_helpers_and_dag_invariants(self) -> None:
        for rel in (
            "coord_lib/workflow_profiles.py",
            "coord_lib/wave_gate.py",
            "coord_lib/models.py",
            "coord_lib/config.py",
            "coord_lib/worktrees_gates.py",
            "coord_cli.py",
        ):
            path = SCRIPTS_DIR / rel
            lines = path.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(len(lines), 2500, f"{rel} exceeded 2,500 lines ({len(lines)})")

        wf_text = (LIB_DIR / "workflow_profiles.py").read_text(encoding="utf-8")
        imported: set[str] = set()
        for node in ast.walk(ast.parse(wf_text)):
            if isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module)
            elif isinstance(node, ast.Import):
                imported.update(a.name for a in node.names)
        self.assertFalse({m for m in imported if m.startswith("coord_lib.config")}, imported)

        wf_mod = _workflow_profiles_module()
        self.assertTrue(callable(getattr(wf_mod, "detect_semantic_graph", None)))
        self.assertTrue(callable(getattr(wf_mod, "resolve_capsule_test_command", None)))


if __name__ == "__main__":
    unittest.main()
