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

"""Structural, DAG, re-export, monkeypatch, tarball, docs, and line-cap tests for split (4/4)."""

from __future__ import annotations

import ast
import importlib.util
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import COORD_CLI_PATH, REPO_ROOT, commit_file, load_cli, make_repo, run_cli

sys.dont_write_bytecode = True

SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"
LIB_DIR = SCRIPTS_DIR / "coord_lib"
BOARD_DIR = REPO_ROOT / "sidecars" / "board"
BUILD_TARBALL_SCRIPT = REPO_ROOT / "scripts" / "build_tarball.py"
MAX_SOURCE_LINES = 2500

NEW_MODULES: dict[str, Path] = {
    "escapes": LIB_DIR / "escapes.py",
    "ci_failures": LIB_DIR / "ci_failures.py",
    "scorecard_ops": LIB_DIR / "scorecard_ops.py",
    "models": LIB_DIR / "models.py",
}

ALL_COORD_LIB_MODULES: dict[str, Path] = {
    "__init__": LIB_DIR / "__init__.py",
    "path_policy": LIB_DIR / "path_policy.py",
    "gate_settings": LIB_DIR / "gate_settings.py",
    "overlap_policy": LIB_DIR / "overlap_policy.py",
    "workflow_profiles": LIB_DIR / "workflow_profiles.py",
    "config": LIB_DIR / "config.py",
    "backlog": LIB_DIR / "backlog.py",
    "pr_queries": LIB_DIR / "pr_queries.py",
    "verdicts": LIB_DIR / "verdicts.py",
    "transitions": LIB_DIR / "transitions.py",
    "telemetry": LIB_DIR / "telemetry.py",
    "pr_enrichment": LIB_DIR / "pr_enrichment.py",
    "worktrees_gates": LIB_DIR / "worktrees_gates.py",
    "reviews": LIB_DIR / "reviews.py",
    "ready_watch": LIB_DIR / "ready_watch.py",
    "risk_band": LIB_DIR / "risk_band.py",
    "wave_gate": LIB_DIR / "wave_gate.py",
    "wave_review_ledger": LIB_DIR / "wave_review_ledger.py",
    "wave_review": LIB_DIR / "wave_review.py",
    **NEW_MODULES,
}

# Allowed coord_lib dependencies across all coord_lib modules (strictly acyclic DAG).
ALLOWED_COORD_LIB_DEPS: dict[str, set[str]] = {
    "__init__": set(),
    "path_policy": set(),
    "gate_settings": {"overlap_policy", "path_policy"},
    "overlap_policy": {"path_policy"},
    "workflow_profiles": {"gate_settings", "path_policy"},
    "config": {"__init__", "gate_settings", "path_policy", "workflow_profiles"},
    "backlog": {"__init__", "config", "overlap_policy", "path_policy", "verdicts"},
    "pr_queries": {"__init__", "config"},
    "verdicts": {"__init__", "config"},
    "transitions": {"__init__", "config"},
    "telemetry": {"__init__", "config", "transitions"},
    "pr_enrichment": {"__init__", "config", "backlog", "overlap_policy", "pr_queries", "verdicts"},
    "worktrees_gates": {
        "__init__",
        "config",
        "gate_settings",
        "overlap_policy",
        "path_policy",
        "pr_queries",
        "pr_enrichment",
        "telemetry",
        "transitions",
        "workflow_profiles",
    },
    "reviews": {
        "__init__",
        "config",
        "pr_queries",
        "verdicts",
        "pr_enrichment",
        "worktrees_gates",
        "transitions",
    },
    "ready_watch": {
        "__init__",
        "config",
        "pr_queries",
        "pr_enrichment",
        "telemetry",
        "transitions",
    },
    "ci_failures": {"__init__", "config", "pr_queries", "transitions"},
    "models": {"__init__", "config", "telemetry", "transitions"},
    "scorecard_ops": {"__init__", "config", "backlog"},
    "escapes": {"__init__", "config", "transitions", "verdicts", "scorecard_ops"},
    "wave_gate": {
        "__init__",
        "config",
        "gate_settings",
        "overlap_policy",
        "pr_enrichment",
        "transitions",
        "worktrees_gates",
    },
    "risk_band": {
        "__init__",
        "config",
        "escapes",
        "models",
        "scorecard_ops",
        "transitions",
        "verdicts",
        "worktrees_gates",
    },
    "wave_review_ledger": {"__init__", "config", "pr_enrichment", "transitions"},
    "wave_review": {
        "__init__",
        "config",
        "path_policy",
        "risk_band",
        "transitions",
        "wave_gate",
        "wave_review_ledger",
        "workflow_profiles",
        "worktrees_gates",
    },
}

ESCAPES_SYMBOLS: tuple[str, ...] = (
    "_escapes_file_path",
    "cmd_record_escape",
    "fetch_pr_escape_facts",
    "_says_pull_request_is_gone",
    "ESCAPE_FACTS_ATTEMPTS",
    "ESCAPE_GIVE_UP_AFTER",
    "_fetch_pr_escape_facts_once",
    "_escape_facts_from_response",
    "pr_commit_facts",
    "read_agent_approvals",
    "AGENT_APPROVAL_EVENT",
    "ESCAPE_RECORD_EXTRAS",
    "escape_record_extras",
    "classify_stored_escape",
    "_int_or_zero",
    "read_merged_prs",
    "read_merge_records",
    "reclassify_escapes",
    "write_escape_sweep_file",
    "project_has_no_merges_on_record",
    "ESCAPE_SWEEP_FILE",
    "cmd_escapes",
    "AGENT_COMMENT_MARKER_RE",
    "HUMAN_ACTION_PHRASE_RE",
    "ESCAPE_CLASSIFIER_VERSION",
    "_ESCAPE_RANK",
    "_NEGATION_BEFORE_RE",
    "_NEGATION_AFTER_RE",
    "_APPROVAL_OPENING_RE",
    "_APPROVAL_CONDITION_RE",
    "_asks_for_change",
    "_is_approval_text",
    "_READY_TO_MERGE_RE",
    "_READY_HELD_BACK_RE",
    "_NO_CHANGE_NOTE_RE",
    "_READY_QUALIFIER_RE",
    "_NOTHING_TO_DO_RE",
    "_READY_BODY_REQUEST_RE",
    "_INLINE_CODE_RE",
    "_PROSE_QUESTION_IN_CODE_RE",
    "_WEB_ADDRESS_RE",
    "_QUESTION_MARK_RE",
    "_without_code_and_addresses",
    "_asks_a_question",
    "_text_under_title_asks_for_work",
    "_title_says_ready_to_merge",
    "_is_worker_comment",
    "workers_share_owner_login_setting",
    "classify_escape_evidence",
    "detect_post_ready_human_feedback",
    "auto_record_human_escape",
)

CI_FAILURES_SYMBOLS: tuple[str, ...] = (
    "CI_FAILURE_CATEGORIES",
    "CI_RESOLUTION_KINDS",
    "_TRANSIENT_CI_LOG_RE",
    "_LOCAL_GAP_CI_RE",
    "_FAILED_TEST_ID_RE",
    "_ci_failures_file_path",
    "_read_existing_ci_failure_ids",
    "_is_failing_deduped_check_context",
    "_fetch_pr_ci_failure_details",
    "_normalize_ci_signature",
    "_classify_ci_failure",
    "_ingest_pr_ci_failures",
    "cmd_record_ci_failure",
    "cmd_ci_failures",
)

SCORECARD_OPS_SYMBOLS: tuple[str, ...] = (
    "AREA_TAG_RE",
    "GLOBAL_HEADING_HINTS",
    "_normalize_area_slug",
    "filter_pitfalls_markdown",
    "PITFALL_MAX_BULLETS",
    "PITFALL_MAX_BYTES",
    "PITFALL_TARGET_BYTES",
    "_AREA_DIR_HINTS",
    "_AREA_EXT_HINTS",
    "_AREA_TITLE_HINTS",
    "infer_area_slug",
    "file_matches_area_slug",
    "choose_area_label",
    "audit_pitfalls_markdown",
    "PITFALL_RAW_NOTE_PATTERNS",
    "PITFALL_CATCH_ALL_PATTERNS",
    "PITFALL_GENERIC_WORDS",
    "_iter_stored_review_notes",
    "_strip_pitfall_prefix",
    "validate_pitfall_addition",
    "_insert_pitfall_bullet_markdown",
    "_cmd_pitfalls_add",
    "OPERATOR_ACTION_REPORT_STATES",
    "_collect_merged_prs",
    "_board_action_measure",
    "cmd_operator_action",
    "_scoped_gate_prefixes",
    "_prefix_reference_regex",
    "find_scoped_gate_blind_spots",
    "cmd_label_areas",
    "data_warning_lines",
    "cmd_scorecard",
    "cmd_pitfalls",
    "_clean_audit_text",
    "cmd_audit_project_data",
)

MODELS_SYMBOLS: tuple[str, ...] = (
    "_ls_base_url",
    "_call_ls_rpc",
    "_classify_vendor_and_tier",
    "QUOTA_FIVE_HOUR_MAX_HOURS",
    "QUOTA_WEEKLY_MIN_HOURS",
    "_QUOTA_UNIT_HOURS",
    "_parse_quota_window_hours",
    "classify_quota_window_kind",
    "quota_window_label",
    "_normalize_quota_summary",
    "_quota_pool_for_model",
    "effective_quota",
    "_MODEL_QUOTA_KEYS",
    "_model_quota_fields",
    "compute_cross_family_status",
    "discover_available_models",
    "_members_file_path",
    "_read_runtime_members",
    "_upsert_runtime_member",
    "select_reviewer_model",
    "_resolve_dev_model_for_issue",
    "_resolve_agentapi_bin",
    "_exec_agentapi",
    "_extract_trailing_json",
    "cmd_models",
    "cmd_register_worker",
    "cmd_spawn_reviewer",
)

EXTRA_MOVED_SYMBOLS: dict[str, tuple[str, ...]] = {
    "transitions": ("GATE2_ORIGIN_BUCKETS", "_compact_expired_runtime_records"),
    "worktrees_gates": (
        "_gate_receipts_file_path",
        "_read_gate_receipt_map",
        "_read_verified_gate_shas",
        "_is_worktree_clean_for_receipt",
    ),
}

MODULE_SYMBOLS: dict[str, tuple[str, ...]] = {
    "escapes": ESCAPES_SYMBOLS,
    "ci_failures": CI_FAILURES_SYMBOLS,
    "scorecard_ops": SCORECARD_OPS_SYMBOLS,
    "models": MODELS_SYMBOLS,
    **EXTRA_MOVED_SYMBOLS,
}

EXPECTED_THIN_CLI_DEFS: frozenset[str] = frozenset(
    {
        "_SCRIPTS_DIR",
        "PLUGIN_ROOT",
        "PLUGIN_DISPLAY_NAME",
        "BUILD_STAMP_FILE",
        "_HOOK_GIT_ENV",
        "_plugin_git",
        "_no_json_constants",
        "_build_stamp",
        "plugin_version_info",
        "_VersionAction",
        "build_parser",
        "main",
    }
)


def _top_level_defined_names(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names: set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    names.add(target.id)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return names


def _imported_module_names(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    mods: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                mods.add(alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0:
                mods.add(f".{node.module or ''}")
            elif node.module:
                mods.add(node.module)
    return mods


def _coord_lib_deps_for(mod_name: str, path: Path) -> set[str]:
    deps: set[str] = set()
    for imp in _imported_module_names(path):
        if imp == "coord_lib":
            deps.add("__init__")
        elif imp.startswith("coord_lib."):
            deps.add(imp.split(".", 1)[1])
        elif imp.startswith("."):
            target = imp[1:] or "__init__"
            deps.add(target)
    deps.discard(mod_name)
    return deps


def _load_fresh_cli(module_name: str) -> Any:
    spec = importlib.util.spec_from_file_location(module_name, COORD_CLI_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def _no_byte_env() -> dict[str, str]:
    return {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}


class CoordCliSplitPart4Tests(unittest.TestCase):
    def test_ac2_modules_exist_with_apache_headers_and_line_cap(self) -> None:
        for name, mod_path in NEW_MODULES.items():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")
            lines = mod_path.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(
                len(lines),
                MAX_SOURCE_LINES,
                f"{mod_path.name} has {len(lines)} lines, exceeding the 2,500-line cap",
            )
            header = "\n".join(lines[:20])
            self.assertIn("Copyright 2026 Google LLC", header, name)
            self.assertIn("Licensed under the Apache License, Version 2.0", header, name)
            self.assertIn("http://www.apache.org/licenses/LICENSE-2.0", header, name)

    def test_ac7_ac10_all_scripts_and_board_source_files_within_2500_lines(self) -> None:
        py_files = sorted(
            p for p in SCRIPTS_DIR.rglob("*.py") if "__pycache__" not in p.parts and p.is_file()
        )
        self.assertGreaterEqual(len(py_files), 15, f"Too few Python files found: {py_files}")
        for py_path in py_files:
            line_count = len(py_path.read_text(encoding="utf-8").splitlines())
            self.assertLessEqual(
                line_count,
                MAX_SOURCE_LINES,
                f"{py_path.relative_to(REPO_ROOT)} has {line_count} lines (cap {MAX_SOURCE_LINES})",
            )

        board_files = sorted(
            p
            for ext in ("*.mjs", "*.js")
            for p in BOARD_DIR.rglob(ext)
            if "node_modules" not in p.parts and p.is_file()
        )
        self.assertGreaterEqual(
            len(board_files), 20, f"Too few board JS files found: {board_files}"
        )
        for js_path in board_files:
            line_count = len(js_path.read_text(encoding="utf-8").splitlines())
            self.assertLessEqual(
                line_count,
                MAX_SOURCE_LINES,
                f"{js_path.relative_to(REPO_ROOT)} has {line_count} lines (cap {MAX_SOURCE_LINES})",
            )

    def test_ac3_acyclic_import_dag_and_zero_added_dependencies(self) -> None:
        edges: dict[str, set[str]] = {}
        for mod_name, mod_path in ALL_COORD_LIB_MODULES.items():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")
            imports = _imported_module_names(mod_path)
            self.assertNotIn(
                "coord_cli",
                imports,
                f"coord_lib/{mod_path.name} must not import coord_cli",
            )
            deps = _coord_lib_deps_for(mod_name, mod_path)
            allowed = ALLOWED_COORD_LIB_DEPS[mod_name]
            extra = deps - allowed
            self.assertFalse(
                extra,
                f"coord_lib/{mod_path.name} has unexpected coord_lib deps: {sorted(extra)}",
            )
            edges[mod_name] = deps

        # Kahn topological sort over all 14 coord_lib modules proves strictly acyclic DAG.
        indeg = {m: len(deps) for m, deps in edges.items()}
        queue = [m for m, d in indeg.items() if d == 0]
        visited = 0
        while queue:
            cur = queue.pop()
            visited += 1
            for mod_name, deps in edges.items():
                if cur in deps:
                    indeg[mod_name] -= 1
                    if indeg[mod_name] == 0:
                        queue.append(mod_name)
        self.assertEqual(
            visited,
            len(ALL_COORD_LIB_MODULES),
            f"Import cycle detected in coord_lib: {edges}",
        )

        cli_imports = _imported_module_names(COORD_CLI_PATH)
        for mod_name in NEW_MODULES:
            self.assertIn(f"coord_lib.{mod_name}", cli_imports)

        pyproject_text = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertRegex(pyproject_text, r"(?m)^dependencies\s*=\s*\[\s*\]\s*$")

    def test_ac4_moved_symbols_defined_in_coord_lib_and_thin_cli_reexports(self) -> None:
        for mod_path in NEW_MODULES.values():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")

        cli_a = load_cli()
        cli_b = _load_fresh_cli("coord_cli")
        cli_local_defs = _top_level_defined_names(COORD_CLI_PATH)

        if str(SCRIPTS_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPTS_DIR))

        for mod_name, symbols in MODULE_SYMBOLS.items():
            mod_path = ALL_COORD_LIB_MODULES[mod_name]
            mod_defs = _top_level_defined_names(mod_path)
            mod_obj = __import__(f"coord_lib.{mod_name}", fromlist=["*"])
            for sym in symbols:
                self.assertIn(
                    sym,
                    mod_defs,
                    f"{sym} must be defined in coord_lib/{mod_path.name}",
                )
                self.assertNotIn(
                    sym,
                    cli_local_defs,
                    f"{sym} must be moved out of coord_cli.py, not left local",
                )
                self.assertIs(getattr(cli_a, sym), getattr(mod_obj, sym))
                self.assertIs(getattr(cli_b, sym), getattr(mod_obj, sym))

        extra_defs = cli_local_defs - EXPECTED_THIN_CLI_DEFS
        self.assertEqual(
            extra_defs,
            set(),
            f"coord_cli.py must stay a thin front without local defs: {sorted(extra_defs)}",
        )

    def test_ac3_importlib_without_scripts_on_sys_path_and_external_cwd_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            outside = Path(tmp).resolve()
            repo = make_repo(outside / "widget-repo")
            commit_file(repo, ".agents/coordinator/coordinator.json", "{}\n", "add config")

            import_script = (
                "import importlib.util, sys\n"
                f"sys.path = [p for p in sys.path if {str(SCRIPTS_DIR)!r} not in p]\n"
                "spec = importlib.util.spec_from_file_location(\n"
                f"    'isolated_cli', {str(COORD_CLI_PATH)!r}\n"
                ")\n"
                "mod = importlib.util.module_from_spec(spec)\n"
                "sys.modules['isolated_cli'] = mod\n"
                "spec.loader.exec_module(mod)\n"
                "for sym in (\n"
                "    'cmd_escapes',\n"
                "    'cmd_ci_failures',\n"
                "    'cmd_scorecard',\n"
                "    'cmd_models',\n"
                "):\n"
                "    print(getattr(mod, sym).__module__)\n"
            )
            env = _no_byte_env()
            imp_res = subprocess.run(
                [sys.executable, "-c", import_script],
                cwd=outside,
                env=env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(imp_res.returncode, 0, imp_res.stderr)
            self.assertEqual(
                imp_res.stdout.strip().splitlines(),
                [
                    "coord_lib.escapes",
                    "coord_lib.ci_failures",
                    "coord_lib.scorecard_ops",
                    "coord_lib.models",
                ],
            )

            for sub_args, check_fn in (
                (["--version"], lambda out: "Swarm Coordinator" in out),
                (
                    ["--repo-dir", str(repo), "escapes", "--json"],
                    lambda out: json.loads(out) == [],
                ),
                (
                    ["--repo-dir", str(repo), "ci-failures", "--json"],
                    lambda out: json.loads(out) == [],
                ),
                (
                    ["--repo-dir", str(repo), "pitfalls", "--json"],
                    lambda out: json.loads(out)["exists"] is False,
                ),
                (
                    ["--repo-dir", str(repo), "operator-action", "--list", "--json"],
                    lambda out: json.loads(out)["actions"] == [],
                ),
                (
                    ["--repo-dir", str(repo), "models", "--json"],
                    lambda out: "recommended" in json.loads(out),
                ),
            ):
                res = subprocess.run(
                    [sys.executable, str(COORD_CLI_PATH), *sub_args],
                    cwd=outside,
                    env=env,
                    timeout=60,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, f"{sub_args}: {res.stderr}")
                self.assertTrue(check_fn(res.stdout), f"{sub_args}: {res.stdout}")

    def test_ac4_two_copy_mock_patch_isolation_for_part4_modules(self) -> None:
        cli_a = load_cli()
        cli_b = _load_fresh_cli("coord_cli")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo_a = make_repo(root / "repo_a")
            repo_b = make_repo(root / "repo_b")
            commit_file(repo_a, ".agents/coordinator/coordinator.json", "{}\n", "add config")
            commit_file(repo_b, ".agents/coordinator/coordinator.json", "{}\n", "add config")

            # 1. escapes: fetch_pr_escape_facts + ESCAPE_GIVE_UP_AFTER isolated across copies.
            for repo, pr_num in ((repo_a, 101), (repo_b, 202)):
                rt = repo / ".agents" / "coordinator" / "runtime"
                rt.mkdir(parents=True, exist_ok=True)
                (rt / "transitions.jsonl").write_text(
                    json.dumps(
                        {
                            "seq": 1,
                            "ts": "2026-10-01T00:00:00Z",
                            "issue": pr_num,
                            "pr": pr_num,
                            "event": "MERGED",
                            "agent": "pr-mgr",
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )

            def fake_facts_a(remote: Any, gh_cli: str, pr_num: int) -> dict[str, Any]:
                return {
                    "pr": {
                        "reviews": {
                            "nodes": [
                                {
                                    "authorAssociation": "COLLABORATOR",
                                    "author": {"login": "alice"},
                                    "state": "CHANGES_REQUESTED",
                                    "submittedAt": "2026-10-01T02:00:00Z",
                                    "body": "Fix bug A",
                                }
                            ]
                        },
                        "comments": {"nodes": []},
                        "reviewThreads": {"nodes": []},
                    },
                    "author_login": "dev-worker",
                    "ready_at": cli_a.parse_iso_timestamp("2026-10-01T01:00:00Z"),
                    "merged_at": cli_a.parse_iso_timestamp("2026-10-01T03:00:00Z"),
                    "commits": [],
                    "title": f"PR {pr_num}",
                    "head_oid": "a" * 40,
                }

            with (
                mock.patch.object(cli_a, "fetch_pr_escape_facts", side_effect=fake_facts_a),
                mock.patch.object(cli_b, "fetch_pr_escape_facts", return_value=None),
                mock.patch.object(cli_b, "ESCAPE_GIVE_UP_AFTER", 1),
            ):
                code_ea, out_ea, err_ea = run_cli(
                    cli_a,
                    [
                        "--repo-dir",
                        str(repo_a),
                        "escapes",
                        "--reclassify",
                        "--all-merged",
                        "--dry-run",
                        "--json",
                    ],
                )
                code_eb, out_eb, err_eb = run_cli(
                    cli_b,
                    [
                        "--repo-dir",
                        str(repo_b),
                        "escapes",
                        "--reclassify",
                        "--all-merged",
                        "--dry-run",
                        "--json",
                    ],
                )
            self.assertEqual(code_ea, 0, err_ea)
            self.assertEqual(code_eb, 0, err_eb)
            rep_ea = json.loads(out_ea)
            rep_eb = json.loads(out_eb)
            self.assertEqual([r["pr"] for r in rep_ea["added"]], [101])
            self.assertEqual(rep_ea["gave_up"], False)
            self.assertEqual(rep_eb["added"], [])
            self.assertEqual(rep_eb["gave_up"], True)

            # Single-copy non-leakage: patching cli_b does not affect unpatched cli_a.
            with mock.patch.object(cli_b, "fetch_pr_escape_facts", side_effect=fake_facts_a):
                code_ea2, out_ea2, err_ea2 = run_cli(
                    cli_a,
                    [
                        "--repo-dir",
                        str(repo_a),
                        "escapes",
                        "--reclassify",
                        "--all-merged",
                        "--dry-run",
                        "--json",
                    ],
                )
            self.assertEqual(code_ea2, 0, err_ea2)
            self.assertEqual(json.loads(out_ea2)["unreadable_prs"], [101])

            # 2. models: _call_ls_rpc, _resolve_agentapi_bin, _exec_agentapi isolated across copies.
            def fake_rpc_a(method: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
                if method == "GetAvailableModels":
                    return {
                        "response": {
                            "models": {
                                "claude-sonnet-high": {"model": "MODEL_CLAUDE_A"},
                                "gemini-pro-high": {"model": "MODEL_GEMINI_A"},
                            }
                        }
                    }
                if method == "GetCascadeModelConfigData":
                    return {
                        "clientModelConfigs": [
                            {
                                "label": "Claude A",
                                "modelOrAlias": {"model": "MODEL_CLAUDE_A"},
                                "quotaInfo": {"remainingFraction": 0.9},
                            },
                            {
                                "label": "Gemini A",
                                "modelOrAlias": {"model": "MODEL_GEMINI_A"},
                                "quotaInfo": {"remainingFraction": 0.9},
                            },
                        ]
                    }
                return {}

            spawned_prompts: list[list[str]] = []

            def fake_agentapi_a(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
                spawned_prompts.append(cmd_args)
                return subprocess.CompletedProcess(
                    cmd_args,
                    0,
                    stdout=json.dumps(
                        {"response": {"newConversation": {"conversationId": "conv-a-123"}}}
                    ),
                    stderr="",
                )

            with (
                mock.patch.object(cli_a, "_call_ls_rpc", side_effect=fake_rpc_a),
                mock.patch.object(cli_a, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"),
                mock.patch.object(cli_a, "_exec_agentapi", side_effect=fake_agentapi_a),
                mock.patch.object(cli_b, "_call_ls_rpc", return_value=None),
                mock.patch.object(cli_b, "_resolve_agentapi_bin", return_value=None),
            ):
                code_ma, out_ma, err_ma = run_cli(
                    cli_a,
                    [
                        "--repo-dir",
                        str(repo_a),
                        "spawn-reviewer",
                        "--issue",
                        "58",
                        "--role",
                        "adv-rev",
                        "--dev-model",
                        "gemini-pro-high",
                        "--prompt",
                        "Review #58",
                        "--json",
                    ],
                )
                code_mb, out_mb, err_mb = run_cli(
                    cli_b,
                    [
                        "--repo-dir",
                        str(repo_b),
                        "models",
                        "--dev-model",
                        "claude-sonnet-high",
                        "--json",
                    ],
                )
            self.assertEqual(code_ma, 0, err_ma)
            self.assertEqual(code_mb, 0, err_mb)
            pay_ma = json.loads(out_ma)
            pay_mb = json.loads(out_mb)
            self.assertTrue(pay_ma["dispatched"])
            self.assertEqual(pay_ma["selected_model"], "claude-sonnet-high")
            self.assertEqual(pay_mb["recommended"]["catalog_id"], "pro")
            self.assertEqual(len(spawned_prompts), 1)
            self.assertIn(str(COORD_CLI_PATH.resolve()), spawned_prompts[0][-1])
            self.assertNotIn("coord_lib/models.py", spawned_prompts[0][-1])

            # 3. ci_failures: _ingest_pr_ci_failures isolated across copies.
            with (
                mock.patch.object(
                    cli_a,
                    "_ingest_pr_ci_failures",
                    return_value={
                        "pr": 11,
                        "issue": 1,
                        "head_oid": "aaaaaaa",
                        "newly_added": 1,
                        "recorded": [],
                    },
                ),
                mock.patch.object(
                    cli_b,
                    "_ingest_pr_ci_failures",
                    return_value={
                        "pr": 22,
                        "issue": 2,
                        "head_oid": "bbbbbbb",
                        "newly_added": 0,
                        "recorded": [],
                    },
                ),
            ):
                code_ca, out_ca, err_ca = run_cli(
                    cli_a, ["--repo-dir", str(repo_a), "record-ci-failure", "--pr", "11", "--json"]
                )
                code_cb, out_cb, err_cb = run_cli(
                    cli_b, ["--repo-dir", str(repo_b), "record-ci-failure", "--pr", "22", "--json"]
                )
            self.assertEqual(code_ca, 0, err_ca)
            self.assertEqual(code_cb, 0, err_cb)
            self.assertEqual(json.loads(out_ca)["newly_added"], 1)
            self.assertEqual(json.loads(out_cb)["newly_added"], 0)

            # 4. scorecard_ops: find_scoped_gate_blind_spots isolated across copies.
            card_json = json.dumps(
                {
                    "ok": True,
                    "window": "all",
                    "kpis": {
                        "trackedTickets": 0,
                        "cleanPassRatePct": None,
                        "bounceRatePct": None,
                        "humanEscapes": {"ratePct": 0, "escapes": 0, "mergedPrs": 0},
                    },
                }
            )
            fake_node = mock.Mock(returncode=0, stdout=card_json, stderr="")
            with (
                mock.patch.object(
                    cli_a, "find_scoped_gate_blind_spots", return_value=[]
                ) as spots_a,
                mock.patch.object(
                    cli_b, "find_scoped_gate_blind_spots", return_value=[]
                ) as spots_b,
                mock.patch.object(cli_a.shutil, "which", return_value="/usr/bin/node"),
                mock.patch.object(cli_a.subprocess, "run", return_value=fake_node),
            ):
                code_sa, _, err_sa = run_cli(
                    cli_a, ["--repo-dir", str(repo_a), "scorecard", "--json"]
                )
                self.assertEqual(spots_a.call_count, 1)
                self.assertEqual(spots_b.call_count, 0)
                code_sb, _, err_sb = run_cli(
                    cli_b, ["--repo-dir", str(repo_b), "scorecard", "--json"]
                )
            self.assertEqual(code_sa, 0, err_sa)
            self.assertEqual(code_sb, 0, err_sb)
            self.assertEqual(spots_a.call_count, 1)
            self.assertEqual(spots_b.call_count, 1)

    def test_ac1_standalone_coord_lib_runtime_and_relative_paths(self) -> None:
        for mod_path in NEW_MODULES.values():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo = make_repo(root / "repo")
            commit_file(repo, ".agents/coordinator/coordinator.json", "{}\n", "add config")
            commit_file(
                repo,
                ".agents/coordinator/review-pitfalls.md",
                (
                    "# Review Pitfalls\n\n## [area:cli]\n\n"
                    "- Keep path resolution relative to SCRIPT_DIR.\n"
                ),
                "add pitfalls",
            )

            script = (
                "import argparse, json\n"
                "from pathlib import Path\n"
                "import coord_lib.escapes as es\n"
                "import coord_lib.ci_failures as cf\n"
                "import coord_lib.scorecard_ops as sc\n"
                "import coord_lib.models as md\n"
                f"repo = Path({str(repo)!r})\n"
                "stored = es.classify_stored_escape({\n"
                "    'reviewer_comments': [{'body': 'Please fix null check'}],\n"
                "    'detection': 'comment_then_commit',\n"
                "})\n"
                "sig = cf._normalize_ci_signature('test', 'CI', 'FAILED tests/test_a.py::test_x')\n"
                "area = sc.infer_area_slug(['sidecars/board/ui/helpers.js'], 'Update UI')\n"
                "qkind = md.classify_quota_window_kind('5h')\n"
                "rc_pf = sc.cmd_pitfalls(argparse.Namespace(\n"
                "    repo_dir=str(repo), sub_repo_dir=None, repo=None, config_file=None,\n"
                "    sub_config_file=None, project_id=None, gh_cli=None, pitfalls_file=None,\n"
                "    issue=None, area=['cli'], all=False, audit=True, add=None,\n"
                "    origin='', json=True,\n"
                "))\n"
                "rc_au = sc.cmd_audit_project_data(argparse.Namespace(\n"
                "    repo_dir=str(repo), sub_repo_dir=None, repo=None, config_file=None,\n"
                "    sub_config_file=None, remove=False, report_fingerprint=None,\n"
                "    remove_mark=[], remove_lane=[], json=True,\n"
                "))\n"
                "print(json.dumps({\n"
                "    'stored': list(stored),\n"
                "    'sig': sig,\n"
                "    'area': area,\n"
                "    'qkind': qkind,\n"
                "    'rc_pf': rc_pf,\n"
                "    'rc_au': rc_au,\n"
                "}))\n"
            )
            env = {**_no_byte_env(), "PYTHONPATH": str(SCRIPTS_DIR)}
            res = subprocess.run(
                [sys.executable, "-c", script],
                cwd=root,
                env=env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            payload = json.loads(res.stdout.strip().splitlines()[-1])
            self.assertEqual(payload["stored"], ["escape", "comment_then_commit"])
            self.assertEqual(payload["sig"], "test:tests/test_a.py::test_x")
            self.assertEqual(payload["area"], "frontend")
            self.assertEqual(payload["qkind"], "5h")
            self.assertEqual(payload["rc_pf"], 0)
            self.assertEqual(payload["rc_au"], 0)

    def test_ac8_tarball_packages_coord_lib_and_runs_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            dist_dir = tmp_path / "dist"
            unpack_dir = tmp_path / "unpacked"
            unpack_dir.mkdir(parents=True, exist_ok=True)
            env = _no_byte_env()

            build_res = subprocess.run(
                [
                    sys.executable,
                    str(BUILD_TARBALL_SCRIPT),
                    "--repo",
                    str(REPO_ROOT),
                    "--ref",
                    "HEAD",
                    "--out",
                    str(dist_dir),
                ],
                cwd=tmp_path,
                env=env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(build_res.returncode, 0, build_res.stderr or build_res.stdout)
            tarballs = list(dist_dir.glob("*.tar.gz"))
            self.assertEqual(len(tarballs), 1, f"Expected 1 tarball in {dist_dir}: {tarballs}")

            with tarfile.open(tarballs[0]) as tar:
                safe = {"filter": "data"} if hasattr(tarfile, "data_filter") else {}
                tar.extractall(unpack_dir, **safe)

            unpacked_root = unpack_dir / "swarm-coordinator"
            for mod_name in ALL_COORD_LIB_MODULES:
                rel_mod = (
                    Path("skills") / "coordinator" / "scripts" / "coord_lib" / f"{mod_name}.py"
                )
                self.assertTrue(
                    (unpacked_root / rel_mod).is_file(),
                    f"Tarball missing {rel_mod.as_posix()}",
                )

            ver_res = subprocess.run(
                [sys.executable, "skills/coordinator/scripts/coord_cli.py", "--version"],
                cwd=unpacked_root,
                env=env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ver_res.returncode, 0, ver_res.stderr)
            self.assertIn("Swarm Coordinator ", ver_res.stdout)

    def test_ac5_ac9_docs_code_map_and_tdd_updated(self) -> None:
        code_map = (REPO_ROOT / "docs" / "code-map.md").read_text(encoding="utf-8")
        for mod_path in NEW_MODULES.values():
            rel = mod_path.relative_to(REPO_ROOT).as_posix()
            self.assertIn(f"## `{rel}`", code_map, f"Missing ## `{rel}` in docs/code-map.md")

        cli_heading = "## `skills/coordinator/scripts/coord_cli.py`"
        cli_idx = code_map.find(cli_heading)
        self.assertGreaterEqual(cli_idx, 0, f"Missing {cli_heading} in docs/code-map.md")
        next_idx = code_map.find("\n## ", cli_idx + len(cli_heading))
        cli_section = code_map[cli_idx : next_idx if next_idx >= 0 else None]
        for moved_heading in (
            "### Human Escapes and CI Failure Tracking",
            "### Scorecard, Area Labels, and Lessons File",
            "### Model Quota Routing and Reviewer Spawning",
        ):
            self.assertNotIn(moved_heading, cli_section)

        tdd = (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8")
        for mod_path in ALL_COORD_LIB_MODULES.values():
            rel = mod_path.relative_to(REPO_ROOT).as_posix()
            self.assertIn(rel, tdd, f"docs/TDD.md must list {rel}")

        build_html_lines = [ln for ln in tdd.splitlines() if "buildBoardHtml()" in ln]
        self.assertTrue(build_html_lines, "docs/TDD.md must mention buildBoardHtml()")
        self.assertTrue(
            any(
                "styles.css" in ln and "ui/*.js" in ln and "app.js" in ln for ln in build_html_lines
            ),
            f"docs/TDD.md buildBoardHtml() must list styles.css, ui/*.js, app.js: "
            f"{build_html_lines}",
        )
        for slang in ("seam", "load-bearing", "footgun"):
            self.assertIsNone(
                re.search(rf"\b{re.escape(slang)}\b", tdd, re.IGNORECASE),
                f"docs/TDD.md must avoid engineering slang {slang!r}",
            )


if __name__ == "__main__":
    unittest.main()
