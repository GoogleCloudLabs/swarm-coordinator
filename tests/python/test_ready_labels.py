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

"""The `ready_labels` setting: only issues that carry a ready label are dispatched.

With the setting empty the backlog reader does what 0.5.4 did. The fixed input below and
the output 0.5.4 gave for it (`tests/fixtures/backlog_v054_fixed.json`) prove that.
"""

from __future__ import annotations

import io
import json
import re
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

from _support import REPO_ROOT, load_cli

GOLDEN = REPO_ROOT / "tests" / "fixtures" / "backlog_v054_fixed.json"
SKILL_MD = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
TEMPLATE = REPO_ROOT / "skills" / "coordinator" / "templates" / "coordinator.example.json"
REMOTE = "https://github.com/acme-org/widget-api.git"
READY = "ready-for-agent"
BASE_CONFIG: dict[str, Any] = {
    "owner_login": "leaddev",
    "teammate_logins": ["alice"],
    "nit_collector_issues": {"1": 99},
    "shared_contract_patterns": ["app.contract"],
}


def node(
    number: int,
    title: str,
    body: str = "",
    labels: tuple[str, ...] = (),
    assignees: tuple[str, ...] = (),
) -> dict[str, Any]:
    return {
        "id": f"I_{number}",
        "number": number,
        "title": title,
        "body": body,
        "author": {"login": "leaddev"},
        "authorAssociation": "OWNER",
        "locked": False,
        "updatedAt": "2026-01-01T00:00:00Z",
        "milestone": None,
        "assignees": {"nodes": [{"login": login} for login in assignees]},
        "labels": {"nodes": [{"name": name} for name in labels]},
        "parent": None,
        "blockedBy": {"nodes": []},
    }


def fixed_issues() -> list[dict[str, Any]]:
    """One issue or more for every group 0.5.4 had, and two that share a file."""
    return [
        node(10, "Add auth middleware", labels=("area:auth",), assignees=("leaddev",)),
        node(11, "Add rate limiter"),
        node(12, "Ready slice with no blockers", labels=("area:api",)),
        node(13, "Soft ready stacked on #10", body="## Blocked by\n- #10\n"),
        node(14, "Hard blocked on #12", body="Blocked by: #12"),
        node(15, "Manual IAM provisioning", labels=("ready-for-human",)),
        node(16, "Teammate slice", assignees=("alice",)),
        node(17, "Session rename", body="Edit app.contract and app.test.contract."),
        node(18, "Session search", body="Edit app.contract."),
        node(99, "Epic 1 Nit Collector", labels=("epic",)),
    ]


FIXED_PULLS = [
    {
        "number": 50,
        "title": "feat: add auth middleware (#10)",
        "body": "Closes #10",
        "headRefName": "feat/10-auth",
        "isDraft": True,
        "files": {"nodes": [{"path": "src/auth.py"}, {"path": "src/router.py"}]},
    },
    {
        "number": 51,
        "title": "feat: rate limiter (#11)",
        "body": "Fixes #11",
        "headRefName": "feat/11-rate-limit",
        "isDraft": False,
        "files": {"nodes": [{"path": "src/router.py"}]},
    },
]


def make_project(root: Path, config: dict[str, Any] | None, remote: str = REMOTE) -> None:
    """A git project with a few tracked files. `config` None leaves it not set up."""
    root.mkdir(parents=True, exist_ok=True)
    run = lambda *args: subprocess.run(args, check=True, capture_output=True)  # noqa: E731
    run("git", "init", "-b", "main", str(root))
    for key, value in (
        ("user.email", "dev@example.com"),
        ("user.name", "Dev User"),
        ("commit.gpgsign", "false"),
    ):
        run("git", "-C", str(root), "config", key, value)
    if remote:
        run("git", "-C", str(root), "remote", "add", "origin", remote)
    for name in ("app.contract", "app.test.contract", "AGENTS.md"):
        (root / name).write_text("x\n", encoding="utf-8")
    run("git", "-C", str(root), "add", ".")
    run("git", "-C", str(root), "commit", "-m", "init")
    if config is not None:
        cfg_dir = root / ".agents" / "coordinator"
        cfg_dir.mkdir(parents=True)
        (cfg_dir / "coordinator.json").write_text(json.dumps(config), encoding="utf-8")


class Run:
    def __init__(self, rc: int, out: str, err: str, asked: int, gh: list[str]) -> None:
        self.rc, self.out, self.err, self.asked = rc, out, err, asked
        # The code host command each visibility question was asked with.
        self.gh = gh

    @property
    def json(self) -> dict[str, Any]:
        return json.loads(self.out)


def run_cli(
    cli: Any,
    argv: list[str],
    *,
    issues: list[dict[str, Any]] | None = None,
    pulls: list[dict[str, Any]] | None = None,
    visibility: str = "private",
) -> Run:
    """Run one command with the code host replaced. `asked` counts visibility questions."""

    def fake_gql(query: str, **_kwargs: Any) -> dict[str, Any]:
        if "pullRequests(" in query:
            return {"data": {"repository": {"pullRequests": {"nodes": pulls or []}}}}
        if "issues(" in query:
            page = {"hasNextPage": False, "endCursor": None}
            return {"data": {"repository": {"issues": {"pageInfo": page, "nodes": issues or []}}}}
        raise AssertionError(f"unexpected query: {query[:80]}")

    def offline(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("offline")

    out, err = io.StringIO(), io.StringIO()
    ask = mock.Mock(return_value=visibility)
    with (
        mock.patch.object(cli, "gql", side_effect=fake_gql),
        mock.patch.object(cli, "gh_rest_json", side_effect=offline),
        mock.patch.object(cli, "repo_visibility", ask, create=True),
        redirect_stdout(out),
        redirect_stderr(err),
    ):
        rc = cli.main(argv)
    asked_with = [str(call.args[1]) for call in ask.call_args_list]
    return Run(rc, out.getvalue(), err.getvalue(), ask.call_count, asked_with)


def fixed_backlog_output(cli: Any, config: dict[str, Any]) -> dict[str, Any]:
    """What `backlog` prints for the fixed input, as JSON and as text."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "repo"
        make_project(root, config)
        base = ["--repo-dir", str(root), "backlog", "--no-cache"]
        as_json = run_cli(cli, [*base, "--json"], issues=fixed_issues(), pulls=FIXED_PULLS)
        as_text = run_cli(cli, base, issues=fixed_issues(), pulls=FIXED_PULLS)
        assert as_json.rc == 0 and as_text.rc == 0, as_json.err + as_text.err
        return {"json": as_json.json, "text": as_text.out, "stderr": as_json.err + as_text.err}


def groups(out: dict[str, Any]) -> dict[str, list[int]]:
    names = (
        "dispatchable_ready",
        "soft_ready",
        "in_flight_pr",
        "blocked",
        "human_only",
        "teammate_lane",
        "epics_and_trackers",
        "not_ready",
    )
    return {name: [r["number"] for r in out.get(name, [])] for name in names if out.get(name)}


class BacklogTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "repo"

    def backlog(self, config: dict[str, Any], issues: list[dict[str, Any]], **kw: Any) -> Run:
        if not self.root.exists():
            make_project(self.root, config)
        else:
            cfg = self.root / ".agents" / "coordinator" / "coordinator.json"
            cfg.write_text(json.dumps(config), encoding="utf-8")
        argv = ["--repo-dir", str(self.root), "backlog", "--no-cache"]
        if kw.pop("as_json", True):
            argv.append("--json")
        return run_cli(self.cli, argv, issues=issues, **kw)

    # Check 1.
    def test_with_the_setting_absent_or_empty_the_output_is_what_0_5_4_gave(self) -> None:
        golden = json.loads(GOLDEN.read_text(encoding="utf-8"))
        self.assertEqual(
            groups(golden["json"]),
            {
                "dispatchable_ready": [12, 17, 18],
                "soft_ready": [13],
                "in_flight_pr": [10, 11],
                "blocked": [14],
                "human_only": [15],
                "teammate_lane": [16],
                "epics_and_trackers": [99],
            },
            "the stored 0.5.4 output covers every group",
        )
        self.assertEqual([b["issues"] for b in golden["json"]["bundle_candidates"]], [[17, 18]])
        for config in (BASE_CONFIG, {**BASE_CONFIG, "ready_labels": []}):
            with self.subTest(ready_labels=config.get("ready_labels", "absent")):
                got = fixed_backlog_output(self.cli, config)
                # The overlap mode is the only addition to the default backlog payload.
                self.assertEqual(got["json"], {**golden["json"], "overlapping_tickets": "wait"})
                self.assertEqual(got["text"], golden["text"])
                self.assertEqual(got["stderr"], "", "a private repository gets no warning")

    # Checks 2 and 3.
    def test_an_issue_without_the_label_is_not_ready_until_it_gets_it(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        first = self.backlog(config, [node(21, "Plain"), node(22, "Marked", labels=(READY,))])
        self.assertEqual(groups(first.json), {"dispatchable_ready": [22], "not_ready": [21]})
        second = self.backlog(config, [node(21, "Plain", labels=("bug", READY))])
        self.assertEqual(groups(second.json), {"dispatchable_ready": [21]})

    # Check 4.
    def test_a_not_ready_issue_is_in_no_bundle(self) -> None:
        pair = [
            node(17, "Session rename", body="Edit app.contract and app.test.contract."),
            node(18, "Session search", body="Edit app.contract."),
        ]
        before = self.backlog(BASE_CONFIG, pair).json
        self.assertEqual([b["issues"] for b in before["bundle_candidates"]], [[17, 18]])
        after = self.backlog({**BASE_CONFIG, "ready_labels": [READY]}, pair).json
        self.assertEqual(groups(after), {"not_ready": [17, 18]})
        self.assertEqual(after["bundle_candidates"], [])

    # Check 5, and the order of the tests.
    def test_the_older_groups_come_first(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        issues = [
            node(10, "Has a pull request"),
            node(15, "For a person", labels=(READY, "ready-for-human")),
            node(16, "A teammate's", assignees=("alice",)),
            node(99, "Epic", labels=("epic",)),
        ]
        out = self.backlog(config, issues, pulls=FIXED_PULLS[:1]).json
        self.assertEqual(
            groups(out),
            {
                "in_flight_pr": [10],
                "human_only": [15],
                "teammate_lane": [16],
                "epics_and_trackers": [99],
            },
        )

    # Check 6.
    def test_label_names_match_in_any_letter_case(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [" Ready-For-Agent ", ""]}
        issues = [node(21, "Shouting", labels=("READY-for-agent",)), node(22, "Plain")]
        out = self.backlog(config, issues).json
        self.assertEqual(groups(out), {"dispatchable_ready": [21], "not_ready": [22]})
        self.assertEqual(out["ready_labels"], [READY])

    # Check 14.
    def test_a_blocked_issue_without_the_label_is_not_ready(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        issues = [
            node(12, "Blocker", labels=(READY,)),
            node(14, "Blocked, no label", body="Blocked by: #12"),
            node(24, "Blocked, with label", body="Blocked by: #12", labels=(READY,)),
        ]
        out = self.backlog(config, issues).json
        self.assertEqual(
            groups(out), {"dispatchable_ready": [12], "blocked": [24], "not_ready": [14]}
        )
        self.assertEqual(out["not_ready"][0]["open_blockers"], [12])

    # Check 10.
    def test_the_output_gives_the_count_and_the_label_that_makes_an_issue_ready(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        issues = [node(21, "One"), node(22, "Two"), node(23, "Three", labels=(READY,))]
        out = self.backlog(config, issues).json
        note = out["not_ready_note"]
        self.assertEqual(note.count("\n"), 0)
        self.assertIn("2 open issues", note)
        self.assertIn(READY, note)
        text = self.backlog(config, issues, as_json=False).out
        self.assertIn("=== NOT_READY (2) ===", text)
        self.assertIn(note, text)
        self.assertIn("#21", text)
        # Nothing to report: no group, no note.
        clean = self.backlog(config, issues[2:])
        self.assertEqual(clean.json["not_ready"], [])
        self.assertNotIn("not_ready_note", clean.json)
        self.assertNotIn("NOT_READY", self.backlog(config, issues[2:], as_json=False).out)
        # Two labels: either one makes an issue ready.
        both = self.backlog({**BASE_CONFIG, "ready_labels": [READY, "go"]}, issues[:1]).json
        self.assertIn("1 open issue is", both["not_ready_note"])
        self.assertIn("go", both["not_ready_note"])

    # Checks 8 and 9.
    def test_a_public_repository_with_the_setting_empty_is_warned_on_every_run(self) -> None:
        issues = [node(21, "One")]
        for visibility in ("public", "unknown"):
            for _ in range(2):
                run = self.backlog(BASE_CONFIG, issues, visibility=visibility)
                self.assertEqual(run.asked, 1, "the code host is asked once for each command")
                lines = [ln for ln in run.err.splitlines() if "ready_labels" in ln]
                self.assertEqual(len(lines), 1, run.err)
                self.assertIn("any open issue", lines[0])
                self.assertEqual(run.json["ready_labels_warning"], lines[0].split(": ", 1)[1])
                self.assertEqual(groups(run.json), {"dispatchable_ready": [21]})
            text = self.backlog(BASE_CONFIG, issues, visibility=visibility, as_json=False)
            self.assertEqual(len([ln for ln in text.err.splitlines() if "ready_labels" in ln]), 1)
        self.assertIn("did not say", self.backlog(BASE_CONFIG, issues, visibility="unknown").err)
        private = self.backlog(BASE_CONFIG, issues, visibility="private")
        self.assertEqual(private.err, "")
        self.assertNotIn("ready_labels_warning", private.json)
        filled = self.backlog({**BASE_CONFIG, "ready_labels": [READY]}, issues, visibility="public")
        self.assertEqual(filled.err, "")
        self.assertEqual(filled.asked, 0, "with the setting filled the code host is not asked")
        self.assertNotIn("ready_labels_warning", filled.json)


class OtherSourcesTests(unittest.TestCase):
    """Check 12: local ticket files and the command source are as they were."""

    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def both(self, config: dict[str, Any], root: Path) -> None:
        cfg = root / ".agents" / "coordinator" / "coordinator.json"
        outputs = []
        for extra in ({}, {"ready_labels": [READY]}):
            cfg.write_text(json.dumps({**config, **extra}), encoding="utf-8")
            argv = ["--repo-dir", str(root), "backlog"]
            as_json = run_cli(self.cli, [*argv, "--json"], visibility="public")
            as_text = run_cli(self.cli, argv, visibility="public")
            self.assertEqual((as_json.rc, as_text.rc), (0, 0), as_json.err)
            self.assertEqual(as_json.asked + as_text.asked, 0, "the code host is never asked")
            self.assertEqual(as_json.err + as_text.err, "")
            outputs.append((as_json.out, as_text.out))
        self.assertEqual(outputs[0], outputs[1])
        out = json.loads(outputs[1][0])
        self.assertEqual([r["number"] for r in out["dispatchable_ready"]], [101])
        self.assertEqual([r["number"] for r in out["blocked"]], [102])
        for key in ("not_ready", "ready_labels", "not_ready_note", "ready_labels_warning"):
            self.assertNotIn(key, out)

    def test_the_command_source_ignores_the_setting(self) -> None:
        root = self.tmp / "repo"
        make_project(root, {})
        script = self.tmp / "tracker_export.py"
        tickets = [
            {"number": 101, "title": "Token refresh", "status": "open", "blocked_by": []},
            {"number": 102, "title": "Revocation", "status": "open", "blocked_by": [101]},
        ]
        script.write_text(f"print({json.dumps(json.dumps(tickets))})\n", encoding="utf-8")
        config = {"backlog_source": "command", "backlog_command": [sys.executable, str(script)]}
        self.both(config, root)

    def test_local_ticket_files_ignore_the_setting(self) -> None:
        root = self.tmp / "repo"
        make_project(root, {})
        tickets = root / ".agents" / "coordinator" / "tickets"
        tickets.mkdir()
        (tickets / "101-token-refresh.md").write_text(
            "---\nnumber: 101\ntitle: Token refresh\nstatus: open\n---\nBody.\n", encoding="utf-8"
        )
        (tickets / "102-revocation.md").write_text(
            "---\nnumber: 102\ntitle: Revocation\nstatus: open\nblocked_by: [101]\n---\nBody.\n",
            encoding="utf-8",
        )
        self.both({"backlog_source": "local"}, root)


class InitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "repo"
        self.cfg = self.root / ".agents" / "coordinator" / "coordinator.json"

    def init(self, visibility: str, *extra: str, as_json: bool = True) -> Run:
        argv = ["init", "--repo", str(self.root), *extra]
        return run_cli(self.cli, [*argv, "--json"] if as_json else argv, visibility=visibility)

    def saved(self) -> dict[str, Any]:
        return json.loads(self.cfg.read_text(encoding="utf-8"))

    # Checks 7 and 17.
    def test_a_new_project_gets_the_label_unless_the_repository_is_private(self) -> None:
        for visibility, want in (("public", [READY]), ("unknown", [READY]), ("private", [])):
            with self.subTest(visibility=visibility):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                self.root = Path(tmp.name) / "repo"
                self.cfg = self.root / ".agents" / "coordinator" / "coordinator.json"
                make_project(self.root, None)
                run = self.init(visibility)
                self.assertEqual(run.rc, 0, run.err)
                self.assertEqual(run.asked, 1)
                self.assertEqual(self.saved()["ready_labels"], want)
                self.assertEqual(run.json["ready_labels"], want)
                self.assertEqual(run.json["ready_labels_set"], bool(want))
                self.assertEqual(run.json["repo_visibility"], visibility)
                self.assertIsNone(run.json["ready_labels_warning"])
                self.assertEqual(run.err, "", "a new project gets no warning")

    def test_init_says_in_plain_text_that_it_set_the_label(self) -> None:
        make_project(self.root, None)
        run = self.init("public", as_json=False)
        self.assertIn("ready_labels", run.out)
        self.assertIn(READY, run.out)
        self.assertIn("public", run.out)
        make_project(self.root.parent / "second", None)
        self.root = self.root.parent / "second"
        unknown = self.init("unknown", as_json=False)
        self.assertIn("did not say", unknown.out)
        make_project(self.root.parent / "third", None)
        self.root = self.root.parent / "third"
        self.assertNotIn("ready_labels", self.init("private", as_json=False).out)

    # Checks 9 and 13.
    def test_a_project_set_up_earlier_keeps_its_setting_and_is_warned(self) -> None:
        make_project(self.root, {"base_branch": "main"})
        before = self.cfg.read_bytes()
        for visibility in ("public", "unknown"):
            run = self.init(visibility)
            self.assertEqual(run.rc, 0, run.err)
            self.assertEqual(self.cfg.read_bytes(), before, "the file is left as it was")
            self.assertEqual(run.asked, 1)
            self.assertFalse(run.json["ready_labels_set"])
            self.assertEqual(run.json["ready_labels"], [])
            warning = run.json["ready_labels_warning"]
            self.assertIn("any open issue", warning)
            self.assertIn('"ready_labels": ["ready-for-agent"]', warning)
            self.assertIn(warning, run.err)
            text = self.init(visibility, as_json=False)
            self.assertIn("any open issue", text.err)
        private = self.init("private")
        self.assertIsNone(private.json["ready_labels_warning"])
        self.assertEqual(private.err, "")
        self.assertEqual(self.cfg.read_bytes(), before)

    def test_a_project_with_the_setting_filled_is_not_asked_or_warned(self) -> None:
        make_project(self.root, {"ready_labels": ["go"]})
        before = self.cfg.read_bytes()
        run = self.init("public")
        self.assertEqual(run.asked, 0)
        self.assertEqual(run.err, "")
        self.assertEqual(run.json["ready_labels"], ["go"])
        self.assertEqual(self.cfg.read_bytes(), before)
        # A setting in the local file counts as well.
        self.cfg.write_text("{}", encoding="utf-8")
        local = self.cfg.with_name("coordinator.local.json")
        local.write_text(json.dumps({"ready_labels": ["go"]}), encoding="utf-8")
        self.assertEqual(self.init("public").err, "")

    def test_a_local_file_that_cannot_be_read_does_not_hide_the_setting(self) -> None:
        make_project(self.root, {"ready_labels": [READY]})
        self.cfg.with_name("coordinator.local.json").write_text("{not json", encoding="utf-8")
        run = self.init("public")
        self.assertEqual(run.rc, 0, run.err)
        self.assertEqual(run.json["ready_labels"], [READY])
        self.assertIsNone(run.json["ready_labels_warning"])
        self.assertEqual((run.asked, run.err), (0, ""))

    def test_the_code_host_command_comes_from_the_local_file_too(self) -> None:
        # A new project: the committed file is not there yet, the machine's own file is.
        make_project(self.root, None)
        self.cfg.parent.mkdir(parents=True)
        local = self.cfg.with_name("coordinator.local.json")
        local.write_text(json.dumps({"gh_cli": "gh-for-this-host"}), encoding="utf-8")
        new = self.init("private")
        self.assertEqual(new.gh, ["gh-for-this-host"])
        self.assertEqual(self.saved()["ready_labels"], [])
        # The same for a project set up earlier.
        self.assertEqual(self.init("private").gh, ["gh-for-this-host"])

    def test_force_rewrites_the_file_but_never_the_setting(self) -> None:
        for old, want in (
            ({"ready_labels": ["go"], "base_branch": "trunk"}, ["go"]),
            ({"base_branch": "trunk"}, []),
            ({"ready_labels": []}, []),
        ):
            with self.subTest(old=old):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                self.root = Path(tmp.name) / "repo"
                self.cfg = self.root / ".agents" / "coordinator" / "coordinator.json"
                make_project(self.root, old)
                run = self.init("public", "--force")
                self.assertEqual(run.rc, 0, run.err)
                self.assertEqual(self.saved()["ready_labels"], want)
                self.assertIn("gate_command", self.saved(), "the rest came from the template")
                self.assertFalse(run.json["ready_labels_set"])
                self.assertEqual(bool(run.json["ready_labels_warning"]), not want)
        # A file that cannot be read has no setting to keep.
        make_project(self.root.parent / "broken", None)
        self.root = self.root.parent / "broken"
        self.cfg = self.root / ".agents" / "coordinator" / "coordinator.json"
        self.cfg.parent.mkdir(parents=True)
        self.cfg.write_text("{not json", encoding="utf-8")
        run = self.init("public", "--force")
        self.assertEqual(run.rc, 0, run.err)
        self.assertEqual(self.saved()["ready_labels"], [])
        self.assertTrue(run.json["ready_labels_warning"])


class VisibilityTests(unittest.TestCase):
    """The question to the code host: asked once, with a time limit."""

    def setUp(self) -> None:
        self.cli = load_cli()
        self.remote = self.cli.RemoteRepoInfo(
            host="github.com", owner="acme-org", name="widget-api"
        )

    def ask(self, answer: Any) -> tuple[str, mock.Mock]:
        effect = answer if isinstance(answer, BaseException) else None
        rest = mock.Mock(side_effect=effect, return_value=None if effect else answer)
        with mock.patch.object(self.cli, "gh_rest_json", rest):
            return self.cli.repo_visibility(self.remote, "gh"), rest

    def test_the_answer_is_read_from_the_private_flag(self) -> None:
        for answer, want in (
            ({"private": False, "visibility": "public"}, "public"),
            ({"private": True, "visibility": "private"}, "private"),
            ({"private": True, "visibility": "internal"}, "private"),
            ({"visibility": "public"}, "unknown"),
            ({"private": "no"}, "unknown"),
            ([], "unknown"),
            (None, "unknown"),
        ):
            with self.subTest(answer=answer):
                self.assertEqual(self.ask(answer)[0], want)

    def test_one_question_with_a_time_limit(self) -> None:
        got, rest = self.ask({"private": False})
        self.assertEqual(got, "public")
        rest.assert_called_once()
        args, kwargs = rest.call_args
        self.assertEqual(args[:2], ("gh", "repos/acme-org/widget-api"))
        self.assertEqual(kwargs["host"], "github.com")
        self.assertEqual(kwargs["retries"], 1)
        self.assertGreater(kwargs["timeout"], 0)
        self.assertLessEqual(kwargs["timeout"], 15)

    def test_no_answer_of_any_kind_is_unknown(self) -> None:
        for failure in (
            subprocess.TimeoutExpired("gh", 10),
            RuntimeError("gh command failed"),
            FileNotFoundError("gh"),
            ValueError("bad json"),
            TypeError("an older stand-in"),
        ):
            with self.subTest(failure=failure):
                got, rest = self.ask(failure)
                self.assertEqual(got, "unknown")
                rest.assert_called_once()

    def test_a_project_with_no_remote_is_unknown_and_nothing_is_asked(self) -> None:
        self.remote = self.cli.RemoteRepoInfo(host="github.com", owner="local", name="widget-api")
        got, rest = self.ask({"private": True})
        self.assertEqual(got, "unknown")
        rest.assert_not_called()

    def test_the_time_limit_reaches_the_command_and_a_timeout_is_not_retried(self) -> None:
        calls: list[dict[str, Any]] = []

        def slow(cmd: list[str], **kwargs: Any) -> Any:
            calls.append(kwargs)
            raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout") or 0)

        with (
            mock.patch.object(self.cli.subprocess, "run", side_effect=slow),
            mock.patch.object(self.cli.time, "sleep") as sleep,
            self.assertRaises(RuntimeError) as raised,
        ):
            self.cli.run_gh_cli("gh", ["api", "repos/acme-org/widget-api"], retries=4, timeout=7)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["timeout"], 7)
        sleep.assert_not_called()
        self.assertIn("timed out", str(raised.exception))
        # A command that fails is tried again after a pause, but there is no pause after
        # the last try: one question to the code host costs one call and no waiting.
        failed = subprocess.CompletedProcess(["gh"], 1, stdout="", stderr="no")
        for retries, pauses in ((1, 0), (3, 2)):
            with (
                mock.patch.object(self.cli.subprocess, "run", return_value=failed) as run,
                mock.patch.object(self.cli.time, "sleep") as sleep,
                self.assertRaises(RuntimeError),
            ):
                self.cli.run_gh_cli("gh", ["api", "x"], retries=retries)
            self.assertEqual((run.call_count, sleep.call_count), (retries, pauses))
        # With no limit given, none is passed on, as before.
        done = subprocess.CompletedProcess(["gh"], 0, stdout="{}", stderr="")
        with mock.patch.object(self.cli.subprocess, "run", return_value=done) as run:
            self.cli.run_gh_cli("gh", ["api", "x"])
        self.assertIsNone(run.call_args.kwargs.get("timeout"))


class DefaultsAndTextTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()

    # Check 15.
    def test_the_defaults(self) -> None:
        template = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        for config in (self.cli.DEFAULT_CONFIG, template):
            self.assertEqual(config["ready_labels"], [])
            self.assertEqual(config["human_only_labels"], ["ready-for-human", "human-only"])
            self.assertEqual(config["epic_labels"], ["epic", "nit-collector"])

    # Check 16. A guard: this passes before and after the change.
    def test_the_pull_request_check_does_not_read_the_setting(self) -> None:
        for rel in ("scripts/pr_issue_check.py", ".github/workflows/pr-issue-link.yml"):
            self.assertNotIn("ready_labels", (REPO_ROOT / rel).read_text(encoding="utf-8"))

    # Check 11.
    def test_the_readme_describes_the_setting_and_warns_about_public_repositories(self) -> None:
        text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn('"ready_labels": ["ready-for-agent"]', text)
        at = text.index("**Public repositories.**")
        part = text[at : at + 900]
        for piece in ("Anyone can file an issue", "not_ready", "init", "backlog", "warning"):
            self.assertIn(piece, part)
        self.assertIn('| `"ready_labels"` |', text, "and it is in the settings table")

    def test_the_skill_tells_the_lead_agent_what_to_do_with_not_ready_issues(self) -> None:
        text = SKILL_MD.read_text(encoding="utf-8")
        lines = [ln for ln in text.splitlines() if "not_ready" in ln]
        self.assertEqual(len(lines), 1, "one place in the skill speaks of not_ready")
        line = lines[0].lower()
        for part in ("skip", "how many", "never add", "label"):
            self.assertIn(part, line)
        self.assertLess(len(text.encode("utf-8")), 24_000)


class HumanAndEpicLabelCaseTests(unittest.TestCase):
    """human_only_labels and epic_labels ignore letter case and surrounding spaces."""

    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.root = self.tmp / "repo"

    def _run_backlog(self, config: dict[str, Any], issues: list[dict[str, Any]]) -> dict[str, Any]:
        if not self.root.exists():
            make_project(self.root, config)
        else:
            cfg = self.root / ".agents" / "coordinator" / "coordinator.json"
            cfg.write_text(json.dumps(config), encoding="utf-8")
        res = run_cli(
            self.cli,
            ["--repo-dir", str(self.root), "backlog", "--no-cache", "--json"],
            issues=issues,
        )
        self.assertEqual(res.rc, 0, res.err)
        return res.json

    def test_default_settings_match_human_only_and_epic_labels_ignoring_case(self) -> None:
        issues = [
            node(21, "Human step", labels=("Ready-For-Human",)),
            node(22, "Epic tracker", labels=("EPIC",)),
            node(23, "Manual task", labels=("Human-Only",)),
            node(24, "Nits bucket", labels=("Nit-Collector",)),
        ]
        out = self._run_backlog(BASE_CONFIG, issues)
        self.assertEqual(
            groups(out),
            {"human_only": [21, 23], "epics_and_trackers": [22, 24]},
        )
        self.assertEqual(
            [r["labels"] for r in out["human_only"]],
            [["Ready-For-Human"], ["Human-Only"]],
        )
        self.assertEqual(
            [r["labels"] for r in out["epics_and_trackers"]], [["EPIC"], ["Nit-Collector"]]
        )

    def test_mixed_case_and_trimmed_settings_match_lowercase_and_uppercase_labels(self) -> None:
        config = {
            **BASE_CONFIG,
            "human_only_labels": [" Human-Only "],
            "epic_labels": [" Epic-Tracker "],
        }
        issues = [
            node(21, "Human work", labels=("human-only",)),
            node(22, "Tracker one", labels=("epic-tracker",)),
            node(23, "Tracker two", labels=("EPIC-TRACKER",)),
            node(24, "Normal work", labels=("bug",)),
        ]
        out = self._run_backlog(config, issues)
        self.assertEqual(
            groups(out),
            {"human_only": [21], "epics_and_trackers": [22, 23], "dispatchable_ready": [24]},
        )
        self.assertEqual(out["human_only"][0]["labels"], ["human-only"])
        self.assertEqual(
            [r["labels"] for r in out["epics_and_trackers"]], [["epic-tracker"], ["EPIC-TRACKER"]]
        )

    def test_mixed_case_human_only_plus_ready_label_stays_in_human_only(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        issues = [
            node(21, "Manual", labels=("Ready-For-Human", READY)),
            node(22, "Agent", labels=(READY,)),
        ]
        out = self._run_backlog(config, issues)
        self.assertEqual(groups(out), {"human_only": [21], "dispatchable_ready": [22]})
        self.assertEqual(out["human_only"][0]["labels"], ["Ready-For-Human", READY])

    def test_exact_case_labels_still_land_in_existing_groups(self) -> None:
        config = {**BASE_CONFIG, "ready_labels": [READY]}
        issues = [
            node(21, "Human", labels=("ready-for-human", READY)),
            node(22, "Human two", labels=("human-only", READY)),
            node(23, "Epic", labels=("epic",)),
            node(24, "Nits", labels=("nit-collector",)),
            node(25, "Ready", labels=(READY,)),
        ]
        out = self._run_backlog(config, issues)
        self.assertEqual(
            groups(out),
            {
                "human_only": [21, 22],
                "epics_and_trackers": [23, 24],
                "dispatchable_ready": [25],
            },
        )

    def test_local_tickets_and_command_source_match_human_and_epic_labels(self) -> None:
        # Local Markdown ticket files.
        local_root = self.tmp / "local_repo"
        make_project(
            local_root,
            {
                "backlog_source": "local",
                "human_only_labels": ["ready-for-human", " Human-Only "],
                "epic_labels": ["epic", " Tracker "],
            },
        )
        tickets_dir = local_root / ".agents" / "coordinator" / "tickets"
        tickets_dir.mkdir()
        (tickets_dir / "101-manual.md").write_text(
            "---\nnumber: 101\ntitle: Manual\nstatus: open\n"
            "labels: [Ready-For-Human]\n---\nBody.\n",
            encoding="utf-8",
        )
        (tickets_dir / "102-epic.md").write_text(
            "---\nnumber: 102\ntitle: Epic\nstatus: open\nlabels: [EPIC]\n---\nBody.\n",
            encoding="utf-8",
        )
        (tickets_dir / "103-human-only.md").write_text(
            "---\nnumber: 103\ntitle: Human Only\nstatus: open\nlabels: [human-only]\n---\nBody.\n",
            encoding="utf-8",
        )
        (tickets_dir / "104-agent.md").write_text(
            "---\nnumber: 104\ntitle: Agent\nstatus: open\nlabels: [bug]\n---\nBody.\n",
            encoding="utf-8",
        )
        local_res = run_cli(self.cli, ["--repo-dir", str(local_root), "backlog", "--json"])
        self.assertEqual(local_res.rc, 0, local_res.err)
        self.assertEqual(
            groups(local_res.json),
            {
                "human_only": [101, 103],
                "epics_and_trackers": [102],
                "dispatchable_ready": [104],
            },
        )
        self.assertEqual(
            [r["labels"] for r in local_res.json["human_only"]],
            [["Ready-For-Human"], ["human-only"]],
        )
        self.assertEqual(local_res.json["epics_and_trackers"][0]["labels"], ["EPIC"])

        # Command backlog source.
        cmd_root = self.tmp / "cmd_repo"
        script = self.tmp / "export.py"
        tickets = [
            {"number": 201, "title": "Manual", "status": "open", "labels": ["Ready-For-Human"]},
            {"number": 202, "title": "Epic", "status": "open", "labels": ["EPIC"]},
            {"number": 203, "title": "Human Only", "status": "open", "labels": ["human-only"]},
            {"number": 204, "title": "Agent", "status": "open", "labels": ["bug"]},
        ]
        script.write_text(f"print({json.dumps(json.dumps(tickets))})\n", encoding="utf-8")
        make_project(
            cmd_root,
            {
                "backlog_source": "command",
                "backlog_command": [sys.executable, str(script)],
                "human_only_labels": ["ready-for-human", " Human-Only "],
                "epic_labels": ["epic"],
            },
        )
        cmd_res = run_cli(self.cli, ["--repo-dir", str(cmd_root), "backlog", "--json"])
        self.assertEqual(cmd_res.rc, 0, cmd_res.err)
        self.assertEqual(
            groups(cmd_res.json),
            {
                "human_only": [201, 203],
                "epics_and_trackers": [202],
                "dispatchable_ready": [204],
            },
        )
        self.assertEqual(
            [r["labels"] for r in cmd_res.json["human_only"]],
            [["Ready-For-Human"], ["human-only"]],
        )
        self.assertEqual(cmd_res.json["epics_and_trackers"][0]["labels"], ["EPIC"])

    def test_changelog_mentions_case_insensitive_matching_and_what_to_change(self) -> None:
        text = (REPO_ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        match = re.search(r"(?ms)^## 0\.5\.6\b[^\n]*\n.*?(?=^## |\Z)", text)
        self.assertIsNotNone(match, "CHANGELOG.md must have a 0.5.6 release section")
        section = match.group(0)
        paragraphs = [p.strip() for p in re.split(r"(?m)\n\s*\n|^-\s+", section) if p.strip()]
        self.assertTrue(
            any(
                "human_only_labels" in p and "epic_labels" in p and re.search(r"(?i)\bcase\b", p)
                for p in paragraphs
            ),
            "0.5.6 CHANGELOG section must cover human_only_labels, epic_labels, and case",
        )
        self.assertRegex(
            section,
            r"(?i)\b(rename|remove|relabel|change|upgrade)\b",
            "0.5.6 CHANGELOG section must tell projects what to change",
        )


if __name__ == "__main__":
    unittest.main()
