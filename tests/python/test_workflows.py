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

"""Unit tests for portable run_workflow scripts in skills/coordinator/scripts/."""

from __future__ import annotations

import ast
import asyncio
import io
import json
import re
import subprocess
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

import _support  # noqa: F401  (keeps git off the network for every test)

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"
BEST_OF_PLAN_PATH = SCRIPTS_DIR / "best_of_plan_workflow.py"
UI_VARIANTS_PATH = SCRIPTS_DIR / "ui_variants_workflow.py"


def _init_temp_repo(root: Path, remote_url: str) -> None:
    subprocess.run(["git", "init", "-b", "main", str(root)], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", str(root), "remote", "add", "origin", remote_url],
        check=True,
        capture_output=True,
    )


async def _exec_top_level_async_script(
    script_path: Path,
    injected_globals: dict[str, Any],
) -> tuple[str, dict[str, Any]]:
    source = script_path.read_text(encoding="utf-8")
    code = compile(
        source,
        str(script_path),
        "exec",
        flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
    )
    ns: dict[str, Any] = {
        "__file__": str(script_path),
        "__name__": "__workflow__",
        **injected_globals,
    }
    buf = io.StringIO()
    with redirect_stdout(buf):
        maybe_coro = eval(code, ns)  # noqa: S307
        if isinstance(maybe_coro, types.CoroutineType) or asyncio.iscoroutine(maybe_coro):
            await maybe_coro
    return buf.getvalue(), ns


def _load_workflow_function(script_path: Path, func_name: str) -> Any:
    """Compile and return a single top-level function from a workflow script via AST."""
    source = script_path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(script_path))
    func_node = next(
        (
            node
            for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == func_name
        ),
        None,
    )
    if func_node is None:
        raise AssertionError(
            f"{script_path.name} does not define pure helper function {func_name!r}"
        )
    module = ast.Module(body=[func_node], type_ignores=[])
    ast.fix_missing_locations(module)
    ns: dict[str, Any] = {}
    exec(compile(module, str(script_path), "exec"), ns)  # noqa: S102
    return ns[func_name]


def _has_top_level_await(source: str) -> bool:
    """Return True iff module-level code contains at least one await outside defs/classes."""
    tree = ast.parse(source)

    def _contains_top_level_await(node: ast.AST) -> bool:
        if isinstance(node, ast.Await):
            return True
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return False
        return any(_contains_top_level_await(child) for child in ast.iter_child_nodes(node))

    return any(_contains_top_level_await(stmt) for stmt in tree.body)


def _sample_candidate_plan(lens_name: str) -> dict[str, Any]:
    return {
        "lens": lens_name,
        "summary": f"Summary for {lens_name}.",
        "acceptance_criteria": ["AC1: Validate bounds"],
        "files_to_touch": ["src/handler.py"],
        "locked_file_collisions": [],
        "public_test_seams": ["tests/test_handler.py"],
        "key_invariants_and_failure_modes": ["Bounds enforced"],
        "ambiguities_for_human": [],
    }


class PortableWorkflowScriptTests(unittest.TestCase):
    def test_best_of_plan_workflow_executes_portably_with_ac_schema(self) -> None:
        self.assertTrue(BEST_OF_PLAN_PATH.is_file(), f"Missing {BEST_OF_PLAN_PATH}")

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _init_temp_repo(repo, "https://github.com/acme-org/widget-api.git")

            phases: list[str] = []
            logs: list[str] = []
            agent_calls: list[dict[str, Any]] = []

            async def fake_agent(prompt: str, **kwargs: Any) -> dict[str, Any]:
                agent_calls.append({"prompt": prompt, **kwargs})
                role = kwargs.get("role", "")
                if "Judge" in role:
                    return {
                        "winner_number": 1,
                        "why_winner_won": "Smallest surface area and zero lock overlap.",
                        "hybrid_grafts_from_runners_up": ["Guard empty payload on retry"],
                        "final_approved_plan_brief": "Implement AC1..AC2 in src/handler.py.",
                        "human_questions_if_any": [],
                    }
                return {
                    "lens": role,
                    "summary": "Minimal deep module.",
                    "acceptance_criteria": [
                        "AC1: Reject empty tokens with 401",
                        "AC2: Preserve idempotency key across retries",
                    ],
                    "files_to_touch": ["src/handler.py"],
                    "locked_file_collisions": [],
                    "public_test_seams": ["tests/test_handler.py"],
                    "key_invariants_and_failure_modes": ["Idempotent retries"],
                    "ambiguities_for_human": [],
                }

            async def fake_parallel(items: list[Any], fn: Any) -> list[Any]:
                return [await fn(item) for item in items]

            stdout_str, ns = asyncio.run(
                _exec_top_level_async_script(
                    BEST_OF_PLAN_PATH,
                    {
                        "args": {
                            "issue": 42,
                            "repo_dir": str(repo),
                            "in_flight_files": ["src/router.py"],
                            "model": "pro",
                        },
                        "phase": phases.append,
                        "log": logs.append,
                        "agent": fake_agent,
                        "parallel": fake_parallel,
                    },
                )
            )

            self.assertIn("acceptance_criteria", ns["PLAN_SCHEMA"]["properties"])
            self.assertEqual(len(agent_calls), 4)
            for call in agent_calls[:3]:
                self.assertEqual(call["workspace"], "inherit")
                self.assertIn("acme-org/widget-api", call["prompt"])
                self.assertIn(".agents/coordinator/review-pitfalls.md", call["prompt"])
                self.assertIn("src/router.py", call["prompt"])
                self.assertEqual(call["prompt"].count("`") % 2, 0)
                self.assertEqual(call["prompt"].count("("), call["prompt"].count(")"))

            result = json.loads(stdout_str)
            self.assertEqual(result["issue"], 42)
            self.assertEqual(len(result["winning_acceptance_criteria"]), 2)
            self.assertIn("AC1", result["winning_acceptance_criteria"][0])
            self.assertEqual(result["winning_files_to_touch"], ["src/handler.py"])

    def test_ui_variants_workflow_autodetects_frontend_and_runs_isolated_branch(self) -> None:
        self.assertTrue(UI_VARIANTS_PATH.is_file(), f"Missing {UI_VARIANTS_PATH}")

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _init_temp_repo(repo, "git@github.example.com:corp-ui/console.git")
            fe_dir = repo / "web"
            fe_dir.mkdir()
            (fe_dir / "package.json").write_text(
                json.dumps({"scripts": {"typecheck": "tsc --noEmit", "build": "vite build"}}),
                encoding="utf-8",
            )

            agent_calls: list[dict[str, Any]] = []

            async def fake_agent(prompt: str, **kwargs: Any) -> dict[str, Any]:
                agent_calls.append({"prompt": prompt, **kwargs})
                if kwargs.get("workspace") == "branch":
                    return {
                        "branch": "prototype/77-variants",
                        "workspace_path": "/tmp/branch-77",
                        "route_urls": ["/?variant=A", "/?variant=B", "/?variant=C"],
                        "variant_summaries": ["A: Matrix", "B: Split", "C: Narrative"],
                        "typecheck_and_build_passed": True,
                        "how_to_preview": "cd web && npm run dev",
                    }
                return {
                    "variant_key": "A",
                    "variant_title": "Matrix",
                    "host_route_and_subshape": "/",
                    "layout_hierarchy": "Header -> Matrix",
                    "primary_affordances": ["Sort", "Expand"],
                    "component_jsx_blueprint": "<MatrixView />",
                }

            async def fake_parallel(items: list[Any], fn: Any) -> list[Any]:
                return [await fn(item) for item in items]

            stdout_str, _ = asyncio.run(
                _exec_top_level_async_script(
                    UI_VARIANTS_PATH,
                    {
                        "args": {"issue": 77, "repo_dir": str(repo), "model": "pro"},
                        "phase": lambda _: None,
                        "log": lambda _: None,
                        "agent": fake_agent,
                        "parallel": fake_parallel,
                    },
                )
            )

            self.assertEqual(len(agent_calls), 4)
            for call in agent_calls[:3]:
                self.assertEqual(call["workspace"], "inherit")
                self.assertIn("github.example.com/corp-ui/console", call["prompt"])
                self.assertIn("web", call["prompt"])
                self.assertEqual(call["prompt"].count("`") % 2, 0)
                self.assertEqual(call["prompt"].count("("), call["prompt"].count(")"))
            self.assertEqual(agent_calls[3]["workspace"], "branch")
            self.assertIn("prototype/77-variants", agent_calls[3]["prompt"])
            self.assertIn("npm run typecheck", agent_calls[3]["prompt"])

            built = json.loads(stdout_str)
            self.assertEqual(built["branch"], "prototype/77-variants")
            self.assertTrue(built["typecheck_and_build_passed"])

    def _run_best_of_plan_with_verdict(self, judge_verdict: dict[str, Any]) -> tuple[str, str]:
        """Run best_of_plan_workflow.py with a given judge verdict and return (stdout, prompt)."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _init_temp_repo(repo, "https://github.com/acme-org/widget-api.git")
            judge_prompts: list[str] = []

            async def fake_agent(prompt: str, **kwargs: Any) -> dict[str, Any]:
                role = kwargs.get("role", "")
                if "Judge" in role:
                    judge_prompts.append(prompt)
                    return judge_verdict
                return _sample_candidate_plan(role)

            async def fake_parallel(items: list[Any], fn: Any) -> list[Any]:
                return [await fn(item) for item in items]

            stdout_str, _ = asyncio.run(
                _exec_top_level_async_script(
                    BEST_OF_PLAN_PATH,
                    {
                        "args": {"issue": 106, "repo_dir": str(repo), "model": "pro"},
                        "phase": lambda _: None,
                        "log": lambda _: None,
                        "agent": fake_agent,
                        "parallel": fake_parallel,
                    },
                )
            )
            return stdout_str, judge_prompts[0]

    def test_best_of_plan_rejects_invalid_winner_number_end_to_end(self) -> None:
        base_verdict = {
            "why_winner_won": "Best plan.",
            "hybrid_grafts_from_runners_up": [],
            "final_approved_plan_brief": "Ship it.",
            "human_questions_if_any": [],
        }
        cases: list[tuple[str, dict[str, Any], str]] = [
            ("zero", {**base_verdict, "winner_number": 0}, "0"),
            ("negative_one", {**base_verdict, "winner_number": -1}, "-1"),
            ("negative_three", {**base_verdict, "winner_number": -3}, "-3"),
            ("above_len", {**base_verdict, "winner_number": 4}, "4"),
            ("bool_true", {**base_verdict, "winner_number": True}, "True"),
            ("bool_false", {**base_verdict, "winner_number": False}, "False"),
            ("none", {**base_verdict, "winner_number": None}, "None"),
            ("float", {**base_verdict, "winner_number": 2.0}, "2.0"),
            ("numeric_str", {**base_verdict, "winner_number": "2"}, "'2'"),
            ("missing_key", {**base_verdict}, "winner_number"),
        ]
        for label, verdict, expected_token in cases:
            with self.subTest(case=label):
                with self.assertRaises(ValueError) as ctx:
                    self._run_best_of_plan_with_verdict(verdict)
                msg = str(ctx.exception)
                self.assertIn(expected_token, msg)
                self.assertIn("1..3", msg)

    def test_best_of_plan_selects_exact_first_middle_and_last_winner_end_to_end(self) -> None:
        for pos in (1, 2, 3):
            with self.subTest(winner_number=pos):
                verdict = {
                    "winner_number": pos,
                    "why_winner_won": f"Candidate {pos} was strongest.",
                    "hybrid_grafts_from_runners_up": [],
                    "final_approved_plan_brief": "Proceed.",
                    "human_questions_if_any": [],
                }
                stdout_str, judge_prompt = self._run_best_of_plan_with_verdict(verdict)
                pattern = (
                    rf"=== Candidate {pos} ===\n"
                    r"(\{.*?\})(?=\n\n=== Candidate|\n\nPick the winning candidate)"
                )
                match = re.search(pattern, judge_prompt, flags=re.DOTALL)
                self.assertIsNotNone(match, f"Candidate {pos} block missing from judge prompt")
                assert match is not None
                expected_cand = json.loads(match.group(1))
                result = json.loads(stdout_str)
                self.assertEqual(result["winning_lens"], expected_cand["lens"])

    def test_select_winner_helper_rejects_invalid_and_edge_inputs(self) -> None:
        select_winner = _load_workflow_function(BEST_OF_PLAN_PATH, "select_winner")
        indexed = [
            (0, _sample_candidate_plan("Lens A")),
            (1, _sample_candidate_plan("Lens B")),
            (2, _sample_candidate_plan("Lens C")),
        ]
        invalid_cases: list[tuple[str, dict[str, Any], str]] = [
            ("zero", {"winner_number": 0}, "0"),
            ("negative_one", {"winner_number": -1}, "-1"),
            ("negative_large", {"winner_number": -10}, "-10"),
            ("above_len", {"winner_number": 4}, "4"),
            ("bool_true", {"winner_number": True}, "True"),
            ("bool_false", {"winner_number": False}, "False"),
            ("none", {"winner_number": None}, "None"),
            ("float", {"winner_number": 2.0}, "2.0"),
            ("numeric_str", {"winner_number": "2"}, "'2'"),
            ("missing_key", {"why_winner_won": "missing"}, "winner_number"),
        ]
        for label, verdict, expected_token in invalid_cases:
            with self.subTest(case=label):
                with self.assertRaises(ValueError) as ctx:
                    select_winner(verdict, indexed)
                msg = str(ctx.exception)
                self.assertIn(expected_token, msg)
                self.assertIn("1..3", msg)

        for empty_case_label, verdict, expected_token in [
            ("empty_indexed_two", {"winner_number": 2}, "2"),
            ("empty_indexed_zero", {"winner_number": 0}, "0"),
            ("empty_indexed_missing", {}, "winner_number"),
        ]:
            with self.subTest(case=empty_case_label):
                with self.assertRaises(ValueError) as ctx:
                    select_winner(verdict, [])
                msg = str(ctx.exception)
                self.assertIn(expected_token, msg)
                self.assertIn("1..0", msg)

    def test_select_winner_helper_selects_first_middle_and_last(self) -> None:
        select_winner = _load_workflow_function(BEST_OF_PLAN_PATH, "select_winner")
        indexed = [
            (2, _sample_candidate_plan("First Shuffled")),
            (0, _sample_candidate_plan("Middle Shuffled")),
            (1, _sample_candidate_plan("Last Shuffled")),
        ]
        for pos, expected in ((1, indexed[0]), (2, indexed[1]), (3, indexed[2])):
            with self.subTest(winner_number=pos):
                self.assertEqual(select_winner({"winner_number": pos}, indexed), expected)

    def test_workflow_scripts_preserve_top_level_await(self) -> None:
        for path in (BEST_OF_PLAN_PATH, UI_VARIANTS_PATH):
            with self.subTest(script=path.name):
                source = path.read_text(encoding="utf-8")
                self.assertTrue(
                    _has_top_level_await(source),
                    f"{path.name} must retain top-level await for run_workflow",
                )
                with self.assertRaises(SyntaxError):
                    compile(source, str(path), "exec")
                compile(
                    source,
                    str(path),
                    "exec",
                    flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
                )

        # Verify the check itself catches scripts whose top-level await was removed or wrapped.
        self.assertFalse(_has_top_level_await("x = 1\nasync def main():\n    await foo()\n"))


if __name__ == "__main__":
    unittest.main()
