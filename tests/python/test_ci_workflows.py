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

"""Rules for the files under .github/workflows/.

Anyone can send a pull request, and a pull request starts these workflows. Three rules
keep that safe, and this file checks them by reading the workflow text:

1. An action is named by its full commit id, with the version in a comment. A tag can be
   moved to other code; a commit id cannot.
2. A job runs on a hosted runner that is named in plain text. No job may pick a
   self-hosted machine.
3. A checkout does not keep the job's token (`persist-credentials: false`).

The files are read as text, line by line. The project uses no packages outside the
standard library, so there is no YAML parser to lean on.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"

_USES = re.compile(r"^(?P<indent>\s*)(?P<dash>-\s+)?uses:\s*(?P<value>.*)$")
_RUNS_ON = re.compile(r"^\s*(?:-\s+)?runs-on:\s*(?P<value>.*)$")
_PINNED = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$")
_VERSION_COMMENT = re.compile(r"^v\d+(?:\.\d+){0,2}$")
# The names of the hosted runners all start with the operating system.
_HOSTED_RUNNER = re.compile(r"^(?:ubuntu|macos|windows)-[a-z0-9][a-z0-9.-]*$")
_NO_TOKEN = re.compile(r"^\s*persist-credentials:\s*false\s*$")


def _split_comment(line: str) -> tuple[str, str]:
    """The line without its comment, and the comment's text.

    Good enough for workflow files: a `#` starts a comment at the start of the line or
    after a space, unless it sits inside quotes.
    """
    quote = ""
    for at, char in enumerate(line):
        if quote:
            if char == quote:
                quote = ""
        elif char in "'\"":
            quote = char
        elif char == "#" and (at == 0 or line[at - 1] in " \t"):
            return line[:at].rstrip(), line[at + 1 :].strip()
    return line.rstrip(), ""


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        return value[1:-1]
    return value


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _step_lines(lines: list[str], at: int) -> list[str]:
    """The lines of the step that line `at` belongs to, comments removed."""
    start = at
    while start > 0 and not lines[start].lstrip().startswith("- "):
        start -= 1
    depth = _indent(lines[start])
    block = [_split_comment(lines[start])[0]]
    for line in lines[start + 1 :]:
        code = _split_comment(line)[0]
        if code.strip() and _indent(code) <= depth:
            break
        block.append(code)
    return block


def workflow_problems(text: str) -> list[str]:
    """What breaks the three rules in one workflow file, as `line N: ...` strings."""
    problems: list[str] = []
    lines = text.splitlines()
    for number, line in enumerate(lines, start=1):
        code, comment = _split_comment(line)
        if "self-hosted" in code.lower():
            problems.append(f"line {number}: names a self-hosted runner")

        runs_on = _RUNS_ON.match(code)
        if runs_on:
            runner = _unquote(runs_on.group("value"))
            if not _HOSTED_RUNNER.match(runner):
                shown = runner or "empty"
                problems.append(
                    f"line {number}: runs-on is not the plain name of a hosted runner ({shown})"
                )

        uses = _USES.match(code)
        if not uses:
            continue
        action = _unquote(uses.group("value"))
        if action.startswith("./"):
            continue
        if not _PINNED.match(action):
            problems.append(f"line {number}: {action} is not named by a full commit id")
        elif not _VERSION_COMMENT.match(comment):
            problems.append(f"line {number}: {action} has no version comment such as `# v1.2.3`")
        if action.split("@", 1)[0].lower() == "actions/checkout":
            if not any(_NO_TOKEN.match(step_line) for step_line in _step_lines(lines, number - 1)):
                problems.append(
                    f"line {number}: the checkout does not set persist-credentials: false"
                )
    return problems


_COMMIT = "0123456789abcdef0123456789abcdef01234567"
_GOOD = f"""\
name: Sample
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      # A comment that says self-hosted changes nothing.
      - uses: actions/checkout@{_COMMIT} # v4.4.0
        with:
          persist-credentials: false
      - name: Set up the language
        uses: actions/setup-python@{_COMMIT} # v5
        with:
          python-version: "3.12"
      - uses: ./.github/actions/local
      - run: echo done
"""


class WorkflowRuleTests(unittest.TestCase):
    """The checker itself, on small made-up workflows."""

    def test_a_workflow_that_keeps_the_rules_has_no_problems(self) -> None:
        self.assertEqual(workflow_problems(_GOOD), [])

    def test_an_action_named_by_tag_is_a_problem(self) -> None:
        text = _GOOD.replace(f"actions/setup-python@{_COMMIT} # v5", "actions/setup-python@v5")
        self.assertEqual(
            workflow_problems(text),
            ["line 13: actions/setup-python@v5 is not named by a full commit id"],
        )

    def test_a_short_commit_id_or_a_branch_is_a_problem(self) -> None:
        for ref in (_COMMIT[:12], "main", _COMMIT.upper()):
            text = _GOOD.replace(f"actions/setup-python@{_COMMIT}", f"actions/setup-python@{ref}")
            self.assertEqual(len(workflow_problems(text)), 1, ref)

    def test_a_commit_id_with_no_version_comment_is_a_problem(self) -> None:
        for comment in ("", " # the newest", " # 5"):
            text = _GOOD.replace(
                f"actions/setup-python@{_COMMIT} # v5", f"actions/setup-python@{_COMMIT}{comment}"
            )
            problems = workflow_problems(text)
            self.assertEqual(len(problems), 1, comment)
            self.assertIn("no version comment", problems[0])

    def test_a_self_hosted_runner_is_a_problem(self) -> None:
        for runner in ("self-hosted", "[self-hosted, linux]"):
            problems = workflow_problems(
                _GOOD.replace("runs-on: ubuntu-latest", f"runs-on: {runner}")
            )
            self.assertTrue(any("self-hosted" in p for p in problems), runner)

    def test_a_runner_picked_by_an_expression_is_a_problem(self) -> None:
        expression = (
            "${{ github.server_url == 'https://github.com' && 'ubuntu-latest' || 'self-hosted' }}"
        )
        problems = workflow_problems(
            _GOOD.replace("runs-on: ubuntu-latest", f"runs-on: {expression}")
        )
        self.assertEqual(len(problems), 2)
        self.assertIn("names a self-hosted runner", problems[0])
        self.assertIn("not the plain name of a hosted runner", problems[1])

        hidden = workflow_problems(
            _GOOD.replace("runs-on: ubuntu-latest", "runs-on: ${{ vars.RUNNER }}")
        )
        self.assertEqual(len(hidden), 1)
        self.assertIn("not the plain name of a hosted runner", hidden[0])

    def test_a_runner_label_of_our_own_is_a_problem(self) -> None:
        for runner in ("linux-arm-custom", "SELF-HOSTED", "[ubuntu-latest]", ""):
            text = _GOOD.replace("runs-on: ubuntu-latest", f"runs-on: {runner}")
            problems = workflow_problems(text)
            self.assertTrue(any("hosted runner" in p for p in problems), runner)
        for runner in ("ubuntu-24.04", "macos-latest", "windows-2025"):
            text = _GOOD.replace("runs-on: ubuntu-latest", f"runs-on: {runner}")
            self.assertEqual(workflow_problems(text), [], runner)

    def test_the_checkout_rule_does_not_depend_on_letter_case(self) -> None:
        kept = _GOOD.replace("        with:\n          persist-credentials: false\n", "", 1)
        kept = kept.replace("actions/checkout@", "Actions/Checkout@")
        self.assertEqual(
            workflow_problems(kept),
            ["line 9: the checkout does not set persist-credentials: false"],
        )

    def test_a_checkout_that_keeps_its_token_is_a_problem(self) -> None:
        kept = _GOOD.replace("        with:\n          persist-credentials: false\n", "", 1)
        self.assertEqual(
            workflow_problems(kept),
            ["line 9: the checkout does not set persist-credentials: false"],
        )
        for value in ("true", "'true'", "# false"):
            text = _GOOD.replace("persist-credentials: false", f"persist-credentials: {value}")
            self.assertEqual(len(workflow_problems(text)), 1, value)

    def test_the_setting_on_another_step_does_not_count_for_the_checkout(self) -> None:
        text = _GOOD.replace(
            "        with:\n          persist-credentials: false\n", "", 1
        ).replace(
            '          python-version: "3.12"\n',
            '          python-version: "3.12"\n          persist-credentials: false\n',
        )
        self.assertEqual(
            workflow_problems(text),
            ["line 9: the checkout does not set persist-credentials: false"],
        )

    def test_a_checkout_in_a_named_step_is_checked_too(self) -> None:
        text = _GOOD.replace(
            f"      - uses: actions/checkout@{_COMMIT} # v4.4.0\n        with:\n"
            "          persist-credentials: false\n",
            f"      - name: Get the code\n        uses: actions/checkout@{_COMMIT} # v4.4.0\n",
        )
        self.assertEqual(
            workflow_problems(text),
            ["line 10: the checkout does not set persist-credentials: false"],
        )


class RepositoryWorkflowTests(unittest.TestCase):
    """The rules, on this repository's own workflow files."""

    def test_there_are_workflow_files_to_check(self) -> None:
        names = sorted(path.name for path in WORKFLOWS_DIR.glob("*.y*ml"))
        self.assertIn("ci.yml", names)
        self.assertIn("pr-issue-link.yml", names)

    def test_every_workflow_keeps_the_rules(self) -> None:
        found: list[str] = []
        for path in sorted(WORKFLOWS_DIR.glob("*.y*ml")):
            for problem in workflow_problems(path.read_text(encoding="utf-8")):
                found.append(f"{path.relative_to(REPO_ROOT)}, {problem}")
        self.assertEqual(found, [])

    def test_the_ci_job_sets_up_its_runtimes_every_time(self) -> None:
        text = (WORKFLOWS_DIR / "ci.yml").read_text(encoding="utf-8")
        lines = text.splitlines()
        checked = 0
        for number, line in enumerate(lines):
            code = _split_comment(line)[0]
            uses = _USES.match(code)
            if not uses or "/setup-" not in uses.group("value"):
                continue
            checked += 1
            step = _step_lines(lines, number)
            self.assertFalse(
                any(re.match(r"^\s*(?:-\s+)?if:", step_line) for step_line in step),
                f"line {number + 1}: a setup step is skipped under some condition",
            )
        self.assertEqual(
            checked,
            6,
            "expected Python, Node, and Go setup steps in both verify and verify-macos",
        )
        self.assertNotIn("preinstalled", text.lower())

    def test_the_jobs_keep_the_names_the_rule_on_main_asks_for(self) -> None:
        # The rule that protects main names its two required checks by job id.
        ci = (WORKFLOWS_DIR / "ci.yml").read_text(encoding="utf-8")
        linked = (WORKFLOWS_DIR / "pr-issue-link.yml").read_text(encoding="utf-8")
        self.assertRegex(ci, r"(?m)^  verify:\s*$")
        self.assertRegex(ci, r"(?m)^  verify-macos:\s*$")
        self.assertRegex(linked, r"(?m)^  linked-issue:\s*$")

    def test_ci_includes_verify_macos_job_with_expected_checks(self) -> None:
        ci = (WORKFLOWS_DIR / "ci.yml").read_text(encoding="utf-8")
        verify_match = re.search(r"(?m)^  verify:\n(?P<body>(?:    .*\n|\s*\n)*)", ci)
        self.assertIsNotNone(verify_match, "expected verify job in .github/workflows/ci.yml")
        verify_body = verify_match.group("body")
        self.assertRegex(verify_body, r"(?m)^    runs-on:\s*ubuntu-latest\s*$")
        self.assertIn(
            "TZ=UTC node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs", verify_body
        )
        self.assertIn(
            "TZ=America/Los_Angeles node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs",
            verify_body,
        )
        self.assertIn(
            "TZ=Asia/Tokyo node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs",
            verify_body,
        )
        self.assertIn("npm --prefix sidecars/guided-review/frontend ci", verify_body)
        self.assertIn("(cd sidecars/guided-review && ./scripts/check.sh)", verify_body)

        match = re.search(r"(?m)^  verify-macos:\n(?P<body>(?:    .*\n|\s*\n)*)", ci)
        self.assertIsNotNone(match, "expected verify-macos job in .github/workflows/ci.yml")
        body = match.group("body")
        self.assertRegex(body, r"(?m)^    runs-on:\s*macos-latest\s*$")
        self.assertIn("persist-credentials: false", body)
        self.assertIn('python-version: "3.12"', body)
        self.assertIn('node-version: "22"', body)
        self.assertIn("scripts/oss_hygiene.py", body)
        self.assertIn("scripts/checkout_guard.py snapshot", body)
        self.assertIn("python3 -m unittest discover -s tests/python -p 'test_*.py' -v", body)
        self.assertIn("node --check sidecars/board/main.mjs", body)
        self.assertIn("TZ=UTC node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs", body)
        self.assertIn("scripts/checkout_guard.py compare", body)
        self.assertNotIn("TZ=America/Los_Angeles", body)
        self.assertNotIn("TZ=Asia/Tokyo", body)

        verify_uses = re.findall(
            r"uses:\s*([A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40})", verify_body
        )
        macos_uses = re.findall(r"uses:\s*([A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40})", body)
        self.assertEqual(macos_uses, verify_uses)


if __name__ == "__main__":
    unittest.main()
