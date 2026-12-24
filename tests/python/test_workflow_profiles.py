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

"""Issue #177: workflow profiles, review surface, starter AGENTS.md and structural gate checks.

Every test drives the public CLI (`init`, `info`, `verify-gate`) on a throwaway git repo.
"""

from __future__ import annotations

import ast
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli, write_config

LIB_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_lib"
AGENTS_TEMPLATE = REPO_ROOT / "skills" / "coordinator" / "templates" / "AGENTS.starter.md"

SIX_DEFAULTS: dict[str, Any] = {
    "workflow_profile": "traditional",
    "review_surface": "github",
    "protected_wiring_files": [],
    "max_unit_lines": None,
    "forbid_barrel_files": False,
    "require_agent_unit_headers": False,
}

AGENT_OPTIMIZED_PRESET: dict[str, Any] = {
    "workflow_profile": "agent_optimized",
    "delivery_mode": "wave_preview",
    "review_surface": "coordinator_ui",
    "gate_budget_seconds": 60,
    "gate_budget_mode": "fail",
    "max_unit_lines": 150,
    "forbid_barrel_files": True,
    "require_agent_unit_headers": True,
    "auto_merge": False,
}

HEADER = "# AGENT_UNIT: widget parsing\n"


def _kinds(payload: dict[str, Any]) -> list[str]:
    return [f["kind"] for f in payload.get("structural_findings") or []]


def _paths(payload: dict[str, Any], kind: str) -> list[str]:
    return sorted(f["path"] for f in payload.get("structural_findings") or [] if f["kind"] == kind)


class _RepoCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo", remote_url="")

    def _info(self) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)


# ---------------------------------------------------------------------------
# AC1: six optional settings with backwards-compatible defaults
# ---------------------------------------------------------------------------


class SettingDefaultsTests(_RepoCase):
    def test_ac1_default_config_carries_the_six_settings(self) -> None:
        for key, value in SIX_DEFAULTS.items():
            with self.subTest(key=key):
                self.assertIn(key, self.cli.DEFAULT_CONFIG)
                self.assertEqual(self.cli.DEFAULT_CONFIG[key], value)

    def test_ac1_info_without_the_settings_reports_the_defaults(self) -> None:
        write_config(self.repo, gate_command="true")
        info = self._info()
        for key, value in SIX_DEFAULTS.items():
            with self.subTest(key=key):
                self.assertEqual(info[key], value)
        self.assertEqual(
            [w for w in info["config_warnings"] if any(k in w for k in SIX_DEFAULTS)], []
        )

    def test_ac1_defaults_leave_verify_gate_unchanged(self) -> None:
        commit_file(self.repo, ".agents/coordinator/coordinator.json", "{}\n", "settings")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "feat/1-x")
        commit_file(self.repo, "src/index.ts", "export * from './a';\n", "barrel")
        commit_file(self.repo, "src/big.py", "x = 1\n" * 400, "big")
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "1",
                "--json",
                "--skip-command",
            ],
        )
        payload = json.loads(out)
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["structural_findings"], [])
        self.assertEqual(payload["unit_line_findings"], [])


# ---------------------------------------------------------------------------
# AC2: init --profile and the starter AGENTS.md
# ---------------------------------------------------------------------------


class InitProfileTests(_RepoCase):
    def _init(self, *extra: str) -> tuple[int, dict[str, Any] | None, str]:
        code, out, err = run_cli(self.cli, ["init", "--repo", str(self.repo), *extra, "--json"])
        return code, (json.loads(out) if out.strip() else None), err

    def _cfg(self) -> dict[str, Any]:
        path = self.repo / ".agents" / "coordinator" / "coordinator.json"
        return json.loads(path.read_text(encoding="utf-8"))

    def test_ac2_agent_optimized_writes_the_preset(self) -> None:
        code, payload, err = self._init("--profile", "agent-optimized")
        self.assertEqual(code, 0, err)
        cfg = self._cfg()
        for key, value in AGENT_OPTIMIZED_PRESET.items():
            with self.subTest(key=key):
                self.assertEqual(cfg[key], value)
        assert payload is not None
        self.assertEqual(payload["workflow_profile"], "agent_optimized")
        self.assertIs(payload["profile_applied"], True)

    def test_ac2_agent_optimized_preset_resolves_through_info(self) -> None:
        code, _, err = self._init("--profile", "agent-optimized")
        self.assertEqual(code, 0, err)
        info = self._info()
        for key, value in AGENT_OPTIMIZED_PRESET.items():
            with self.subTest(key=key):
                self.assertEqual(info[key], value)
        self.assertEqual(info["protected_wiring_files"], [])
        self.assertEqual(info["config_warnings"], [])

    def test_ac2_agent_optimized_creates_the_starter_agents_md(self) -> None:
        code, payload, err = self._init("--profile", "agent-optimized")
        self.assertEqual(code, 0, err)
        agents = self.repo / "AGENTS.md"
        self.assertTrue(agents.is_file())
        text = agents.read_text(encoding="utf-8")
        self.assertEqual(text, AGENTS_TEMPLATE.read_text(encoding="utf-8"))
        for piece in (
            "Auto-discovery paths",
            "Shared runtime state contract",
            ".agents/coordinator/runtime/",
            "AGENT_UNIT:",
        ):
            self.assertIn(piece, text)
        assert payload is not None
        self.assertIn("AGENTS.md", payload["created"])

    def test_ac2_existing_agents_md_is_never_overwritten(self) -> None:
        original = "# Our own agent notes\n\nDo not touch.\n"
        (self.repo / "AGENTS.md").write_text(original, encoding="utf-8")
        for extra in ((), ("--force",)):
            with self.subTest(extra=extra):
                code, payload, err = self._init("--profile", "agent-optimized", *extra)
                self.assertEqual(code, 0, err)
                self.assertEqual((self.repo / "AGENTS.md").read_text(encoding="utf-8"), original)
                assert payload is not None
                self.assertIn("AGENTS.md", payload["skipped"])
                self.assertNotIn("AGENTS.md", payload["created"])

    def test_ac2_plain_init_keeps_the_traditional_preset(self) -> None:
        for extra in ((), ("--profile", "traditional")):
            with self.subTest(extra=extra):
                code, payload, err = self._init("--force", *extra)
                self.assertEqual(code, 0, err)
                cfg = self._cfg()
                self.assertEqual(cfg["workflow_profile"], "traditional")
                self.assertEqual(cfg["delivery_mode"], "github_pr")
                self.assertEqual(cfg["review_surface"], "github")
                self.assertFalse((self.repo / "AGENTS.md").exists())
                assert payload is not None
                self.assertEqual(payload["workflow_profile"], "traditional")
                self.assertNotIn("AGENTS.md", payload["created"])

    def test_ac2_unknown_profile_is_refused(self) -> None:
        code, _, _ = self._init("--profile", "turbo")
        self.assertEqual(code, 2)
        self.assertFalse((self.repo / ".agents" / "coordinator" / "coordinator.json").exists())

    def test_ac2_profile_on_an_existing_config_without_force_is_not_applied(self) -> None:
        write_config(self.repo, delivery_mode="github_pr", gate_command="true")
        before = (self.repo / ".agents" / "coordinator" / "coordinator.json").read_text("utf-8")
        code, payload, err = self._init("--profile", "agent-optimized")
        self.assertEqual(code, 0, err)
        after = (self.repo / ".agents" / "coordinator" / "coordinator.json").read_text("utf-8")
        self.assertEqual(after, before)
        assert payload is not None
        self.assertIs(payload["profile_applied"], False)
        self.assertIn("--force", err)
        # The starter AGENTS.md still appears when it is missing.
        self.assertTrue((self.repo / "AGENTS.md").is_file())


# ---------------------------------------------------------------------------
# AC3: info resolves the six values and warns on invalid ones
# ---------------------------------------------------------------------------


class InfoValidationTests(_RepoCase):
    def test_ac3_valid_values_are_normalized(self) -> None:
        write_config(
            self.repo,
            workflow_profile=" Agent_Optimized ",
            review_surface="COORDINATOR_UI",
            protected_wiring_files=[
                " src/main.py ",
                "./src/wiring/**",
                ".github/workflows/**",
                "./.github/ci.yml",
            ],
            max_unit_lines=150,
            forbid_barrel_files=True,
            require_agent_unit_headers=True,
        )
        info = self._info()
        self.assertEqual(info["workflow_profile"], "agent_optimized")
        self.assertEqual(info["review_surface"], "coordinator_ui")
        self.assertEqual(
            info["protected_wiring_files"],
            ["src/main.py", "src/wiring/**", ".github/workflows/**", ".github/ci.yml"],
        )
        self.assertEqual(info["max_unit_lines"], 150)
        self.assertIs(info["forbid_barrel_files"], True)
        self.assertIs(info["require_agent_unit_headers"], True)
        self.assertEqual(info["config_warnings"], [])

    def test_ac3_blank_enums_fall_back_to_defaults_without_warning(self) -> None:
        write_config(self.repo, workflow_profile="   ", review_surface="")
        info = self._info()
        self.assertEqual(info["workflow_profile"], "traditional")
        self.assertEqual(info["review_surface"], "github")
        self.assertEqual(info["config_warnings"], [])

    def test_ac3_invalid_values_emit_a_warning_naming_the_key(self) -> None:
        bad_settings: list[dict[str, Any]] = [
            {"workflow_profile": "turbo"},
            {"workflow_profile": 3},
            {"review_surface": "slack"},
            {"review_surface": ["github"]},
            {"protected_wiring_files": "src/main.py"},
            {"protected_wiring_files": ["src/main.py", ""]},
            {"protected_wiring_files": ["   "]},
            {"protected_wiring_files": [7]},
            {"max_unit_lines": 0},
            {"max_unit_lines": -1},
            {"max_unit_lines": True},
            {"max_unit_lines": "150"},
            {"max_unit_lines": 1.5},
            {"forbid_barrel_files": "yes"},
            {"forbid_barrel_files": 1},
            {"require_agent_unit_headers": "true"},
            {"require_agent_unit_headers": None},
        ]
        for bad in bad_settings:
            with self.subTest(bad=bad):
                write_config(self.repo, **bad)
                info = self._info()
                key = next(iter(bad))
                warnings = [w for w in info["config_warnings"] if key in w]
                self.assertEqual(len(warnings), 1, info["config_warnings"])

    def test_271_ac3_rejects_prefix_only_wiring_entries_and_keeps_valid_paths(self) -> None:
        prefix_only_entries = ("./", "././", "/", "///", "/./", ".", "./.")
        for bad_entry in prefix_only_entries:
            for wiring in ([bad_entry], ["src/main.py", bad_entry]):
                with self.subTest(wiring=wiring):
                    write_config(self.repo, protected_wiring_files=wiring)
                    info = self._info()
                    warnings = [w for w in info["config_warnings"] if "protected_wiring_files" in w]
                    self.assertEqual(len(warnings), 1, info["config_warnings"])

        write_config(
            self.repo,
            protected_wiring_files=[
                ".github/CODEOWNERS",
                "./.github/ci.yml",
                "./src/registry.py",
                "src/wiring/**",
            ],
        )
        info = self._info()
        self.assertEqual(
            info["protected_wiring_files"],
            [".github/CODEOWNERS", ".github/ci.yml", "src/registry.py", "src/wiring/**"],
        )
        self.assertEqual(info["config_warnings"], [])


# ---------------------------------------------------------------------------
# AC4: verify-gate structural checks
# ---------------------------------------------------------------------------


class _GateCase(_RepoCase):
    def setUp(self) -> None:
        super().setUp()
        commit_file(self.repo, ".agents/coordinator/coordinator.json", "{}\n", "settings")
        commit_file(self.repo, "src/main.py", "print('main')\n", "main")
        commit_file(self.repo, "src/old.py", "x = 1\n", "old")
        commit_file(self.repo, "src/wiring/routes.py", "ROUTES = []\n", "routes")
        commit_file(self.repo, "web/index.ts", "export * from './a';\n", "existing barrel")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "feat/7-structure")
        self.marker = self.tmp / "gate-ran.marker"

    def _settings(self, **settings: Any) -> None:
        write_config(self.repo, **settings)

    def _commit(self, files: dict[str, str]) -> None:
        for rel, content in files.items():
            commit_file(self.repo, rel, content, f"add {rel}")

    def _gate(self, *extra: str, skip: bool = True) -> tuple[int, dict[str, Any]]:
        argv = ["--repo-dir", str(self.repo), "verify-gate", "--issue", "7", "--json", *extra]
        if skip:
            argv.append("--skip-command")
        code, out, err = run_cli(self.cli, argv)
        self.assertTrue(out.strip(), err)
        return code, json.loads(out)


class ProtectedWiringTests(_GateCase):
    def test_ac4_editing_a_protected_file_fails_the_gate(self) -> None:
        self._settings(protected_wiring_files=["src/main.py", "src/wiring/**"])
        self._commit(
            {"src/main.py": "print('changed')\n", "src/wiring/routes.py": "ROUTES = [1]\n"}
        )
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["passed"])
        self.assertEqual(
            _paths(payload, "protected_wiring_edit"), ["src/main.py", "src/wiring/routes.py"]
        )
        self.assertIs(payload["wiring_edit_allowed"], False)

    def test_ac4_dot_directory_protected_paths_keep_their_leading_dot(self) -> None:
        self._settings(protected_wiring_files=["./.github/ci.yml"])
        self._commit({".github/ci.yml": "on: push\n", "github/ci.yml": "on: push\n"})
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(_paths(payload, "protected_wiring_edit"), [".github/ci.yml"])

    def test_271_ac3_valid_dotfile_and_dot_slash_wiring_entries_enforce_gate(self) -> None:
        self._settings(
            protected_wiring_files=[
                ".github/CODEOWNERS",
                "./.github/ci.yml",
                "./src/registry.py",
                "src/wiring/**",
            ]
        )
        self._commit(
            {
                ".github/CODEOWNERS": "* @maintainers\n",
                ".github/ci.yml": "on: push\n",
                "github/CODEOWNERS": "* @decoy\n",
                "src/registry.py": "REGISTRY = {}\n",
                "src/wiring/routes.py": "ROUTES = [1]\n",
                "src/old.py": "x = 2\n",
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            _paths(payload, "protected_wiring_edit"),
            [".github/CODEOWNERS", ".github/ci.yml", "src/registry.py", "src/wiring/routes.py"],
        )

    def test_ac4_allow_wiring_edit_lets_the_gate_pass(self) -> None:
        self._settings(protected_wiring_files=["src/main.py"])
        self._commit({"src/main.py": "print('changed')\n"})
        code, payload = self._gate("--allow-wiring-edit")
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["structural_findings"], [])
        self.assertIs(payload["wiring_edit_allowed"], True)

    def test_ac4_deleting_or_renaming_a_protected_file_fails(self) -> None:
        self._settings(protected_wiring_files=["src/main.py", "src/wiring/**"])
        git(self.repo, "rm", "-q", "src/main.py")
        git(self.repo, "mv", "src/wiring/routes.py", "src/routes.py")
        git(self.repo, "commit", "-q", "-m", "move wiring")
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            _paths(payload, "protected_wiring_edit"), ["src/main.py", "src/wiring/routes.py"]
        )

    def test_ac4_unprotected_edit_passes(self) -> None:
        self._settings(protected_wiring_files=["src/main.py"])
        self._commit({"src/old.py": "x = 2\n"})
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["structural_findings"], [])

    def test_ac4_structural_failure_stops_the_gate_command(self) -> None:
        self._settings(
            protected_wiring_files=["src/main.py"], gate_command=f"touch '{self.marker}'"
        )
        self._commit({"src/main.py": "print('changed')\n"})
        code, payload = self._gate(skip=False)
        self.assertEqual(code, 1, payload)
        self.assertFalse(self.marker.exists(), "a structural failure must stop the run")


class BarrelFileTests(_GateCase):
    def test_ac4_new_barrels_fail_when_forbidden(self) -> None:
        self._settings(forbid_barrel_files=True)
        self._commit(
            {
                "app/index.ts": "export * from './a';\n",
                "app/ui/index.tsx": "export { Button } from './Button';\n",
                "pkg/__init__.py": "from .core import run\n",
                "pkg2/__init__.py": "__all__ = ['x']\n",
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            _paths(payload, "barrel_file"),
            ["app/index.ts", "app/ui/index.tsx", "pkg/__init__.py", "pkg2/__init__.py"],
        )

    def test_ac4_empty_or_docstring_init_and_existing_barrels_pass(self) -> None:
        self._settings(forbid_barrel_files=True)
        self._commit(
            {
                "pkg/__init__.py": "",
                "pkg2/__init__.py": '"""Package docs."""\n# a comment\n',
                "web/index.ts": "export * from './a';\nexport * from './b';\n",
                "app/main.ts": "export const x = 1;\n",
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["structural_findings"], [])

    def test_ac4_barrels_pass_when_the_check_is_off(self) -> None:
        self._settings(forbid_barrel_files=False)
        self._commit({"app/index.ts": "export * from './a';\n"})
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["structural_findings"], [])

    def test_ac4_unparsable_new_init_refuses(self) -> None:
        self._settings(forbid_barrel_files=True)
        self._commit({"pkg/__init__.py": "def broken(:\n"})
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(_paths(payload, "unreadable_file"), ["pkg/__init__.py"])


class AgentUnitHeaderTests(_GateCase):
    def test_ac4_new_production_file_without_header_fails(self) -> None:
        self._settings(require_agent_unit_headers=True)
        self._commit(
            {
                "src/widget.py": "x = 1\n",
                "src/late.py": "x = 1\n" + HEADER,
                "web/app.ts": "export const a = 1;\n",
                "bin/no_header.py": "#!/usr/bin/env python3\nprint(1)\n",
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            _paths(payload, "missing_agent_unit_header"),
            ["bin/no_header.py", "src/late.py", "src/widget.py", "web/app.ts"],
        )

    def test_ac4_headers_tests_docs_and_modified_files_pass(self) -> None:
        self._settings(require_agent_unit_headers=True, generated_file_globs=["gen/**"])
        self._commit(
            {
                "src/widget.py": HEADER + "x = 1\n",
                "web/app.ts": "// AGENT_UNIT: app shell\nexport const a = 1;\n",
                "bin/tool.py": "#!/usr/bin/env python3\n" + HEADER + "print(1)\n",
                "tests/test_widget.py": "def test_x():\n    assert True\n",
                "docs/notes.md": "# Notes\n",
                "config/settings.json": "{}\n",
                "gen/schema_pb2.py": "x = 1\n",
                "src/old.py": "x = 3\n",
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["structural_findings"], [])

    def test_ac4_headers_not_required_when_off(self) -> None:
        self._settings(require_agent_unit_headers=False)
        self._commit({"src/widget.py": "x = 1\n"})
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["structural_findings"], [])


class MaxUnitLinesTests(_GateCase):
    def test_ac4_over_cap_files_warn_by_default(self) -> None:
        self._settings(max_unit_lines=3)
        self._commit(
            {
                "src/long.py": "a = 1\nb = 2\nc = 3\nd = 4\n",
                "src/exact.py": "a = 1\nb = 2\nc = 3\n",
                "src/old.py": "x = 1\n" * 5,
                "tests/test_long.py": "x = 1\n" * 10,
                "docs/long.md": "line\n" * 10,
            }
        )
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["unit_lines_mode"], "warn")
        self.assertEqual(
            sorted(
                (f["path"], f["lines"], f["max_unit_lines"]) for f in payload["unit_line_findings"]
            ),
            [("src/long.py", 4, 3), ("src/old.py", 5, 3)],
        )

    def test_ac4_over_cap_files_fail_when_budget_mode_is_fail(self) -> None:
        self._settings(max_unit_lines=3, gate_budget_mode="fail")
        self._commit({"src/long.py": "a = 1\nb = 2\nc = 3\nd = 4\n"})
        code, payload = self._gate()
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["passed"])
        self.assertEqual(payload["unit_lines_mode"], "fail")
        self.assertEqual([f["path"] for f in payload["unit_line_findings"]], ["src/long.py"])

    def test_ac4_at_cap_files_pass_even_when_budget_mode_is_fail(self) -> None:
        self._settings(max_unit_lines=3, gate_budget_mode="fail")
        self._commit({"src/exact.py": "a = 1\nb = 2\nc = 3\n"})
        code, payload = self._gate()
        self.assertEqual(code, 0, payload)
        self.assertIs(payload["passed"], True)
        self.assertEqual(payload["unit_line_findings"], [])
        self.assertEqual(payload["unit_lines_mode"], "fail")

    def test_ac4_unit_lines_text_output_reports_the_file(self) -> None:
        self._settings(max_unit_lines=3)
        self._commit({"src/long.py": "a = 1\nb = 2\nc = 3\nd = 4\n"})
        argv = ["--repo-dir", str(self.repo), "verify-gate", "--issue", "7", "--skip-command"]
        code, out, _ = run_cli(self.cli, argv)
        self.assertEqual(code, 0, out)
        self.assertIn("src/long.py", out)


class StructuralSettingsFailClosedTests(_GateCase):
    def test_ac4_invalid_structural_settings_refuse_the_gate(self) -> None:
        bad_settings: list[dict[str, Any]] = [
            {"protected_wiring_files": "src/main.py"},
            {"protected_wiring_files": [""]},
            {"protected_wiring_files": [3]},
            {"max_unit_lines": 0},
            {"max_unit_lines": "150"},
            {"max_unit_lines": True},
            {"max_unit_lines": 1.5},
            {"forbid_barrel_files": "yes"},
            {"require_agent_unit_headers": 1},
        ]
        self._commit({"src/old.py": "x = 2\n"})
        for bad in bad_settings:
            with self.subTest(bad=bad):
                self._settings(gate_command=f"touch '{self.marker}'", **bad)
                code, payload = self._gate(skip=False)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["passed"])
                key = next(iter(bad))
                settings_findings = [
                    f for f in payload["structural_findings"] if f["kind"] == "invalid_setting"
                ]
                self.assertEqual(len(settings_findings), 1, payload["structural_findings"])
                self.assertIn(key, settings_findings[0]["detail"])
                self.assertFalse(self.marker.exists())

    def test_271_ac3_prefix_only_wiring_entries_refuse_the_gate(self) -> None:
        self._commit({"src/old.py": "x = 2\n"})
        for bad_entry in ("./", "././", "/", "///", "/./", ".", "./."):
            with self.subTest(bad_entry=bad_entry):
                self._settings(
                    gate_command=f"touch '{self.marker}'",
                    protected_wiring_files=[bad_entry],
                )
                code, payload = self._gate(skip=False)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["passed"])
                settings_findings = [
                    f for f in payload["structural_findings"] if f["kind"] == "invalid_setting"
                ]
                self.assertEqual(len(settings_findings), 1, payload["structural_findings"])
                self.assertIn("protected_wiring_files", settings_findings[0]["detail"])
                self.assertFalse(self.marker.exists())


# ---------------------------------------------------------------------------
# AC5: module cap and import DAG
# ---------------------------------------------------------------------------


class ModuleShapeTests(unittest.TestCase):
    def test_ac5_new_module_exists_within_cap_and_never_imports_config(self) -> None:
        path = LIB_DIR / "workflow_profiles.py"
        self.assertTrue(path.is_file())
        text = path.read_text(encoding="utf-8")
        self.assertLessEqual(len(text.splitlines()), 2500)
        self.assertIn("Licensed under the Apache License, Version 2.0", text[:1000])
        imported: set[str] = set()
        for node in ast.walk(ast.parse(text)):
            if isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module)
                imported.update(f"{node.module}.{a.name}" for a in node.names)
            elif isinstance(node, ast.Import):
                imported.update(a.name for a in node.names)
        self.assertFalse({m for m in imported if m.startswith("coord_lib.config")}, imported)

    def test_ac5_wired_modules_stay_within_the_cap(self) -> None:
        for name in ("config.py", "worktrees_gates.py", "workflow_profiles.py"):
            with self.subTest(name=name):
                lines = (LIB_DIR / name).read_text(encoding="utf-8").splitlines()
                self.assertLessEqual(len(lines), 2500)


if __name__ == "__main__":
    unittest.main()
