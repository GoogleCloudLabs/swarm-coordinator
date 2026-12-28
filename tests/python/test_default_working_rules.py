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

"""Issues #254 and #296: default working rules, 300-line sizing, self-registering features,
and optional capsules/graph across profiles, templates, docs, and agent-refactor.
"""

from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli, write_config

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
REFS_DIR = SKILL_DIR / "references"
AGENTS_STARTER = SKILL_DIR / "templates" / "AGENTS.starter.md"
AGENT_REFACTOR_SKILL = REPO_ROOT / "skills" / "agent-refactor" / "SKILL.md"
AGENT_REFACTOR_DIR = REPO_ROOT / "tools" / "agent-refactor"
REF_BYTE_LIMIT = 24_000


def _body_of(text: str) -> str:
    match = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[match.end() :] if match else text


def _py_lines(count: int, *, header: str = "# AGENT_UNIT: sample unit\n") -> str:
    body_count = max(0, count - (1 if header else 0))
    return header + "".join(f"x_{i} = {i}\n" for i in range(body_count))


def _leaf_init_lines(count: int) -> str:
    # Line 1: AGENT_UNIT header, Line 2: relative sibling re-export, rest: blank/comment padding.
    assert count >= 3
    lines = ["# AGENT_UNIT: leaf facade\n", "from .worker import run\n"]
    lines.extend(f"# pad {i}\n" for i in range(count - 2))
    return "".join(lines)


class _WorkingRulesRepoCase(unittest.TestCase):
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

    def _commit_base(self) -> None:
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "base setup")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")

    def _verify_gate(self, *assigned: str) -> tuple[int, dict[str, Any]]:
        args = [
            "--repo-dir",
            str(self.repo),
            "verify-gate",
            "--issue",
            "296",
            "--worktree",
            str(self.repo),
            "--json",
        ]
        if assigned:
            args += ["--assigned-files", *assigned]
        code, out, err = run_cli(self.cli, args)
        self.assertTrue(out.strip(), f"empty stdout (exit {code}): {err}")
        return code, json.loads(out)


class ProfileDefaultsAndSizingTests(_WorkingRulesRepoCase):
    """AC1: agent_optimized preset defaults max_unit_lines and facade cap to 300,
    explicit repo overrides stay intact, traditional stays unenforced, and
    require_agent_unit_headers / forbid_barrel_files stay unchanged."""

    def test_ac1_init_agent_optimized_writes_300_and_preserves_headers_and_barrels(self) -> None:
        code, _out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "init", "--profile", "agent-optimized"],
        )
        self.assertEqual(code, 0, err)
        cfg = json.loads(
            (self.repo / ".agents" / "coordinator" / "coordinator.json").read_text(encoding="utf-8")
        )
        self.assertEqual(cfg["workflow_profile"], "agent_optimized")
        self.assertEqual(cfg["max_unit_lines"], 300)
        self.assertIs(cfg["forbid_barrel_files"], True)
        self.assertIs(cfg["require_agent_unit_headers"], True)
        info = self._info()
        self.assertEqual(info["max_unit_lines"], 300)
        self.assertIs(info["forbid_barrel_files"], True)
        self.assertIs(info["require_agent_unit_headers"], True)

    def test_ac1_traditional_leaves_max_unit_lines_null_and_allows_large_files(self) -> None:
        # Cover both plain `init` (default profile) and explicit `init --profile traditional`.
        for idx, init_args in enumerate((["init"], ["init", "--profile", "traditional"])):
            with self.subTest(init_args=init_args):
                repo = make_repo(self.tmp / f"trad-{idx}", remote_url="")
                code, _out, err = run_cli(self.cli, ["--repo-dir", str(repo), *init_args])
                self.assertEqual(code, 0, err)
                cfg_path = repo / ".agents" / "coordinator" / "coordinator.json"
                raw_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
                self.assertEqual(raw_cfg.get("workflow_profile", "traditional"), "traditional")
                self.assertIsNone(raw_cfg.get("max_unit_lines"))

                info_code, info_out, info_err = run_cli(
                    self.cli, ["--repo-dir", str(repo), "info", "--json"]
                )
                self.assertEqual(info_code, 0, info_err)
                info = json.loads(info_out)
                self.assertIsNone(info["max_unit_lines"])
                self.assertIs(info["forbid_barrel_files"], False)
                self.assertIs(info["require_agent_unit_headers"], False)

                # Patch only gate_command in the init-written config without replacing other keys.
                raw_cfg["gate_command"] = "true"
                cfg_path.write_text(json.dumps(raw_cfg, indent=2) + "\n", encoding="utf-8")
                git(repo, "add", "-A")
                git(repo, "commit", "-q", "-m", "base setup")
                git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")

                git(repo, "checkout", "-b", f"feat/296-trad-{idx}")
                commit_file(repo, "src/large_module.py", _py_lines(360, header=""), "add 360L file")
                gate_code, gate_out, gate_err = run_cli(
                    self.cli,
                    [
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        "296",
                        "--worktree",
                        str(repo),
                        "--json",
                        "--assigned-files",
                        "src/large_module.py",
                    ],
                )
                self.assertEqual(gate_code, 0, f"{gate_out}\n{gate_err}")
                payload = json.loads(gate_out)
                self.assertEqual(payload["unit_line_findings"], [])
                self.assertEqual(payload["structural_findings"], [])

    def test_ac1_agent_optimized_enforces_300_vs_301_boundary(self) -> None:
        code, _out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "init", "--profile", "agent-optimized"],
        )
        self.assertEqual(code, 0, err)
        cfg_path = self.repo / ".agents" / "coordinator" / "coordinator.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["gate_command"] = "true"
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        self._commit_base()

        git(self.repo, "checkout", "-b", "feat/296-boundary")
        commit_file(self.repo, "src/ok_300.py", _py_lines(300), "add 300L module")
        ok_code, ok_payload = self._verify_gate("src/ok_300.py")
        self.assertEqual(ok_code, 0, ok_payload)
        self.assertEqual(ok_payload["unit_line_findings"], [])

        commit_file(self.repo, "src/over_301.py", _py_lines(301), "add 301L module")
        fail_code, fail_payload = self._verify_gate("src/ok_300.py", "src/over_301.py")
        self.assertEqual(fail_code, 1, fail_payload)
        self.assertEqual(
            [
                (f["path"], f["lines"], f["max_unit_lines"])
                for f in fail_payload["unit_line_findings"]
            ],
            [("src/over_301.py", 301, 300)],
        )

    def test_ac1_explicit_repo_max_unit_lines_override_stays_intact(self) -> None:
        write_config(
            self.repo,
            workflow_profile="agent_optimized",
            gate_command="true",
            gate_budget_mode="fail",
            max_unit_lines=150,
            forbid_barrel_files=True,
            require_agent_unit_headers=True,
        )
        self._commit_base()
        info = self._info()
        self.assertEqual(info["max_unit_lines"], 150)

        git(self.repo, "checkout", "-b", "feat/296-override")
        commit_file(self.repo, "src/mod_180.py", _py_lines(180), "add 180L module")
        code, payload = self._verify_gate("src/mod_180.py")
        self.assertEqual(code, 1, payload)
        self.assertEqual(
            [(f["path"], f["lines"], f["max_unit_lines"]) for f in payload["unit_line_findings"]],
            [("src/mod_180.py", 180, 150)],
        )

        # Explicit override above 300 (e.g. 420) is also preserved and honored.
        git(self.repo, "checkout", "main")
        write_config(
            self.repo,
            workflow_profile="agent_optimized",
            gate_command="true",
            gate_budget_mode="fail",
            max_unit_lines=420,
            forbid_barrel_files=True,
            require_agent_unit_headers=True,
        )
        self._commit_base()
        self.assertEqual(self._info()["max_unit_lines"], 420)
        git(self.repo, "checkout", "-b", "feat/296-override-420")
        commit_file(self.repo, "src/mod_350.py", _py_lines(350), "add 350L module")
        ok_420, pay_420 = self._verify_gate("src/mod_350.py")
        self.assertEqual(ok_420, 0, pay_420)
        self.assertEqual(pay_420["unit_line_findings"], [])

    def test_ac1_default_facade_cap_is_300_when_max_unit_lines_is_null(self) -> None:
        # Base repo has parent package src/pkg/__init__.py so src/pkg/leaf/__init__.py is a leaf.
        commit_file(self.repo, "src/pkg/__init__.py", "", "add parent package")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        write_config(
            self.repo,
            gate_command="true",
            max_unit_lines=None,
            forbid_barrel_files=True,
            require_agent_unit_headers=False,
        )
        self._commit_base()

        git(self.repo, "checkout", "-b", "feat/296-facade")
        commit_file(self.repo, "src/pkg/leaf/worker.py", "def run():\n    return 1\n", "worker")
        commit_file(self.repo, "src/pkg/leaf/__init__.py", _leaf_init_lines(220), "220L facade")
        ok_220, pay_220 = self._verify_gate("src/pkg/leaf/worker.py", "src/pkg/leaf/__init__.py")
        self.assertEqual(ok_220, 0, pay_220)
        self.assertEqual(pay_220["structural_findings"], [])

        commit_file(self.repo, "src/pkg/leaf/__init__.py", _leaf_init_lines(300), "300L facade")
        ok_300, pay_300 = self._verify_gate("src/pkg/leaf/worker.py", "src/pkg/leaf/__init__.py")
        self.assertEqual(ok_300, 0, pay_300)
        self.assertEqual(pay_300["structural_findings"], [])

        commit_file(self.repo, "src/pkg/leaf/__init__.py", _leaf_init_lines(301), "301L facade")
        fail_301, pay_301 = self._verify_gate("src/pkg/leaf/worker.py", "src/pkg/leaf/__init__.py")
        self.assertEqual(fail_301, 1, pay_301)
        self.assertEqual(
            [f["kind"] for f in pay_301["structural_findings"]],
            ["barrel_file"],
        )

    def test_ac5_existing_capsule_and_graph_settings_still_work(self) -> None:
        write_config(
            self.repo,
            gate_command="true",
            capsule_test_cmd="./scripts/test_capsule.sh <name>",
            semantic_graph_path=".agent/graph.json",
        )
        graph_path = self.repo / ".agent" / "graph.json"
        graph_path.parent.mkdir(parents=True, exist_ok=True)
        graph_path.write_text(json.dumps({"schema_version": 1, "nodes": []}), encoding="utf-8")
        self._commit_base()

        info = self._info()
        self.assertIs(info["semantic_graph_present"], True)
        self.assertEqual(info["semantic_graph_detected_path"], ".agent/graph.json")
        self.assertEqual(info["capsule_test_cmd"], "./scripts/test_capsule.sh <name>")

        git(self.repo, "checkout", "-b", "feat/296-capsule")
        commit_file(self.repo, "units/auth/handler.py", "# AGENT_UNIT: auth\nx = 1\n", "capsule")
        code, payload = self._verify_gate("units/auth/handler.py")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["touched_capsules"], ["auth"])
        self.assertEqual(payload["capsule_test_cmd"], "./scripts/test_capsule.sh <name>")


class PlaybookAndDocsRulesTests(unittest.TestCase):
    """AC2..AC7: working rules across role playbooks, templates, and docs."""

    def _read(self, rel_path: str) -> str:
        return (REPO_ROOT / rel_path).read_text(encoding="utf-8")

    def test_ac2_new_test_file_rule_covered_in_roles_template_and_docs(self) -> None:
        required_files = [
            "skills/coordinator/references/role-developer.md",
            "skills/coordinator/references/role-test-reviewer.md",
            "skills/coordinator/references/role-adversarial-reviewer.md",
            "skills/coordinator/templates/AGENTS.starter.md",
            "README.md",
            "docs/wave-review.md",
            "docs/PRD.md",
        ]
        for rel in required_files:
            text = self._read(rel)
            with self.subTest(file=rel):
                self.assertRegex(
                    text,
                    r"(?i)new test file[^\n]*named|named[^\n]*new test file",
                    f"{rel} must state that new tests go in a new test file named for the change",
                )
                self.assertRegex(
                    text,
                    r"(?i)existing test file",
                    f"{rel} must state when editing an existing test file is appropriate",
                )
                self.assertRegex(
                    text,
                    r"AGENTS\.md",
                    f"{rel} must note AGENTS.md precedence",
                )
                self.assertRegex(
                    text,
                    r"(?i)helper",
                    f"{rel} must cover shared helper / distinct helper naming",
                )
                self.assertRegex(
                    text,
                    r"(?i)distinct name|collid",
                    f"{rel} must mention avoiding helper name collisions",
                )

        # Non-blocking reviewer behavior in reviewers and user docs.
        for rel in (
            "skills/coordinator/references/role-test-reviewer.md",
            "skills/coordinator/references/role-adversarial-reviewer.md",
            "README.md",
            "docs/wave-review.md",
            "docs/PRD.md",
        ):
            text = self._read(rel)
            with self.subTest(non_blocking=rel):
                self.assertRegex(
                    text,
                    r"(?i)non-blocking|do not block|not block(?:ing)? merge|without blocking",
                    f"{rel} must specify non-blocking reviewer behavior for test-file placement",
                )

    def test_ac3_default_profile_300_line_guidance_in_role_developer(self) -> None:
        dev = self._read("skills/coordinator/references/role-developer.md")
        self.assertRegex(dev, r"(?i)(?:~|about |under )?300 lines")
        self.assertRegex(dev, r"(?i)tests? included|including tests")
        self.assertRegex(dev, r"(?i)split(?:ting)?[^.\n]*what (?:it|a file) does")
        self.assertRegex(dev, r"(?i)not enforced|no enforced cap|unenforced|enforces no cap")

    def test_ac3_no_stale_hardcoded_150_defaults_in_skills_templates_and_docs(self) -> None:
        checked_paths = [
            "skills/coordinator/references/role-developer.md",
            "skills/coordinator/references/role-adversarial-reviewer.md",
            "skills/coordinator/references/agent-optimized-dev.md",
            "skills/coordinator/references/gates-1-to-4.md",
            "skills/coordinator/references/setup-and-backends.md",
            "skills/coordinator/templates/AGENTS.starter.md",
            "skills/agent-refactor/SKILL.md",
            "README.md",
            "docs/wave-review.md",
            "docs/PRD.md",
            "docs/TDD.md",
        ]
        stale_re = re.compile(
            r"`?max_unit_lines`?[\"']?\s*[:=]\s*`?150`?\b|"
            r"default\s+`?150`?\b|"
            r"\|\s*`?150`?\s*\||"
            r"<= ?150L?\b|"
            r"> ?150L?\b|"
            r"\b150-line\b|"
            r"`150`(?:-line|\s+in the `agent_optimized`|\s+lines)|"
            r"\b150\s+in the `agent_optimized`"
        )
        for rel in checked_paths:
            text = self._read(rel)
            with self.subTest(file=rel):
                match = stale_re.search(text)
                self.assertIsNone(
                    match,
                    f"{rel} still contains stale 150-line default text: "
                    f"{match.group(0) if match else ''}",
                )

    def test_ac4_self_registering_features_in_developer_and_agent_optimized_playbooks(self) -> None:
        for rel in (
            "skills/coordinator/references/role-developer.md",
            "skills/coordinator/references/agent-optimized-dev.md",
        ):
            text = self._read(rel)
            with self.subTest(file=rel):
                self.assertRegex(text, r"(?i)self-register")
                self.assertRegex(text, r"(?i)own files")
                self.assertRegex(text, r"(?i)existing discovery|auto-discovery")
                self.assertRegex(text, r"(?i)central list|shared list")
                self.assertRegex(
                    text,
                    r"(?i)(?:missing registr|no registr|lacks a registr)[^\n]*Gate A|"
                    r"Gate A[^\n]*(?:missing registr|no registr|lacks a registr)",
                )
                self.assertRegex(text, r"(?i)side effect|ordinary ticket")

    def test_ac5_capsules_and_graph_are_optional_with_parallel_branch_conflict_note(self) -> None:
        playbook = self._read("skills/coordinator/references/agent-optimized-dev.md")
        self.assertNotIn("Tier 1 is the default", playbook)
        self.assertRegex(
            playbook,
            r"(?i)optional[^\n]*(?:capsule|units/|spec\.md)|(?:capsule|units/|spec\.md)[^\n]*optional",
        )
        self.assertRegex(
            playbook, r"(?i)optional[^\n]*\.agent/graph\.json|\.agent/graph\.json[^\n]*optional"
        )

        starter = self._read("skills/coordinator/templates/AGENTS.starter.md")
        self.assertRegex(
            starter, r"(?i)optional[^\n]*(?:capsule|units/)|(?:capsule|units/)[^\n]*optional"
        )
        self.assertRegex(
            starter, r"(?i)optional[^\n]*\.agent/graph\.json|(?:semantic graph|graph)[^\n]*optional"
        )

        for rel in (
            "docs/wave-review.md",
            "skills/coordinator/references/setup-and-backends.md",
            "skills/agent-refactor/SKILL.md",
        ):
            text = self._read(rel)
            with self.subTest(optional_extras=rel):
                self.assertRegex(
                    text,
                    r"(?i)optional[^\n]*(?:capsule|units/|spec\.md)|"
                    r"(?:capsule|units/|spec\.md)[^\n]*optional",
                )
                self.assertRegex(
                    text,
                    r"(?i)optional[^\n]*\.agent/graph\.json|\.agent/graph\.json[^\n]*optional|"
                    r"optional[^\n]*(?:semantic )?graph",
                )

        for rel in (
            "skills/coordinator/references/agent-optimized-dev.md",
            "skills/coordinator/templates/AGENTS.starter.md",
            "skills/coordinator/references/setup-and-backends.md",
            "skills/agent-refactor/SKILL.md",
            "README.md",
            "docs/wave-review.md",
            "docs/TDD.md",
        ):
            text = self._read(rel)
            with self.subTest(graph_conflict_note=rel):
                self.assertRegex(
                    text,
                    r"(?i)conflict[^\n]*parallel|parallel[^\n]*conflict",
                    f"{rel} must warn that a committed graph file conflicts on parallel branches",
                )
                self.assertRegex(
                    text,
                    r"(?i)on demand|at merge",
                    f"{rel} must recommend generating on demand or regenerating at merge",
                )

    def test_ac6_agent_refactor_docs_use_300_and_own_cap_untouched(self) -> None:
        for rel in (
            "tools/agent-refactor/README.md",
            "tools/agent-refactor/PRD.md",
            "skills/agent-refactor/SKILL.md",
        ):
            text = self._read(rel)
            with self.subTest(file=rel):
                self.assertIn("300", text)
                self.assertNotRegex(text, r"<= ?150|\b150-line\b|\b150L\b|`150`")

        check_sh = self._read("tools/agent-refactor/scripts/check.sh")
        self.assertIn("lines > 150", check_sh)
        self.assertIn("max 150", check_sh)

        ar_agents = self._read("tools/agent-refactor/AGENTS.md")
        self.assertIn("<= 150", ar_agents)

    def test_ac7_reference_files_stay_within_byte_limit(self) -> None:
        for path in sorted((REPO_ROOT / "skills").glob("**/SKILL.md")):
            size = len(_body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            limit = 20_000 if path == SKILL_DIR / "SKILL.md" else REF_BYTE_LIMIT
            with self.subTest(file=str(path.relative_to(REPO_ROOT))):
                self.assertLessEqual(size, limit, f"{path.relative_to(REPO_ROOT)} is {size} bytes")

        for path in sorted(REFS_DIR.glob("*.md")):
            size = len(_body_of(path.read_text(encoding="utf-8")).encode("utf-8"))
            with self.subTest(file=path.name):
                self.assertLessEqual(size, REF_BYTE_LIMIT, f"{path.name} is {size} bytes")


if __name__ == "__main__":
    unittest.main()
