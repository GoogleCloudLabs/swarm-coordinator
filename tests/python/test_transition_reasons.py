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

"""Change-request records carry a cause and the finding; escapes carry an optional cause.

A change-request event (a test review or an adversarial review that asks for changes, or
a bounce after Ready) is only useful later when it says why: which cause, and what was
found, in a sentence. "Round 1" says neither.
"""

from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

REPO_ROOT = Path(__file__).resolve().parents[2]
ROLE_DIR = REPO_ROOT / "skills" / "coordinator" / "references"
FINDING = "The retry loop drops the last item when the queue is full."
# The same kind of sentence in a script with capitals of its own and in one without spaces.
CYRILLIC_FINDING = (
    "\u0426\u0438\u043a\u043b \u043f\u043e\u0432\u0442\u043e\u0440\u0430 "
    "\u0442\u0435\u0440\u044f\u0435\u0442 \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0439 "
    "\u044d\u043b\u0435\u043c\u0435\u043d\u0442"
)
UNSPACED_FINDING = (
    "\u91cd\u8bd5\u5faa\u73af\u5728\u961f\u5217\u6ee1\u65f6\u4e22\u5931\u6700\u540e\u4e00\u9879"
)


class TransitionReasonTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo)
        self.log = self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"

    def transition(self, event: str, *extra: str) -> tuple[int, str, str]:
        argv = ["--repo-dir", str(self.repo), "transition", "--issue", "7", "--event", event]
        return run_cli(self.cli, [*argv, *extra, "--json"])

    def rows(self) -> list[dict[str, Any]]:
        if not self.log.is_file():
            return []
        return [
            json.loads(ln) for ln in self.log.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]

    def test_a_change_request_needs_a_cause_and_the_finding(self) -> None:
        for event in ("ADV_CHANGES_NEEDED", "TESTS_CHANGES_NEEDED", "BOUNCE"):
            round_flags = () if event == "BOUNCE" else ("--round", "1")
            code, _, err = self.transition(event, *round_flags, "--reason", FINDING)
            self.assertNotEqual(code, 0, event)
            self.assertIn("--origin", err)
            self.assertIn("CODE_BUG", err, "the refusal lists the causes")
            code, _, err = self.transition(event, *round_flags, "--origin", "CODE_BUG")
            self.assertNotEqual(code, 0, event)
            self.assertIn("--reason", err)
        self.assertEqual(self.rows(), [], "a refused event records nothing")

    def test_a_label_is_not_a_finding(self) -> None:
        for reason in (
            "Round 1",
            "Round 2.",
            "round 3 fix",
            "FAILING_CI",
            "BOT_BLOCKER",
            "CODE_BUG",
            "fix it",
            "changes needed",
            "see the review",
        ):
            code, _, err = self.transition(
                "ADV_CHANGES_NEEDED", "--round", "1", "--origin", "CODE_BUG", "--reason", reason
            )
            self.assertNotEqual(code, 0, reason)
            self.assertIn("sentence", err)
        self.assertEqual(self.rows(), [])

    def test_a_good_change_request_is_recorded_with_its_round_in_its_own_field(self) -> None:
        code, out, err = self.transition(
            "ADV_CHANGES_NEEDED",
            "--pr",
            "12",
            "--round",
            "2",
            "--origin",
            "weak_tests",
            "--reason",
            FINDING,
        )
        self.assertEqual(code, 0, err)
        row = self.rows()[0]
        self.assertEqual((row["origin"], row["reason"], row["round"]), ("WEAK_TESTS", FINDING, 2))
        self.assertEqual(json.loads(out)["round"], 2)

    def test_review_events_need_a_round_and_a_bounce_does_not(self) -> None:
        for event in ("ADV_CHANGES_NEEDED", "TESTS_CHANGES_NEEDED"):
            code, _, err = self.transition(event, "--origin", "CODE_BUG", "--reason", FINDING)
            self.assertNotEqual(code, 0, event)
            self.assertIn("--round", err)
        for bad in ("0", "-1"):
            code, _, _ = self.transition(
                "ADV_CHANGES_NEEDED", "--round", bad, "--origin", "CODE_BUG", "--reason", FINDING
            )
            self.assertNotEqual(code, 0, bad)
        code, _, err = self.transition(
            "BOUNCE",
            "--origin",
            "INFRA",
            "--trigger",
            "FAILING_CI",
            "--reason",
            "The lint gate fails on two unused imports in api.py.",
        )
        self.assertEqual(code, 0, err)
        row = self.rows()[0]
        self.assertEqual(
            (row["event"], row["origin"], row["trigger"]), ("BOUNCE", "INFRA", "FAILING_CI")
        )
        self.assertNotIn("round", row)

    def test_a_test_review_can_name_the_kind_of_test_gap(self) -> None:
        code, _, err = self.transition(
            "TESTS_CHANGES_NEEDED",
            "--round",
            "1",
            "--origin",
            "WEAK_TESTS",
            "--test-category",
            "mock_drift",
            "--reason",
            "The payment client mock returns a field the real client no longer has.",
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(self.rows()[0]["test_category"], "MOCK_DRIFT")
        # The older way, a test category given as the cause, still works and is filed properly.
        code, _, err = self.transition(
            "TESTS_CHANGES_NEEDED",
            "--round",
            "2",
            "--origin",
            "MISSING_AC",
            "--reason",
            "No test covers the refund limit named in the ticket.",
        )
        self.assertEqual(code, 0, err)
        row = self.rows()[1]
        self.assertEqual((row["origin"], row["test_category"]), ("WEAK_TESTS", "MISSING_AC"))
        code, _, _ = self.transition(
            "TESTS_CHANGES_NEEDED",
            "--round",
            "1",
            "--origin",
            "WEAK_TESTS",
            "--test-category",
            "NOPE",
            "--reason",
            FINDING,
        )
        self.assertNotEqual(code, 0)
        code, _, _ = self.transition(
            "ADV_CHANGES_NEEDED",
            "--round",
            "1",
            "--origin",
            "CODE_BUG",
            "--test-category",
            "MOCK_DRIFT",
            "--reason",
            FINDING,
        )
        self.assertNotEqual(code, 0, "a test category belongs to a test review only")

    def test_other_events_are_unchanged_and_old_records_still_load(self) -> None:
        self.log.parent.mkdir(parents=True, exist_ok=True)
        old = [
            {
                "seq": 1,
                "ts": "2026-11-07T12:00:00Z",
                "issue": 7,
                "pr": 12,
                "event": "ADV_CHANGES_NEEDED",
                "head_oid": "",
                "agent": "adv-rev-7",
                "reason": "Round 1",
            },
            {
                "seq": 2,
                "ts": "2026-11-07T12:10:00Z",
                "issue": 7,
                "pr": 12,
                "event": "BOUNCE",
                "head_oid": "",
                "agent": "pr-mgr",
                "reason": "BOT_BLOCKER",
            },
        ]
        self.log.write_text("".join(json.dumps(r) + "\n" for r in old), encoding="utf-8")
        for event in (
            "PLAN_APPROVED",
            "RED_TESTS_READY",
            "TESTS_APPROVED",
            "ADV_REVIEW_CLEAN",
            "BOUNCE_FIXED",
        ):
            code, _, err = self.transition(event)
            self.assertEqual(code, 0, f"{event}: {err}")
        rows = self.rows()
        self.assertEqual([r["seq"] for r in rows], list(range(1, 8)))
        self.assertEqual(rows[0]["reason"], "Round 1", "an old record is left as it was")

    def test_the_board_command_refuses_the_same_way(self) -> None:
        argv = ["--repo-dir", str(self.repo), "board", "--post", "--issue", "7"]
        argv += ["--author", "adv-rev-7", "--message", "x"]
        code, _, err = run_cli(
            self.cli, [*argv, "--event", "ADV_CHANGES_NEEDED", "--reason", "Round 1"]
        )
        self.assertNotEqual(code, 0)
        self.assertIn("--origin", err)
        code, _, err = run_cli(
            self.cli,
            [
                *argv,
                "--event",
                "ADV_CHANGES_NEEDED",
                "--round",
                "1",
                "--origin",
                "CODE_BUG",
                "--reason",
                FINDING,
            ],
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(self.rows()[0]["round"], 1)


class RoleFileTests(unittest.TestCase):
    """Every role file tells its worker to give the cause, the finding and the round."""

    def test_every_change_request_command_in_the_role_files_gives_all_three(self) -> None:
        found = 0
        for path in sorted(ROLE_DIR.glob("*.md")) + [
            REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
        ]:
            text = path.read_text(encoding="utf-8")
            for m in re.finditer(
                r"coord_cli\.py transition[^`]*--event "
                r"(ADV_CHANGES_NEEDED|TESTS_CHANGES_NEEDED|BOUNCE)\b[^`]*",
                text,
            ):
                found += 1
                cmd = m.group(0)
                self.assertIn("--origin", cmd, f"{path.name}: {cmd[:90]}")
                self.assertIn("--reason", cmd, f"{path.name}: {cmd[:90]}")
                if m.group(1) != "BOUNCE":
                    self.assertIn("--round", cmd, f"{path.name}: {cmd[:90]}")
                self.assertNotRegex(
                    cmd,
                    r'--reason "(?:Round|FAILING_CI|BOT_BLOCKER|CONFLICTING_WITH_MAIN'
                    r"|HUMAN_CHANGES_REQUESTED)",
                )
        self.assertGreaterEqual(found, 6)

    def test_the_role_files_give_the_order_of_causes_with_code_bug_last(self) -> None:
        gap = r"\W+(?:\w+\W+){0,12}?"
        order = gap.join(("SPEC", "PLAN", "WEAK_TESTS", "INFRA", "CODE_BUG"))
        for name in (
            "role-adversarial-reviewer.md",
            "role-test-reviewer.md",
            "role-pr-manager.md",
            "role-developer.md",
        ):
            text = (ROLE_DIR / name).read_text(encoding="utf-8")
            self.assertRegex(text, order, f"{name} must list the causes in order of preference")
            self.assertIn("only when no earlier cause explains", text, name)
            self.assertGreaterEqual(
                text.count("Example:"), 2, f"{name} needs more than one example"
            )

    def test_a_bundle_brief_names_every_ticket_on_its_first_line(self) -> None:
        skill = (REPO_ROOT / "skills" / "coordinator" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("first line of every brief names all of the bundle's tickets", skill)
        self.assertIn("reviewers included", skill)
        for name in (
            "role-adversarial-reviewer.md",
            "role-test-reviewer.md",
            "role-pr-manager.md",
            "role-developer.md",
        ):
            text = (ROLE_DIR / name).read_text(encoding="utf-8")
            self.assertRegex(text, r"first\s+line[^.]*names\s+every\s+ticket", name)
            self.assertIn("[#300] [#301]", text, name)

    def test_no_guide_lists_code_bug_ahead_of_infra(self) -> None:
        paths = sorted(ROLE_DIR.glob("*.md"))
        paths += [REPO_ROOT / "skills" / "coordinator" / "SKILL.md", REPO_ROOT / "docs" / "TDD.md"]
        for path in paths:
            text = path.read_text(encoding="utf-8")
            self.assertNotRegex(text, r"CODE_BUG`?\W{1,8}`?INFRA", path.name)


class EscapeCauseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo)
        runtime = self.repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        self.escapes = runtime / "human_escapes.jsonl"
        rows = [
            {
                "repo_slug": "acme-org/widget-api",
                "pr": pr,
                "issue": pr - 100,
                "distilled": pr == 202,
                "classification": "escape",
            }
            for pr in (201, 202)
        ]
        self.escapes.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")

    def run_escapes(self, *flags: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), "escapes", *flags])

    def rows(self) -> dict[int, dict[str, Any]]:
        return {
            r["pr"]: r
            for r in map(json.loads, self.escapes.read_text(encoding="utf-8").splitlines())
        }

    def test_the_coordinator_can_set_the_cause_when_it_handles_a_record(self) -> None:
        code, _, err = self.run_escapes("--mark-distilled", "201", "--cause", "process")
        self.assertEqual(code, 0, err)
        row = self.rows()[201]
        self.assertEqual((row["distilled"], row["cause"]), (True, "process"))
        # A record that was already handled can be given a cause, or have it changed.
        code, _, err = self.run_escapes("--set-cause", "202", "--cause", "code")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.rows()[202]["cause"], "code")
        self.assertTrue(self.rows()[202]["distilled"])
        code, out, _ = self.run_escapes()
        self.assertIn("cause=process", out)
        # The cause is optional: handling a record without one still works.
        self.escapes.write_text(
            self.escapes.read_text(encoding="utf-8")
            + json.dumps({"repo_slug": "acme-org/widget-api", "pr": 203, "distilled": False})
            + "\n",
            encoding="utf-8",
        )
        self.assertEqual(self.run_escapes("--mark-distilled", "203")[0], 0)
        self.assertNotIn("cause", self.rows()[203])

    def test_a_cause_is_code_or_process_and_needs_a_record(self) -> None:
        before = self.escapes.read_text(encoding="utf-8")
        self.assertNotEqual(self.run_escapes("--mark-distilled", "201", "--cause", "other")[0], 0)
        self.assertNotEqual(self.run_escapes("--cause", "code")[0], 0)
        self.assertNotEqual(self.run_escapes("--set-cause", "201")[0], 0)
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), before)


class SweepRetryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_a_failed_read_is_tried_again(self) -> None:
        node = {"number": 12, "createdAt": "2026-11-07T12:00:00Z", "author": {"login": "x"}}
        answers: list[Any] = [
            SystemExit("timeout"),
            RuntimeError("502"),
            {"data": {"repository": {"pullRequest": node}}},
        ]
        remote = mock.Mock(host="github.com", owner="acme-org", name="widget-api")

        def flaky(*_: Any, **__: Any) -> Any:
            answer = answers.pop(0)
            if isinstance(answer, BaseException):
                raise answer
            return answer

        with (
            mock.patch.object(self.cli, "gql", side_effect=flaky) as gql,
            mock.patch.object(self.cli.time, "sleep") as sleep,
        ):
            facts = self.cli.fetch_pr_escape_facts(remote, "gh", 12)
        self.assertIsNotNone(facts)
        self.assertEqual(gql.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
        with (
            mock.patch.object(self.cli, "gql", side_effect=SystemExit("down")) as gql,
            mock.patch.object(self.cli.time, "sleep"),
        ):
            self.assertIsNone(self.cli.fetch_pr_escape_facts(remote, "gh", 12))
        self.assertEqual(gql.call_count, 3, "three tries, then it gives up")

    def test_a_real_run_with_unread_pull_requests_saves_the_rest_and_fails(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        write_config(repo)
        runtime = repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        merged = [
            {
                "seq": i,
                "ts": f"2026-11-07T12:{i:02d}:00Z",
                "issue": 100 + i,
                "pr": 200 + i,
                "event": "MERGED",
            }
            for i in (1, 2)
        ]
        (runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in merged), encoding="utf-8"
        )

        def fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            if pr_num == 202:
                return None
            asked = {
                "authorAssociation": "COLLABORATOR",
                "author": {"login": "alice"},
                "state": "CHANGES_REQUESTED",
                "submittedAt": "2026-11-07T12:20:00Z",
                "body": "Wrong base.",
            }
            node = {
                "comments": {"nodes": []},
                "reviews": {"nodes": [asked]},
                "reviewThreads": {"nodes": []},
            }
            when = self.cli.parse_iso_timestamp("2026-11-07T12:10:00Z")
            done = self.cli.parse_iso_timestamp("2026-11-07T12:50:00Z")
            return {
                "pr": node,
                "author_login": "x",
                "ready_at": when,
                "merged_at": done,
                "commits": [],
                "title": "T",
                "head_oid": "",
            }

        argv = ["--repo-dir", str(repo), "escapes", "--reclassify", "--all-merged"]
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fetch):
            code, out, _ = run_cli(self.cli, [*argv, "--dry-run"])
            self.assertEqual(code, 0, "a dry run only reports")
            self.assertIn("#202", out)
            code, out, _ = run_cli(self.cli, argv)
        self.assertEqual(code, 3, "unread pull requests are a failure, so the caller runs it again")
        self.assertIn("Could not be read from the code host", out)
        self.assertIn("Run the command again", out)
        saved = [
            json.loads(ln)
            for ln in (runtime / "human_escapes.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        self.assertEqual([r["pr"] for r in saved], [201], "what could be classified is saved")


class ReviewFindingTests(unittest.TestCase):
    """What the review of this change found."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.log = self.runtime / "transitions.jsonl"
        self.escapes = self.runtime / "human_escapes.jsonl"

    def transition(self, event: str, *extra: str) -> tuple[int, str, str]:
        argv = ["--repo-dir", str(self.repo), "transition", "--issue", "7", "--event", event]
        return run_cli(self.cli, [*argv, *extra, "--json"])

    def run_escapes(self, *flags: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), "escapes", *flags])

    def test_a_short_finding_in_any_script_or_case_counts(self) -> None:
        for reason in (
            "API returns 500 on POST",
            "Typo in README.md",
            "THE RETRY LOOP DROPS THE LAST ITEM",
            "Round 2: the retry loop drops the last item",
            CYRILLIC_FINDING,
            UNSPACED_FINDING,
        ):
            self.assertTrue(self.cli.names_a_finding(reason), reason)

    def test_repeated_words_and_the_tools_own_labels_are_not_a_finding(self) -> None:
        for reason in (
            "fix it fix it fix it fix it",
            "ADV_CHANGES_NEEDED CODE_BUG WEAK_TESTS BOUNCE",
            "adv changes needed",
            "see the review",
            "a b c d",
            "Round 4",
            "",
        ):
            self.assertFalse(self.cli.names_a_finding(reason), reason)

    def test_a_round_has_an_upper_limit_and_belongs_to_review_events(self) -> None:
        code, _, err = self.transition(
            "ADV_CHANGES_NEEDED", "--round", "1000", "--origin", "CODE_BUG", "--reason", FINDING
        )
        self.assertNotEqual(code, 0)
        self.assertIn("--round", err)
        code, _, err = self.transition("PLAN_APPROVED", "--round", "2")
        self.assertNotEqual(code, 0, "a round on an event that is not a review")
        self.assertIn("--round", err)
        # The approving side of a review may say which round it was.
        for event in ("TESTS_APPROVED", "ADV_REVIEW_CLEAN"):
            code, _, err = self.transition(event, "--round", "2")
            self.assertEqual(code, 0, f"{event}: {err}")

    def test_a_trigger_belongs_to_a_bounce(self) -> None:
        code, _, err = self.transition(
            "ADV_CHANGES_NEEDED",
            "--round",
            "1",
            "--origin",
            "CODE_BUG",
            "--trigger",
            "FAILING_CI",
            "--reason",
            FINDING,
        )
        self.assertNotEqual(code, 0)
        self.assertIn("--trigger", err)
        self.assertFalse(self.log.exists() and self.log.read_text(encoding="utf-8").strip())

    def test_two_different_test_categories_are_refused(self) -> None:
        base = ("TESTS_CHANGES_NEEDED", "--round", "1", "--reason", FINDING)
        code, _, err = self.transition(
            *base, "--origin", "MOCK_DRIFT", "--test-category", "ASYMMETRY"
        )
        self.assertNotEqual(code, 0, "neither of the two may be dropped without a word")
        self.assertIn("--test-category", err)
        code, _, err = self.transition(
            *base, "--origin", "MOCK_DRIFT", "--test-category", "MOCK_DRIFT"
        )
        self.assertEqual(code, 0, err)

    def seed_escapes(self) -> str:
        cut_short = '{"repo_slug": "acme-org/widget-api", "pr": 77, "iss'
        other = '{"pr":  205,   "repo_slug": "acme-org/widget-api", "distilled": false}'
        row = json.dumps({"repo_slug": "acme-org/widget-api", "pr": 201, "distilled": False})
        self.escapes.write_text(f"{cut_short}\n{row}\n{other}\n", encoding="utf-8")
        return cut_short

    def test_setting_a_cause_keeps_every_other_line_as_it_was(self) -> None:
        cut_short = self.seed_escapes()
        for flags in (("--set-cause", "201"), ("--mark-distilled", "201")):
            code, _, err = self.run_escapes(*flags, "--cause", "code")
            self.assertEqual(code, 0, err)
            lines = self.escapes.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertEqual(lines[0], cut_short, "a line that cannot be read is kept")
            self.assertEqual(json.loads(lines[1])["cause"], "code")
            self.assertIn(
                '"pr":  205,   "repo_slug"', lines[2], "an untouched line keeps its bytes"
            )

    def test_set_cause_says_what_it_did_and_refuses_what_makes_no_sense(self) -> None:
        self.seed_escapes()
        code, out, _ = self.run_escapes("--set-cause", "201", "--cause", "process")
        self.assertEqual(code, 0)
        self.assertIn("cause", out)
        self.assertNotIn("distilled", out)
        before = self.escapes.read_text(encoding="utf-8")
        for flags in (
            ("--set-cause", "0", "--cause", "code"),
            ("--mark-distilled", "0"),
            ("--mark-distilled", "201", "--set-cause", "201", "--cause", "code"),
            ("--reclassify", "--offline", "--set-cause", "201", "--cause", "code"),
            ("--reclassify", "--offline", "--mark-distilled", "201"),
            ("--reclassify", "--offline", "--cause", "code"),
        ):
            code, _, _ = self.run_escapes(*flags)
            self.assertNotEqual(code, 0, " ".join(flags))
        self.assertEqual(self.escapes.read_text(encoding="utf-8"), before)

    def test_a_later_look_at_merge_time_keeps_the_cause_and_unreadable_lines(self) -> None:
        cut_short = '{"repo_slug": "acme-org/widget-api", "pr": 77, "iss'
        self.escapes.write_text(cut_short + "\n", encoding="utf-8")
        record = self.cli.auto_record_human_escape
        common: dict[str, Any] = {
            "pr_num": 301,
            "issue_num": 201,
            "title": "Ticket",
            "area": "area:billing",
            "head_oid": "a" * 40,
            "adv_lgtm_oid": "abc1234",
            "reviewers": ["alice"],
            "fix_files": ["src/app.py"],
            "detection": "comment_then_commit",
            "classification": "escape",
            "rule": "comment_then_commit",
            "evidence": [],
        }
        note = [{"author": "alice", "path": None, "line": None, "body": "Wrong totals."}]
        self.assertTrue(record(self.repo, "acme-org/widget-api", comments=note, **common))
        self.assertEqual(self.run_escapes("--set-cause", "301", "--cause", "process")[0], 0)
        more = [{"author": "alice", "path": None, "line": None, "body": "And the tax line."}]
        self.assertTrue(record(self.repo, "acme-org/widget-api", comments=more, **common))
        lines = self.escapes.read_text(encoding="utf-8").splitlines()
        self.assertIn(cut_short, lines, "a line that cannot be read is kept")
        row = next(r for r in map(json.loads, [ln for ln in lines if ln != cut_short]))
        self.assertEqual(row["cause"], "process")


class MissingAndDownTests(unittest.TestCase):
    """A pull request that is gone, and a code host that does not answer."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.escapes = self.runtime / "human_escapes.jsonl"

    def merged(self, count: int) -> None:
        rows = [
            {
                "seq": i,
                "ts": f"2026-11-07T12:{i:02d}:00Z",
                "issue": 100 + i,
                "pr": 200 + i,
                "event": "MERGED",
            }
            for i in range(1, count + 1)
        ]
        (self.runtime / "transitions.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
        )

    def sweep(self, *flags: str) -> tuple[int, str, str]:
        argv = ["--repo-dir", str(self.repo), "escapes", "--reclassify", "--all-merged"]
        return run_cli(self.cli, [*argv, *flags])

    def test_real_gh_cli_nonzero_exit_on_graphql_not_found_makes_one_call_and_returns_missing(
        self,
    ) -> None:
        remote = mock.Mock(host="github.com", owner="acme-org", name="widget-api")
        proc = mock.Mock(
            returncode=1,
            stdout=(
                '{"data":{"repository":{"pullRequest":null}},'
                '"errors":[{"type":"NOT_FOUND","path":["repository","pullRequest"],'
                '"message":"Could not resolve to a PullRequest with the number of 999999."}]}'
            ),
            stderr="gh: Could not resolve to a PullRequest with the number of 999999.\n",
        )
        with (
            mock.patch.object(self.cli.subprocess, "run", return_value=proc) as sub_run,
            mock.patch.object(self.cli.time, "sleep") as sleep,
        ):
            facts = self.cli.fetch_pr_escape_facts(remote, "gh", 999999)
        self.assertEqual(facts, {"missing": True})
        self.assertEqual(sub_run.call_count, 1, "must not retry a permanent NOT_FOUND 6 times")
        self.assertEqual(sleep.call_count, 0)

    def test_a_pull_request_that_is_gone_is_told_apart_from_a_failed_read(self) -> None:
        remote = mock.Mock(host="github.com", owner="acme-org", name="widget-api")
        gone = (
            'GraphQL failed: [{"type": "NOT_FOUND", "path": ["repository", "pullRequest"], '
            '"message": "Could not resolve to a PullRequest with the number of 12."}]'
        )
        for answer in (
            RuntimeError(gone),
            {"data": {"repository": {"pullRequest": None}}},
        ):
            effect: Any = answer if isinstance(answer, BaseException) else [answer]
            with (
                mock.patch.object(self.cli, "gql", side_effect=effect) as gql,
                mock.patch.object(self.cli.time, "sleep"),
            ):
                facts = self.cli.fetch_pr_escape_facts(remote, "gh", 12)
            self.assertEqual(facts, {"missing": True})
            self.assertEqual(gql.call_count, 1, "an answer that says it is gone is not retried")

    def test_a_missing_pull_request_does_not_fail_every_later_run(self) -> None:
        self.merged(2)
        stored = {"repo_slug": "acme-org/widget-api", "pr": 150, "classification": "escape"}
        stored["rule"] = "changes_requested"
        stored["classifier"] = self.cli.ESCAPE_CLASSIFIER_VERSION
        self.escapes.write_text(json.dumps(stored) + "\n", encoding="utf-8")
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", return_value={"missing": True}):
            code, out, err = self.sweep("--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertEqual(report["unreadable_prs"], [])
        self.assertEqual(report["missing_prs"], [150, 201, 202])
        self.assertEqual(report["added"], [])
        self.assertEqual(report["records"][0]["basis"], "stored record")
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", return_value={"missing": True}):
            code, out, _ = self.sweep("--dry-run")
        self.assertIn("No longer on the code host: #150, #201, #202", out)

    def test_reading_stops_when_the_code_host_does_not_answer(self) -> None:
        self.merged(12)
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", return_value=None) as fetch:
            code, out, _ = self.sweep("--dry-run", "--json")
        self.assertEqual(code, 0)
        report = json.loads(out)
        self.assertEqual(fetch.call_count, self.cli.ESCAPE_GIVE_UP_AFTER)
        self.assertLessEqual(self.cli.ESCAPE_GIVE_UP_AFTER, 3)
        self.assertTrue(report["gave_up"])
        self.assertEqual(report["unreadable_prs"], list(range(201, 213)))
        with mock.patch.object(self.cli, "fetch_pr_escape_facts", return_value=None):
            code, out, _ = self.sweep()
        self.assertEqual(code, 3)
        self.assertIn("did not answer", out)
        self.assertFalse(self.escapes.exists(), "nothing was read, so nothing is written")

    def test_one_failed_read_between_good_ones_does_not_stop_the_reading(self) -> None:
        self.merged(8)
        clean = {
            "pr": {
                "comments": {"nodes": []},
                "reviews": {"nodes": []},
                "reviewThreads": {"nodes": []},
            },
            "author_login": "x",
            "ready_at": self.cli.parse_iso_timestamp("2026-11-07T12:10:00Z"),
            "merged_at": self.cli.parse_iso_timestamp("2026-11-07T12:50:00Z"),
            "commits": [],
            "title": "T",
            "head_oid": "",
        }

        def fetch(remote: Any, gh_cli: str, pr_num: int, **_: Any) -> dict[str, Any] | None:
            return None if pr_num % 2 else clean

        with mock.patch.object(self.cli, "fetch_pr_escape_facts", side_effect=fetch) as fetch_mock:
            code, out, _ = self.sweep("--dry-run", "--json")
        report = json.loads(out)
        self.assertEqual(fetch_mock.call_count, 8)
        self.assertFalse(report.get("gave_up"))
        self.assertEqual(report["unreadable_prs"], [201, 203, 205, 207])


if __name__ == "__main__":
    unittest.main()
