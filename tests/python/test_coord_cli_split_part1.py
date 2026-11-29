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

"""Structural, DAG, re-export, monkeypatch, and runtime tests for coord_cli split (1/4)."""

from __future__ import annotations

import ast
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import COORD_CLI_PATH, REPO_ROOT, commit_file, load_cli, make_repo, run_cli

sys.dont_write_bytecode = True

SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"
LIB_DIR = SCRIPTS_DIR / "coord_lib"

MODULES: dict[str, Path] = {
    "__init__": LIB_DIR / "__init__.py",
    "config": LIB_DIR / "config.py",
    "backlog": LIB_DIR / "backlog.py",
}

CONFIG_SYMBOLS: tuple[str, ...] = (
    "UTC",
    "SCRIPT_DIR",
    "TEMPLATES_DIR",
    "DEFAULT_CONFIG_REL",
    "DEFAULT_LOCAL_CONFIG_REL",
    "DEFAULT_PITFALLS_REL",
    "DEFAULT_RUNTIME_REL",
    "DEFAULT_TICKETS_REL",
    "BOUNCE_ORIGIN_BUCKETS",
    "ORIGIN_TAG_RE",
    "DEFAULT_CONFIG",
    "RemoteRepoInfo",
    "_utc_now",
    "parse_iso_timestamp",
    "matches_path_pattern",
    "matches_any_pattern",
    "_URL_CREDENTIALS_RE",
    "_WWW_PREFIX_RE",
    "redact_remote_url",
    "_split_git_remote_url",
    "parse_git_remote_url",
    "remote_host_notice",
    "_REMOTE_NOTICES_SHOWN",
    "_show_remote_host_notice",
    "discover_worktree_root",
    "discover_repo_root",
    "_try_git_origin",
    "discover_remote_repo",
    "detect_default_gate_command",
    "resolve_config_path",
    "resolve_pitfalls_path",
    "config_files_in_use",
    "resolve_local_config_path",
    "resolve_tickets_dir",
    "resolve_backlog_source",
    "_CI_OFF_VALUES",
    "_ci_required",
    "_resolve_settle_seconds",
    "_parse_linux_meminfo_gb",
    "_parse_macos_vm_stat_avail_gb",
    "detect_host_capacity",
    "_parse_max_parallel_gates_arg",
    "GATE_SLOT_CPUS",
    "GATE_SLOT_RAM_GB",
    "GATE_RAM_RESERVE_GB",
    "MAX_AUTO_PARALLEL_GATES",
    "MAX_AUTO_WAVE_LANES",
    "LOW_AVAILABLE_RAM_GB",
    "_compute_auto_max_parallel_gates",
    "_compute_auto_wave_lanes",
    "_resolve_recommended_wave_lanes_with_source",
    "_resolve_max_parallel_gates_with_source",
    "_resolve_max_parallel_gates",
    "_configured_base_branch",
    "_merge_config_layer",
    "load_coordinator_config",
    "_load_config",
    "_read_config_layer",
    "load_config_layers_leniently",
    "resolve_gh_cli",
    "_gh_env",
    "GraphQLRateLimitError",
    "_is_graphql_rate_limit_error",
    "run_gh_cli",
    "gh_rest_json",
    "DEFAULT_READY_LABEL",
    "READY_LABELS_LINE",
    "REPO_VISIBILITY_TIMEOUT_SECONDS",
    "normalized_label_names",
    "normalized_ready_labels",
    "repo_visibility",
    "ready_labels_warning",
    "not_ready_note",
    "gql",
    "_GENERIC_TITLE_RE",
    "_TIMESTAMP_TITLE_RE",
    "_is_real_title",
    "_view_only",
    "_gh_meta_cache_paths",
    "DEFAULT_PRS_SNAPSHOT_TTL_SECONDS",
    "DEFAULT_PR_COMMIT_SETS_TTL_SECONDS",
    "DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS",
    "DEFAULT_GRAPHQL_MIN_REMAINING",
    "DEFAULT_RATE_LIMIT_PROBE_TTL_SECONDS",
    "_remote_cache_key",
    "_host_cache_slug",
    "_is_inside_temp_dir",
    "_shared_quota_cache_paths",
    "read_shared_quota_cache",
    "update_shared_quota_cache",
    "_resolve_graphql_min_remaining",
    "read_gh_meta_cache",
    "update_gh_meta_cache",
    "_coerce_epoch_float",
    "_get_graphql_cooldown_state",
    "_get_graphql_cooldown_until",
    "_is_graphql_cooldown_active",
    "_format_graphql_fallback_warning",
    "_merge_board_warnings",
    "_persist_graphql_quota_state",
    "_record_graphql_cooldown",
    "_observe_graphql_rate_limit",
    "_probe_graphql_budget_if_needed",
    "estimate_graphql_query_cost",
    "_nit_tracker_numbers",
    "_is_bot_login",
    "extract_pr_issue_refs",
    "extract_text_blockers",
    "_BOARD_MAP_FIELD_QUERY",
    "_SYNC_BOARD_OPEN_PRS_QUERY",
    "_BOARD_MAP_ITEMS_QUERY_LITE",
    "_BOARD_MAP_ITEMS_QUERY_FULL",
    "fetch_board_map",
    "detect_default_branch",
    "_runtime_context",
    "cmd_init",
    "cmd_info",
)

BACKLOG_SYMBOLS: tuple[str, ...] = (
    "_coerce_ticket_int",
    "_parse_int_refs_from_text",
    "parse_markdown_ticket_file",
    "load_local_markdown_tickets",
    "set_local_ticket_state",
    "load_command_tickets",
    "collect_local_worktree_locks",
    "cmd_backlog",
    "cmd_ticket",
    "_TOP_LEVEL_FILE_EXTS",
    "_TRACKED_FILES_CACHE",
    "_TRACKED_FILES_LIMIT",
    "_list_tracked_repo_files",
    "_extract_mentioned_files",
    "_LEAF_INDEX_CACHE",
    "_canonicalize_mentioned_files",
    "_find_mentioned_locked_files",
    "_find_mentioned_settled_files",
    "_REFERENCE_DOC_BASENAMES",
    "_MANIFEST_BASENAMES",
    "_SOURCE_FILE_EXTS",
    "_NON_CODE_TICKET_LABEL_RE",
    "_INVOKED_SCRIPT_RE",
    "_DEPENDS_ON_REF_RE",
    "MAX_INFERRED_SHARED_FILES",
    "_extract_invoked_script_files",
    "_extract_dependency_refs",
    "_classify_overlap_file",
    "_config_str_list",
    "_READ_ONLY_VERB_RE",
    "_READ_ONLY_LABEL_RE",
    "_READ_FIRST_RE",
    "_PATH_LIKE_RE",
    "_is_read_only_sentence",
    "_READ_ONLY_HEADING_RE",
    "_READ_ONLY_PAREN_RE",
    "_SENTENCE_SPLIT_RE",
    "_LINE_LEAD_RE",
    "_DOC_EDIT_VERB_RE",
    "_strip_invocations",
    "edit_intent_text",
    "_path_tokens",
    "_path_named_in",
    "_reference_docs_with_edit_intent",
    "find_edit_target_locked_files",
    "find_edit_target_settled_files",
    "split_code_and_reference_files",
    "_NON_CODE_TITLE_RE",
    "_NON_CODE_PROSE_RE",
    "_CODE_VERIFICATION_RE",
    "_DOC_DELIVERABLE_RE",
    "_DOC_CREATE_VERB_RE",
    "_is_non_code_ticket",
    "_infer_shared_code_surface",
    "_bundle_group_keys",
    "_compute_bundle_candidates",
    "inspect_main_relation",
    "_MERGE_CHECK_MIN_GIT",
    "_GIT_VERSION_CACHE",
    "_OLD_GIT_NOTICE_SHOWN",
    "_git_version",
    "_git_too_old_for_merge_check",
    "is_pure_main_merge_since_adv_lgtm",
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


def _load_fresh_cli(module_name: str) -> Any:
    spec = importlib.util.spec_from_file_location(module_name, COORD_CLI_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


class CoordCliSplitPart1Tests(unittest.TestCase):
    def test_ac2_modules_exist_with_apache_headers_and_line_cap(self) -> None:
        for name, mod_path in MODULES.items():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")
            lines = mod_path.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(
                len(lines),
                2500,
                f"{mod_path.name} has {len(lines)} lines, exceeding the 2,500-line cap",
            )
            header = "\n".join(lines[:20])
            self.assertIn("Copyright 2026 Google LLC", header, name)
            self.assertIn("Licensed under the Apache License, Version 2.0", header, name)
            self.assertIn("http://www.apache.org/licenses/LICENSE-2.0", header, name)

    def test_ac3_acyclic_import_dag_and_zero_added_dependencies(self) -> None:
        for mod_path in MODULES.values():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")

        init_imports = _imported_module_names(MODULES["__init__"])
        for bad in ("coord_lib.config", "coord_lib.backlog", ".config", ".backlog", "coord_cli"):
            self.assertNotIn(bad, init_imports)

        config_imports = _imported_module_names(MODULES["config"])
        for bad in ("coord_lib.backlog", ".backlog", "coord_cli"):
            self.assertNotIn(bad, config_imports)

        backlog_imports = _imported_module_names(MODULES["backlog"])
        self.assertTrue(
            "coord_lib.config" in backlog_imports or ".config" in backlog_imports,
            f"backlog.py should depend on config.py, saw: {sorted(backlog_imports)}",
        )
        self.assertNotIn("coord_cli", backlog_imports)

        cli_imports = _imported_module_names(COORD_CLI_PATH)
        self.assertIn("coord_lib", cli_imports)
        self.assertIn("coord_lib.config", cli_imports)
        self.assertIn("coord_lib.backlog", cli_imports)

        pyproject_text = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertRegex(pyproject_text, r"(?m)^dependencies\s*=\s*\[\s*\]\s*$")

    def test_ac4_moved_symbols_defined_in_coord_lib_and_reexported_identically(self) -> None:
        for mod_path in MODULES.values():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")

        cli_a = load_cli()
        cli_b = _load_fresh_cli("coord_cli")
        import coord_lib.backlog as backlog_mod
        import coord_lib.config as config_mod

        cli_local_defs = _top_level_defined_names(COORD_CLI_PATH)
        config_defs = _top_level_defined_names(MODULES["config"])
        backlog_defs = _top_level_defined_names(MODULES["backlog"])

        for sym in CONFIG_SYMBOLS:
            self.assertIn(sym, config_defs, f"{sym} must be defined in coord_lib/config.py")
            self.assertNotIn(
                sym, cli_local_defs, f"{sym} must be moved out of coord_cli.py, not left local"
            )
            self.assertIs(getattr(cli_a, sym), getattr(config_mod, sym))
            self.assertIs(getattr(cli_b, sym), getattr(config_mod, sym))

        for sym in BACKLOG_SYMBOLS:
            self.assertIn(sym, backlog_defs, f"{sym} must be defined in coord_lib/backlog.py")
            self.assertNotIn(
                sym, cli_local_defs, f"{sym} must be moved out of coord_cli.py, not left local"
            )
            self.assertIs(getattr(cli_a, sym), getattr(backlog_mod, sym))
            self.assertIs(getattr(cli_b, sym), getattr(backlog_mod, sym))

    def test_ac3_importlib_without_scripts_on_sys_path_and_external_cwd_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            outside = Path(tmp).resolve()
            repo = make_repo(outside / "widget-repo")

            import_script = (
                "import importlib.util, sys\n"
                f"sys.path = [p for p in sys.path if {str(SCRIPTS_DIR)!r} not in p]\n"
                "spec = importlib.util.spec_from_file_location(\n"
                f"    'isolated_cli', {str(COORD_CLI_PATH)!r}\n"
                ")\n"
                "mod = importlib.util.module_from_spec(spec)\n"
                "sys.modules['isolated_cli'] = mod\n"
                "spec.loader.exec_module(mod)\n"
                "print(mod.discover_repo_root.__module__)\n"
                "print(mod.parse_markdown_ticket_file.__module__)\n"
            )
            no_byte_env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            imp_res = subprocess.run(
                [sys.executable, "-c", import_script],
                cwd=outside,
                env=no_byte_env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(imp_res.returncode, 0, imp_res.stderr)
            self.assertEqual(
                imp_res.stdout.strip().splitlines(),
                ["coord_lib.config", "coord_lib.backlog"],
            )

            ver_res = subprocess.run(
                [sys.executable, str(COORD_CLI_PATH), "--version"],
                cwd=outside,
                env=no_byte_env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ver_res.returncode, 0, ver_res.stderr)
            self.assertIn("Swarm Coordinator", ver_res.stdout)

            info_res = subprocess.run(
                [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "info", "--json"],
                cwd=outside,
                env=no_byte_env,
                timeout=60,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(info_res.returncode, 0, info_res.stderr)
            info_payload = json.loads(info_res.stdout)
            self.assertEqual(info_payload["repo_slug"], "acme-org/widget-api")

    def test_ac4_mock_patch_on_earlier_cli_instance_observed_by_coord_lib(self) -> None:
        cli_a = load_cli()
        cli_b = _load_fresh_cli("coord_cli")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo = make_repo(root / "repo")
            repo_b = make_repo(root / "repo_b")
            repo_unpatched = make_repo(root / "repo_unpatched")

            with mock.patch.object(cli_a, "repo_visibility", return_value="private"):
                code, out, err = run_cli(cli_a, ["--repo-dir", str(repo), "init", "--json"])
            self.assertEqual(code, 0, err)
            init_payload = json.loads(out)
            self.assertEqual(init_payload["repo_visibility"], "private")
            self.assertEqual(init_payload["ready_labels"], [])

            with mock.patch.object(cli_b, "repo_visibility", return_value="private"):
                code_b, out_b, err_b = run_cli(cli_b, ["--repo-dir", str(repo_b), "init", "--json"])
            self.assertEqual(code_b, 0, err_b)
            init_payload_b = json.loads(out_b)
            self.assertEqual(init_payload_b["repo_visibility"], "private")
            self.assertEqual(init_payload_b["ready_labels"], [])

            # Simultaneous distinct patches on two copies: each main() sees only its own patch.
            repo_sim_a = make_repo(root / "repo_sim_a")
            repo_sim_b = make_repo(root / "repo_sim_b")
            with (
                mock.patch.object(cli_a, "repo_visibility", return_value="private"),
                mock.patch.object(cli_b, "repo_visibility", return_value="public"),
            ):
                code_sa, out_sa, err_sa = run_cli(
                    cli_a, ["--repo-dir", str(repo_sim_a), "init", "--json"]
                )
                code_sb, out_sb, err_sb = run_cli(
                    cli_b, ["--repo-dir", str(repo_sim_b), "init", "--json"]
                )
            self.assertEqual(code_sa, 0, err_sa)
            self.assertEqual(code_sb, 0, err_sb)
            self.assertEqual(json.loads(out_sa)["repo_visibility"], "private")
            self.assertEqual(json.loads(out_sa)["ready_labels"], [])
            self.assertEqual(json.loads(out_sb)["repo_visibility"], "public")
            self.assertEqual(json.loads(out_sb)["ready_labels"], ["ready-for-agent"])

            # Patching only cli_b must not leak into unpatched cli_a.main().
            repo_iso_a = make_repo(root / "repo_iso_a")
            repo_iso_b = make_repo(root / "repo_iso_b")
            with mock.patch.object(cli_b, "repo_visibility", return_value="public"):
                code_ia, out_ia, err_ia = run_cli(
                    cli_a, ["--repo-dir", str(repo_iso_a), "init", "--json"]
                )
                code_ib, out_ib, err_ib = run_cli(
                    cli_b, ["--repo-dir", str(repo_iso_b), "init", "--json"]
                )
            self.assertEqual(code_ia, 0, err_ia)
            self.assertEqual(code_ib, 0, err_ib)
            self.assertEqual(json.loads(out_ia)["repo_visibility"], "unknown")
            self.assertEqual(json.loads(out_ib)["repo_visibility"], "public")

            # After exiting the patch context, unpatched init must not retain the private mock.
            code_u, out_u, err_u = run_cli(
                cli_b, ["--repo-dir", str(repo_unpatched), "init", "--json"]
            )
            self.assertEqual(code_u, 0, err_u)
            self.assertEqual(json.loads(out_u)["repo_visibility"], "unknown")

            custom_remote = cli_a.RemoteRepoInfo(
                host="github.com", owner="acme-org", name="patched-widget"
            )
            with mock.patch.object(cli_a, "_try_git_origin", return_value=custom_remote):
                found = cli_a.discover_remote_repo(repo)
            self.assertEqual(found.repo_slug, "acme-org/patched-widget")

            with mock.patch.object(cli_a, "_git_version", return_value=(2, 30, 1)):
                self.assertTrue(cli_a._git_too_old_for_merge_check())

            code, out, err = run_cli(cli_a, ["--repo-dir", str(repo), "info", "--json"])
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out)["repo_slug"], "acme-org/widget-api")

    def test_ac1_standalone_coord_lib_import_and_templates_resolution(self) -> None:
        for mod_path in MODULES.values():
            self.assertTrue(mod_path.is_file(), f"Missing {mod_path.relative_to(REPO_ROOT)}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo = make_repo(root / "repo")
            commit_file(repo, "pyproject.toml", "[project]\nname='widget'\n", "add pyproject")

            ticket_file = repo / ".agents" / "coordinator" / "tickets" / "01-demo.md"
            ticket_file.parent.mkdir(parents=True, exist_ok=True)
            ticket_file.write_text(
                "# 1: Demo task\n\n**Status:** open\n\nEdit `src/app.py`.\n",
                encoding="utf-8",
            )

            script = (
                "import argparse, json\n"
                "import coord_lib.config as cfg\n"
                "import coord_lib.backlog as bl\n"
                "from pathlib import Path\n"
                f"repo = Path({str(repo)!r})\n"
                "rc = cfg.cmd_init(argparse.Namespace(\n"
                "    repo_dir=str(repo), repo=None, gh_cli=None,\n"
                "    local_tickets=True, force=False, json=True\n"
                "))\n"
                f"parsed = bl.parse_markdown_ticket_file(Path({str(ticket_file)!r}))\n"
                "intent = bl.edit_intent_text(\n"
                "    'Demo task\\nRead `README.md` first.\\nEdit `src/app.py`.'\n"
                ")\n"
                "print(json.dumps({\n"
                "    'rc': rc,\n"
                "    'script_dir': str(cfg.SCRIPT_DIR),\n"
                "    'templates_dir': str(cfg.TEMPLATES_DIR),\n"
                "    'parsed_num': parsed['number'],\n"
                "    'intent': intent,\n"
                "}))\n"
            )
            env = {
                **os.environ,
                "PYTHONPATH": str(SCRIPTS_DIR),
                "PYTHONDONTWRITEBYTECODE": "1",
            }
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
            self.assertEqual(payload["rc"], 0)
            self.assertEqual(Path(payload["script_dir"]), SCRIPTS_DIR.resolve())
            self.assertEqual(
                Path(payload["templates_dir"]), (SCRIPTS_DIR.parent / "templates").resolve()
            )
            self.assertEqual(payload["parsed_num"], 1)
            self.assertIn("src/app.py", payload["intent"])
            self.assertNotIn("README.md", payload["intent"])
            self.assertTrue((repo / ".agents" / "coordinator" / "coordinator.json").is_file())
            self.assertTrue(
                (repo / ".agents" / "coordinator" / "runtime" / "escape_sweep.json").is_file()
            )

    def test_ac5_code_map_documents_coord_lib_modules(self) -> None:
        code_map = (REPO_ROOT / "docs" / "code-map.md").read_text(encoding="utf-8")
        for heading in (
            "## `skills/coordinator/scripts/coord_lib/config.py`",
            "## `skills/coordinator/scripts/coord_lib/backlog.py`",
        ):
            self.assertTrue(heading in code_map, f"Missing {heading} in docs/code-map.md")


if __name__ == "__main__":
    unittest.main()
