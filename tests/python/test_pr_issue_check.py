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

"""The pull request check: a pull request must link an issue that is marked ready.

`scripts/pr_issue_check.py` reads the text and the labels of a pull request, and the labels
of the issues it links. It never looks at the code the pull request brings.
"""

from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import REPO_ROOT

SCRIPT = REPO_ROOT / "scripts" / "pr_issue_check.py"
WORKFLOW = REPO_ROOT / ".github" / "workflows" / "pr-issue-link.yml"
REPO = "acme-org/widget-api"


def load() -> object:
    spec = importlib.util.spec_from_file_location("pr_issue_check_under_test", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class LinkedIssuesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.check = load()

    def numbers(self, body: str | None) -> list[int]:
        return self.check.linked_issue_numbers(body, REPO)

    def test_closing_words_with_a_number_link_an_issue(self) -> None:
        for body, want in (
            ("Closes #12", [12]),
            ("closes #12.", [12]),
            ("Fixes #7 and resolves #9", [7, 9]),
            ("Fixed #3\nResolved: #4\nClose #5", [3, 4, 5]),
            ("Closes #12, closes #12", [12]),
            (f"Closes {REPO}#31", [31]),
            (f"Fixes https://github.com/{REPO}/issues/44", [44]),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), want)

    def test_text_that_links_nothing(self) -> None:
        for body in (
            None,
            "",
            "Closes #N",
            "See #12 for background",
            "This encloses #12 widgets",
            "Closes other-org/other-repo#12",
            "Fixes https://github.com/other-org/other-repo/issues/12",
            "<!-- Closes #12 -->",
            "<!--\nCloses #12\n-->\nNo issue.",
            "Closes #0",
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), [])

    def test_text_shown_as_code_links_nothing(self) -> None:
        # The code host does not link a closing word inside code, so the check must not.
        for body in (
            "`Closes #12`",
            "Rejects ``Closes #12`` in examples",
            "```\nCloses #12\n```",
            "```text\nCloses #12\n```\nNo issue.",
            "~~~\nCloses #12\n~~~",
            "```\nCloses #12",
            "Closes<!-- -->#12",
            "Closes:#12",
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), [])

    def test_code_and_comment_marks_do_not_hide_a_real_link(self) -> None:
        for body, want in (
            ("Strips an open `<!--` mark.\n\nCloses #12", [12]),
            ("Closes #12\n\nRejects `Closes #999` in examples", [12]),
            ("Closes #12\n<!-->\nCloses #99", [12, 99]),
            ("<!--->Closes #12", [12]),
            ("A lone ` backtick.\nCloses #12", [12]),
            ("```\ncode\n```\nCloses #12", [12]),
            ("Closes #12\n\n<!--\nReplace N.\n-->\n", [12]),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), want)

    def test_code_spans_stay_inside_their_paragraph(self) -> None:
        # A lone backtick must not pair with one in a later paragraph or inside a comment.
        template = (REPO_ROOT / ".github" / "pull_request_template.md").read_text(encoding="utf-8")
        for body, want in (
            ("Fixed ` char.\n\n`Closes #12`", []),
            ("Fixed ` char.\n<!-- ` Closes #12 -->", []),
            ("Fixed ` char.\n\nCloses #12\n\n- [ ] I ran `./scripts/check.sh`", [12]),
            (template.replace("#N", "#12", 1), [12]),
            ("Fixed ` char.\n\n" + template.replace("#N", "#12", 1), [12]),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), want)

    def test_comments_and_code_blocks_are_read_as_the_code_host_reads_them(self) -> None:
        for body, want in (
            ("Closes #1<!-- -->2", [1]),
            ("Clo<!-- -->ses #12", []),
            ("<!--\n```\n-->\nCloses #12", [12]),
            ("Fix a<!--b.\n\nCloses #12", [12]),
            ("Fix a<!--b. Closes #12", [12]),
            ("> ~~~\n> Closes #12\n> ~~~", []),
            ("> Closes #12", [12]),
            ("    Closes #12", []),
            ("Text.\n\n\tCloses #12\n\nMore.", []),
            ("- item\n\n    Closes #12", [12]),
            ("Closes #12\r\n\r\n```\r\nCloses #13\r\n```\r\n", [12]),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), want)

    def test_a_quoted_block_ends_where_the_quote_ends(self) -> None:
        for body, want in (
            ("```markdown\n> ```\n> example\n```\n\nCloses #12", [12]),
            ("> ```\n> log snippet\n\nCloses #12", [12]),
            ("> <!--\n> note\n\nCloses #12", [12]),
            ("> ```\n> Closes #12\n> ```\n\nCloses #13", [13]),
            ("> > ```\n> > Closes #12\n> Closes #13", [13]),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.numbers(body), want)

    def test_an_issue_with_no_known_state_is_not_ready(self) -> None:
        ok, _ = self.check.evaluate(
            [], [12], {12: {"labels": ["ready-for-agent"], "is_pull_request": False}}
        )
        self.assertFalse(ok)

    def test_many_backticks_and_comment_marks_are_handled(self) -> None:
        self.assertEqual(self.numbers("` `` " * 20_000 + "\nCloses #8"), [8])
        self.assertEqual(self.numbers("<!--> " * 20_000 + "\nCloses #8"), [8])
        self.assertEqual(self.numbers("x <!-- " * 20_000 + "\n\nCloses #8"), [8])
        self.assertEqual(self.numbers("x ` <!--> " * 20_000 + "\n\nCloses #8"), [8])

    def test_a_very_long_body_is_handled(self) -> None:
        self.assertEqual(self.numbers("x" * 200_000 + "\nCloses #8"), [8])


class VerdictTests(unittest.TestCase):
    def setUp(self) -> None:
        self.check = load()

    def verdict(self, pr_labels, linked, issues):
        return self.check.evaluate(pr_labels, linked, issues)

    def test_a_linked_issue_that_is_ready_passes(self) -> None:
        for label in ("ready-for-agent", "ready-for-human"):
            ok, why = self.verdict(
                [],
                [12],
                {12: {"labels": ["bug", label], "is_pull_request": False, "state": "open"}},
            )
            self.assertTrue(ok, why)

    def test_no_linked_issue_fails_and_says_what_to_do(self) -> None:
        ok, why = self.verdict(["bug"], [], {})
        self.assertFalse(ok)
        self.assertIn("Closes #", why)
        self.assertIn("no-issue-needed", why)

    def test_a_linked_issue_that_is_not_ready_fails(self) -> None:
        ok, why = self.verdict(
            [], [12], {12: {"labels": ["needs-triage"], "is_pull_request": False, "state": "open"}}
        )
        self.assertFalse(ok)
        self.assertIn("#12", why)
        self.assertIn("ready-for-agent", why)

    def test_every_linked_issue_must_be_ready(self) -> None:
        issues = {
            12: {"labels": ["ready-for-agent"], "is_pull_request": False, "state": "open"},
            13: {"labels": ["needs-info"], "is_pull_request": False, "state": "open"},
        }
        ok, why = self.verdict([], [12, 13], issues)
        self.assertFalse(ok)
        self.assertIn("#13", why)
        self.assertNotIn("#12", why)

    def test_a_linked_issue_that_is_closed_fails(self) -> None:
        # Labels stay on a closed issue. An old ready issue must not pass a new pull request.
        issue = {"labels": ["ready-for-agent"], "is_pull_request": False, "state": "closed"}
        ok, why = self.verdict([], [12], {12: issue})
        self.assertFalse(ok)
        self.assertIn("#12", why)
        self.assertIn("closed", why)
        ok, why = self.verdict([], [12], {12: {**issue, "state": "open"}})
        self.assertTrue(ok, why)

    def test_the_no_issue_needed_label_passes_without_an_issue(self) -> None:
        ok, _ = self.verdict(["no-issue-needed"], [], {})
        self.assertTrue(ok)
        ok, _ = self.verdict(
            ["No-Issue-Needed"],
            [12],
            {12: {"labels": [], "is_pull_request": False, "state": "open"}},
        )
        self.assertTrue(ok)

    def test_a_link_to_another_pull_request_or_a_missing_issue_fails(self) -> None:
        ok, why = self.verdict(
            [],
            [12],
            {12: {"labels": ["ready-for-agent"], "is_pull_request": True, "state": "open"}},
        )
        self.assertFalse(ok)
        self.assertIn("pull request", why)
        ok, why = self.verdict([], [12], {12: None})
        self.assertFalse(ok)
        self.assertIn("could not be read", why)


class FetchTests(unittest.TestCase):
    """What is read from the code host's answer, with the network call replaced."""

    def setUp(self) -> None:
        self.check = load()

    def fetch(self, answer: object):
        reply = mock.MagicMock()
        reply.__enter__.return_value.read.return_value = json.dumps(answer).encode("utf-8")
        with mock.patch.object(self.check.urllib.request, "urlopen", return_value=reply) as call:
            got = self.check.fetch_issue(REPO, 12, "t", "https://api.example.test")
        self.url = call.call_args[0][0].full_url if call.called else None
        return got

    def test_labels_state_and_kind_are_read(self) -> None:
        got = self.fetch({"state": "open", "labels": [{"name": "ready-for-agent"}, "bug"]})
        self.assertEqual(
            got, {"labels": ["ready-for-agent", "bug"], "is_pull_request": False, "state": "open"}
        )
        self.assertEqual(self.url, f"https://api.example.test/repos/{REPO}/issues/12")
        got = self.fetch({"state": "closed", "labels": [], "pull_request": {}})
        self.assertEqual(got, {"labels": [], "is_pull_request": True, "state": "closed"})

    def test_an_answer_that_is_not_an_issue_reads_as_nothing(self) -> None:
        self.assertIsNone(self.fetch(["not", "an", "issue"]))
        self.assertIsNone(self.check.fetch_issue("not a repo", 12, "t", "https://api.example.test"))
        self.assertIsNone(self.check.fetch_issue(REPO, 12, "t", "http://api.example.test"))


class RunTests(unittest.TestCase):
    """The whole script, with the event file a workflow run gets and no network."""

    def setUp(self) -> None:
        self.check = load()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.event = Path(tmp.name) / "event.json"

    def run_with(self, body, labels, issues) -> tuple[int, str]:
        self.event.write_text(
            json.dumps({"pull_request": {"body": body, "labels": [{"name": n} for n in labels]}}),
            encoding="utf-8",
        )
        asked: list[int] = []

        def fake_fetch(repo: str, number: int, token: str, api_url: str):
            asked.append(number)
            return issues.get(number)

        env = {"GITHUB_EVENT_PATH": str(self.event), "GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t"}
        lines: list[str] = []
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(self.check, "fetch_issue", fake_fetch),
        ):
            code = self.check.main(out=lines.append)
        self.asked = asked
        return code, "\n".join(lines)

    def test_passes_and_fails_end_to_end(self) -> None:
        ready = {12: {"labels": ["ready-for-agent"], "is_pull_request": False, "state": "open"}}
        code, out = self.run_with("Closes #12", [], ready)
        self.assertEqual(code, 0, out)
        code, out = self.run_with("No issue here", [], ready)
        self.assertEqual(code, 1)
        code, out = self.run_with(None, ["no-issue-needed"], {})
        self.assertEqual(code, 0, out)
        self.assertEqual(self.asked, [], "no issue is read when the label says none is needed")

    def test_text_from_the_pull_request_is_never_printed(self) -> None:
        # A line that starts with two colons is a command to the runner.
        nasty = "::set-env name=X::1\n::error::boom\nCloses #12"
        code, out = self.run_with(
            nasty, [], {12: {"labels": [], "is_pull_request": False, "state": "open"}}
        )
        self.assertEqual(code, 1)
        self.assertNotIn("set-env", out)
        self.assertNotIn("boom", out)

    def test_a_missing_or_broken_event_file_is_a_failure_not_a_pass(self) -> None:
        with mock.patch.dict(
            os.environ, {"GITHUB_EVENT_PATH": str(self.event) + ".none", "GITHUB_REPOSITORY": REPO}
        ):
            self.assertEqual(self.check.main(out=lambda _line: None), 2)
        self.event.write_text("{not json", encoding="utf-8")
        with mock.patch.dict(
            os.environ, {"GITHUB_EVENT_PATH": str(self.event), "GITHUB_REPOSITORY": REPO}
        ):
            self.assertEqual(self.check.main(out=lambda _line: None), 2)

    def test_at_most_a_few_issues_are_read(self) -> None:
        body = " ".join(f"Closes #{n}" for n in range(1, 60))
        code, out = self.run_with(body, [], {})
        self.assertEqual(code, 1)
        self.assertLessEqual(len(self.asked), self.check.MAX_LINKED_ISSUES)

    def test_exempt_dependency_bot_passes_without_linked_issue(self) -> None:
        self.event.write_text(
            json.dumps(
                {
                    "pull_request": {
                        "body": "Bumps vitest from 3.1.0 to 3.2.0.",
                        "labels": [],
                        "user": {"login": "dependabot[bot]"},
                    }
                }
            ),
            encoding="utf-8",
        )
        asked: list[int] = []
        env = {"GITHUB_EVENT_PATH": str(self.event), "GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t"}
        lines: list[str] = []
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(self.check, "fetch_issue", lambda *a: asked.append(a[1])),
        ):
            code = self.check.main(out=lines.append)
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertEqual(asked, [])


class WorkflowTests(unittest.TestCase):
    """The workflow must not check out or run the code a pull request brings."""

    def setUp(self) -> None:
        self.text = WORKFLOW.read_text(encoding="utf-8")

    def test_it_runs_on_the_pull_request_event_with_a_read_only_token(self) -> None:
        self.assertIn("pull_request:", self.text)
        self.assertNotIn("pull_request_target", self.text)
        self.assertNotIn(": write", self.text)
        for line in ("contents: read", "issues: read", "pull-requests: read"):
            self.assertIn(line, self.text)

    def test_it_checks_open_pull_requests_only(self) -> None:
        # Merging closes the linked issue; an edit to the merged text must not fail then.
        self.assertIn("github.event.pull_request.state == 'open'", self.text)

    def test_it_checks_out_the_base_commit_only(self) -> None:
        self.assertIn("ref: ${{ github.event.pull_request.base.sha }}", self.text)
        self.assertIn("persist-credentials: false", self.text)
        self.assertNotIn("head.sha", self.text)
        self.assertNotIn("head.ref", self.text)
        self.assertNotIn("github.event.pull_request.body", self.text)
        self.assertNotIn("github.event.pull_request.title", self.text)

    def test_it_uses_only_actions_from_the_code_host_itself(self) -> None:
        used = [
            line.split("uses:")[1].strip() for line in self.text.splitlines() if "uses:" in line
        ]
        self.assertTrue(used)
        for action in used:
            self.assertTrue(action.startswith("actions/"), action)


if __name__ == "__main__":
    unittest.main()
