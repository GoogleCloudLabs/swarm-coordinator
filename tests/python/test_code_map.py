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

"""Tests for docs/code-map.md completeness, symbol validity, and no line numbers."""

from __future__ import annotations

import argparse
import ast
import re
import tempfile
import unittest
from pathlib import Path

from _support import REPO_ROOT, load_cli

LINE_NUMBER_PATTERNS = (
    re.compile(r"(?i)\blines?\s+\d+\b"),
    re.compile(r"(?<![A-Za-z0-9_])#L\d+\b"),
    re.compile(r"\bL\d+(?:-L?\d+)?\b"),
    re.compile(r"[A-Za-z0-9_./-]+\.(?:py|mjs|js|md):\d+\b"),
)

FILE_HEADING_RE = re.compile(r"^##\s+`([^`]+)`\s*$")
AREA_HEADING_RE = re.compile(r"^###\s+(.+?)\s*$")
BACKTICK_RE = re.compile(r"`([^`]+)`")
JS_FUNC_RE = re.compile(
    r"^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(",
    re.MULTILINE,
)


def _discover_cli_commands() -> set[str]:
    cli = load_cli()
    parser = cli.build_parser()
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            return set(action.choices.keys())
    raise AssertionError("No subparsers action found in coord_cli.build_parser()")


def _python_functions_with_order(path: Path) -> dict[str, int]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    funcs: dict[str, int] = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            funcs.setdefault(node.name, node.lineno)
    return funcs


def _js_functions_with_order(path: Path) -> dict[str, int]:
    text = path.read_text(encoding="utf-8")
    funcs: dict[str, int] = {}
    for match in JS_FUNC_RE.finditer(text):
        funcs.setdefault(match.group(1), match.start())
    return funcs


def _extract_functions(path: Path) -> dict[str, int]:
    if path.suffix == ".py":
        return _python_functions_with_order(path)
    if path.suffix in {".mjs", ".js"}:
        return _js_functions_with_order(path)
    raise ValueError(f"Unsupported target file extension: {path}")


def extract_markdown_section(markdown: str, heading: str) -> str:
    """Return the body of a top-level '## <heading>' section, or '' if absent."""
    lines = markdown.splitlines()
    target = f"## {heading}"
    in_section = False
    collected: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped == target:
            in_section = True
            continue
        if in_section and stripped.startswith("## "):
            break
        if in_section:
            collected.append(line)
    return "\n".join(collected)


def validate_code_map(map_text: str, repo_root: Path, cli_commands: set[str]) -> list[str]:
    """Validate code-map Markdown text against files, symbols, and CLI commands."""
    errors: list[str] = []

    for pat in LINE_NUMBER_PATTERNS:
        match = pat.search(map_text)
        if match:
            errors.append(f"Map must not contain line numbers (found {match.group(0)!r})")

    sections: dict[str, list[dict[str, object]]] = {}
    current_file: str | None = None
    current_area: dict[str, object] | None = None

    for raw_line in map_text.splitlines():
        line = raw_line.strip()
        file_match = FILE_HEADING_RE.match(line)
        if file_match:
            current_file = file_match.group(1)
            sections.setdefault(current_file, [])
            current_area = None
            continue

        area_match = AREA_HEADING_RE.match(line)
        if area_match and current_file is not None:
            current_area = {
                "title": area_match.group(1),
                "summary": "",
                "starts_at": None,
                "tests": [],
                "commands": [],
            }
            sections[current_file].append(current_area)
            continue

        if current_area is None or not line:
            continue

        if line.startswith("- Starts at:"):
            names = BACKTICK_RE.findall(line)
            current_area["starts_at"] = names[0] if names else None
        elif line.startswith("- Tests:"):
            current_area["tests"] = BACKTICK_RE.findall(line)
        elif line.startswith("- Commands:"):
            cmds = BACKTICK_RE.findall(line)
            current_area["commands"] = cmds
        elif not line.startswith("-") and not current_area["summary"]:
            current_area["summary"] = line

    required_targets = (
        "skills/coordinator/scripts/coord_cli.py",
        "sidecars/board/main.mjs",
    )
    for req in required_targets:
        if req not in sections:
            errors.append(f"Missing section for {req}")

    covered_commands: set[str] = set()
    for rel_file, areas in sections.items():
        target_path = repo_root / rel_file
        if not target_path.is_file():
            errors.append(f"Missing target file: {rel_file}")
            continue
        if not areas:
            errors.append(f"No areas listed under {rel_file}")
            continue

        func_positions = _extract_functions(target_path)
        prev_pos = -1
        for area in areas:
            title = str(area["title"])
            if not area["summary"]:
                errors.append(f"Area {title!r} in {rel_file} is missing a one-line summary")

            starts_at = area["starts_at"]
            if not isinstance(starts_at, str) or not starts_at:
                errors.append(f"Area {title!r} in {rel_file} is missing '- Starts at: `<fn>`'")
            elif starts_at not in func_positions:
                errors.append(f"Function {starts_at!r} in area {title!r} not found in {rel_file}")
            else:
                pos = func_positions[starts_at]
                if pos < prev_pos:
                    errors.append(
                        f"Area {title!r} ({starts_at}) appears out of file order in {rel_file}"
                    )
                prev_pos = pos

            tests = area["tests"]
            if not isinstance(tests, list) or not tests:
                errors.append(f"Area {title!r} in {rel_file} is missing '- Tests: `<path>`'")
            else:
                for test_rel in tests:
                    if not (repo_root / str(test_rel)).is_file():
                        errors.append(f"Missing test file {test_rel!r} in area {title!r}")

            if rel_file == "skills/coordinator/scripts/coord_cli.py" or rel_file.startswith(
                "skills/coordinator/scripts/coord_lib/"
            ):
                for cmd in area["commands"]:
                    covered_commands.add(str(cmd))

    missing_cmds = sorted(cli_commands - covered_commands)
    if missing_cmds:
        errors.append(f"Uncovered CLI commands: {', '.join(missing_cmds)}")

    unknown_cmds = sorted(covered_commands - cli_commands)
    if unknown_cmds:
        errors.append(f"Unknown CLI commands in map: {', '.join(unknown_cmds)}")

    return errors


class SyntheticCodeMapTests(unittest.TestCase):
    def _build_fixture_repo(self, root: Path) -> None:
        cli = root / "skills" / "coordinator" / "scripts" / "coord_cli.py"
        cli.parent.mkdir(parents=True, exist_ok=True)
        cli.write_text(
            "def cmd_alpha():\n    pass\n\ndef cmd_beta():\n    pass\n",
            encoding="utf-8",
        )
        board = root / "sidecars" / "board" / "main.mjs"
        board.parent.mkdir(parents=True, exist_ok=True)
        board.write_text(
            "export function startBoard() {}\n",
            encoding="utf-8",
        )
        py_test = root / "tests" / "python" / "test_alpha.py"
        py_test.parent.mkdir(parents=True, exist_ok=True)
        py_test.write_text("# test\n", encoding="utf-8")
        js_test = root / "tests" / "node" / "board.test.mjs"
        js_test.parent.mkdir(parents=True, exist_ok=True)
        js_test.write_text("// test\n", encoding="utf-8")

    @staticmethod
    def _valid_map() -> str:
        return (
            "# Code Map\n\n"
            "## `skills/coordinator/scripts/coord_cli.py`\n\n"
            "### Alpha Area\n\n"
            "Handles alpha and beta commands.\n\n"
            "- Starts at: `cmd_alpha`\n"
            "- Commands: `alpha`, `beta`\n"
            "- Tests: `tests/python/test_alpha.py`\n\n"
            "## `sidecars/board/main.mjs`\n\n"
            "### Board Startup\n\n"
            "Starts the board HTTP server.\n\n"
            "- Starts at: `startBoard`\n"
            "- Tests: `tests/node/board.test.mjs`\n"
        )

    def test_valid_synthetic_map_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            errors = validate_code_map(self._valid_map(), root, {"alpha", "beta"})
            self.assertEqual(errors, [])

    def test_fails_when_empty_map_is_given(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            errors = validate_code_map("", root, {"alpha", "beta"})
            self.assertGreaterEqual(len(errors), 3, errors)

    def test_fails_when_required_target_section_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            no_cli = "\n".join(self._valid_map().splitlines()[11:])
            errors_no_cli = validate_code_map(no_cli, root, {"alpha", "beta"})
            self.assertTrue(
                any("skills/coordinator/scripts/coord_cli.py" in e for e in errors_no_cli),
                errors_no_cli,
            )
            no_mjs = "\n".join(self._valid_map().splitlines()[:11])
            errors_no_mjs = validate_code_map(no_mjs, root, {"alpha", "beta"})
            self.assertTrue(
                any("sidecars/board/main.mjs" in e for e in errors_no_mjs),
                errors_no_mjs,
            )

    def test_fails_when_cited_python_or_js_function_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            bad_py = self._valid_map().replace("`cmd_alpha`", "`cmd_deleted`")
            errors_py = validate_code_map(bad_py, root, {"alpha", "beta"})
            self.assertTrue(any("cmd_deleted" in err for err in errors_py), errors_py)

            bad_js = self._valid_map().replace("`startBoard`", "`missingJsFn`")
            errors_js = validate_code_map(bad_js, root, {"alpha", "beta"})
            self.assertTrue(any("missingJsFn" in err for err in errors_js), errors_js)

    def test_fails_when_target_or_test_file_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            bad_test = self._valid_map().replace(
                "tests/python/test_alpha.py", "tests/python/test_gone.py"
            )
            errors_test = validate_code_map(bad_test, root, {"alpha", "beta"})
            self.assertTrue(any("test_gone.py" in err for err in errors_test), errors_test)

            bad_target = self._valid_map() + (
                "\n## `sidecars/board/gone.mjs`\n\n"
                "### Missing File\n\n"
                "Summary.\n\n"
                "- Starts at: `foo`\n"
                "- Tests: `tests/node/board.test.mjs`\n"
            )
            errors_target = validate_code_map(bad_target, root, {"alpha", "beta"})
            self.assertTrue(
                any("sidecars/board/gone.mjs" in err for err in errors_target),
                errors_target,
            )

    def test_fails_when_area_is_missing_summary_starts_at_or_tests(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)

            no_summary = self._valid_map().replace("Handles alpha and beta commands.\n\n", "")
            self.assertTrue(
                any(
                    "one-line summary" in e
                    for e in validate_code_map(no_summary, root, {"alpha", "beta"})
                )
            )

            no_start = self._valid_map().replace("- Starts at: `cmd_alpha`\n", "")
            self.assertTrue(
                any("Starts at" in e for e in validate_code_map(no_start, root, {"alpha", "beta"}))
            )

            no_tests = self._valid_map().replace("- Tests: `tests/python/test_alpha.py`\n", "")
            self.assertTrue(
                any("Tests" in e for e in validate_code_map(no_tests, root, {"alpha", "beta"}))
            )

    def test_fails_when_cli_command_is_uncovered(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            bad = self._valid_map().replace("`alpha`, `beta`", "`alpha`")
            errors = validate_code_map(bad, root, {"alpha", "beta"})
            self.assertTrue(any("beta" in err for err in errors), errors)

    def test_fails_when_map_contains_line_numbers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._build_fixture_repo(root)
            bad = self._valid_map().replace(
                "Starts the board HTTP server.",
                "Starts the board HTTP server at line 1.",
            )
            errors = validate_code_map(bad, root, {"alpha", "beta"})
            self.assertTrue(any("line numbers" in err for err in errors), errors)

    def test_readme_layout_section_extraction_rejects_link_outside_layout(self) -> None:
        readme_elsewhere = (
            "## What It Does\n\nSee [code map](docs/code-map.md).\n\n"
            "## Repository Layout\n\n```\nREADME.md\n```\n"
        )
        section = extract_markdown_section(readme_elsewhere, "Repository Layout")
        self.assertNotIn("docs/code-map.md", section)


class RepoCodeMapTests(unittest.TestCase):
    def test_code_map_exists_and_matches_source_and_parser(self) -> None:
        code_map_path = REPO_ROOT / "docs" / "code-map.md"
        self.assertTrue(code_map_path.is_file(), "Missing docs/code-map.md")
        map_text = code_map_path.read_text(encoding="utf-8")
        commands = _discover_cli_commands()
        self.assertGreater(len(commands), 0)
        errors = validate_code_map(map_text, REPO_ROOT, commands)
        self.assertEqual(errors, [], "\n".join(errors))

    def test_contributing_and_readme_layout_link_to_code_map(self) -> None:
        contributing = (REPO_ROOT / "CONTRIBUTING.md").read_text(encoding="utf-8")
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        link_re = re.compile(r"\[[^\]]+\]\(docs/code-map\.md\)")
        self.assertRegex(contributing, link_re)

        layout_section = extract_markdown_section(readme, "Repository Layout")
        self.assertTrue(layout_section, "Missing '## Repository Layout' section in README.md")
        self.assertIn("docs/code-map.md", layout_section)
        self.assertRegex(layout_section, link_re)
