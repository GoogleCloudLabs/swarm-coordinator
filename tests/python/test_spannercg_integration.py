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

"""Issue #208: optional Tier-3 SpannerCG detection and advisory affected-test discovery.

Every behavioral test drives the public CLI (`info`, `spawn-reviewer`, `verify-gate`) on a
throwaway git repository. The `spannercg` program is a stand-in shell script placed first on
PATH; the real tool is never needed and never run.
"""

from __future__ import annotations

import importlib
import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    REPO_ROOT,
    commit_file,
    git,
    load_cli,
    make_repo,
    run_cli,
    set_origin_main,
)

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
REFS_DIR = SKILL_DIR / "references"
REF_LIMIT = 24_000
SKILL_BODY_LIMIT = 20_000

MCP_TOOLS = ("spannercg_explore", "spannercg_impact", "spannercg_callers")
SPANNERCG_HEADING = "## Turn-1 SpannerCG Orientation"
STATIC_HEADING = "## Turn-1 Semantic Graph Orientation"
# The single-file orientation `info` gives today. It must not change when SpannerCG is absent.
STATIC_ORIENTATION = (
    "Turn-1 orientation: read `.agent/graph.json` first on Turn 1 to locate relevant "
    "units, contracts, and tests instead of scanning directories."
)
# The sharded orientation `info` gives today, for `.agent/graph.index.json`.
SHARDED_ORIENTATION = (
    "Turn-1 orientation: read `.agent/graph.index.json` first on Turn 1 to locate relevant "
    "domains, then load only matching `.agent/graphs/<domain>.json` shard(s) "
    "instead of scanning directories."
)
NEW_KEYS = ("code_graph_backend", "spannercg_repo_id", "spannercg_affected_tests")


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


def _path_without(program: str) -> str:
    """The current PATH minus any folder that holds a real `program`."""
    kept = [
        entry
        for entry in os.environ.get("PATH", "").split(os.pathsep)
        if entry and not (Path(entry) / program).exists()
    ]
    return os.pathsep.join(kept)


def _path_without_spannercg() -> str:
    return _path_without("spannercg")


class _RepoCase(unittest.TestCase):
    """One git repository per test class. Each test starts from its committed files only."""

    cli: Any
    wf: Any
    repo: Path
    _committed: frozenset[str]

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()
        # Loading the CLI puts its scripts folder on sys.path, so this is the same module
        # object the CLI itself uses.
        cls.wf = importlib.import_module("coord_lib.workflow_profiles")
        class_tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(class_tmp.cleanup)
        cls.repo = make_repo(Path(class_tmp.name).resolve() / "repo", remote_url="")
        # A real project commits its settings file. Here each test rewrites it, so git is
        # told to leave the folder alone: it never counts as a changed or uncommitted file.
        exclude = cls.repo / ".git" / "info" / "exclude"
        exclude.parent.mkdir(parents=True, exist_ok=True)
        with exclude.open("a", encoding="utf-8") as handle:
            handle.write(".agents/coordinator/\n")
        cls._commit_fixture()
        cls._committed = frozenset(entry.name for entry in cls.repo.iterdir())

    @classmethod
    def _commit_fixture(cls) -> None:
        """Commits a test class needs on top of the first one."""

    def setUp(self) -> None:
        # Remove whatever an earlier test left beside the committed files: settings, gate
        # receipts, graph files. Committed files are never edited by a test.
        for entry in self.repo.iterdir():
            if entry.name in self._committed:
                continue
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.coord_dir = self.repo / ".agents" / "coordinator"

    def _config(self, **settings: Any) -> None:
        _write_json(self.coord_dir / "coordinator.json", settings)

    def _local_config(self, **settings: Any) -> None:
        _write_json(self.coord_dir / "coordinator.local.json", settings)

    def _static_graph(self) -> None:
        _write_json(self.repo / ".agent" / "graph.json", {"units": [{"id": "core"}]})

    def _sharded_graph(self) -> None:
        _write_json(self.repo / ".agent" / "graph.index.json", {"domains": [{"id": "core"}]})

    def _info(self) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _warnings_about(self, info: dict[str, Any], *needles: str) -> list[str]:
        return [w for w in info["config_warnings"] if any(n in w for n in needles)]


# ---------------------------------------------------------------------------
# AC1, AC2: defaults, backward compatibility and normalization (`info --json`)
# ---------------------------------------------------------------------------


class SpannercgConfigTests(_RepoCase):
    def test_ac1_defaults_keep_spannercg_off_and_static_graph_unchanged(self) -> None:
        defaults = self.cli.DEFAULT_CONFIG
        for key in NEW_KEYS:
            self.assertIn(key, defaults)
        self.assertEqual(defaults["code_graph_backend"], "auto")
        self.assertIsNone(defaults["spannercg_repo_id"])
        self.assertIs(defaults["spannercg_affected_tests"], False)

        info = self._info()
        self.assertEqual(info.get("code_graph_backend"), "auto")
        self.assertIn("spannercg_affected_tests", info)
        self.assertIs(info["spannercg_affected_tests"], False)
        self.assertIn("spannercg_present", info)
        self.assertIs(info["spannercg_present"], False)
        self.assertIn("spannercg_repo_id", info)
        self.assertIsNone(info["spannercg_repo_id"])
        self.assertIn("spannercg_orientation", info)
        self.assertIsNone(info["spannercg_orientation"])
        # A project that never heard of SpannerCG gets no warning of any kind.
        self.assertEqual(info["config_warnings"], [])
        self.assertEqual(info["semantic_graph_path"], ".agent/graph.json")
        self.assertIsNone(info["semantic_graph_check_cmd"])
        self.assertIs(info["semantic_graph_present"], False)
        self.assertIsNone(info["semantic_graph_detected_path"])
        self.assertIs(info["semantic_graph_sharded"], False)
        self.assertIsNone(info["semantic_graph_orientation"])

        # A sharded index is still found and described exactly as before.
        self._sharded_graph()
        sharded = self._info()
        self.assertEqual(sharded["config_warnings"], [])
        self.assertEqual(sharded["semantic_graph_path"], ".agent/graph.json")
        self.assertIs(sharded["semantic_graph_present"], True)
        self.assertEqual(sharded["semantic_graph_detected_path"], ".agent/graph.index.json")
        self.assertIs(sharded["semantic_graph_sharded"], True)
        self.assertEqual(sharded["semantic_graph_orientation"], SHARDED_ORIENTATION)
        self.assertIn("spannercg_present", sharded)
        self.assertIs(sharded["spannercg_present"], False)
        self.assertIsNone(sharded["spannercg_orientation"])

        # A single-file graph comes first, and is described exactly as before.
        self._static_graph()
        with_graph = self._info()
        self.assertEqual(with_graph["config_warnings"], [])
        self.assertEqual(with_graph["semantic_graph_path"], ".agent/graph.json")
        self.assertIsNone(with_graph["semantic_graph_check_cmd"])
        self.assertIs(with_graph["semantic_graph_present"], True)
        self.assertEqual(with_graph["semantic_graph_detected_path"], ".agent/graph.json")
        self.assertIs(with_graph["semantic_graph_sharded"], False)
        self.assertEqual(with_graph["semantic_graph_orientation"], STATIC_ORIENTATION)
        self.assertIs(with_graph["spannercg_present"], False)
        self.assertIsNone(with_graph["spannercg_repo_id"])
        self.assertIsNone(with_graph["spannercg_orientation"])

    def test_ac2_normalizes_values_and_local_layer_wins(self) -> None:
        self._config(
            code_graph_backend="  SpannerCG ",
            spannercg_repo_id="  acme/widget-api  ",
            spannercg_affected_tests=True,
        )
        info = self._info()
        self.assertEqual(info.get("code_graph_backend"), "spannercg")
        self.assertEqual(info.get("spannercg_repo_id"), "acme/widget-api")
        self.assertIs(info.get("spannercg_affected_tests"), True)
        self.assertIs(info.get("spannercg_present"), True)
        self.assertEqual(info["config_warnings"], [])

        # coordinator.local.json is the later layer: each of its values replaces the shared
        # one, while SpannerCG stays active.
        self._local_config(spannercg_repo_id="  local/widget-api ", spannercg_affected_tests=False)
        overridden = self._info()
        self.assertEqual(overridden.get("code_graph_backend"), "spannercg")
        self.assertEqual(overridden.get("spannercg_repo_id"), "local/widget-api")
        self.assertIs(overridden.get("spannercg_affected_tests"), False)
        self.assertIs(overridden.get("spannercg_present"), True)
        self.assertIn("local/widget-api", str(overridden.get("spannercg_orientation")))
        self.assertNotIn("acme/widget-api", str(overridden.get("spannercg_orientation")))
        self.assertEqual(overridden["config_warnings"], [])

        # The local backend replaces the shared one too.
        self._local_config(code_graph_backend="STATIC")
        local = self._info()
        self.assertEqual(local.get("code_graph_backend"), "static")
        self.assertIs(local.get("spannercg_present"), False)
        self.assertIsNone(local.get("spannercg_repo_id"))

        # A blank backend means the default, never an error and never a silent "off".
        self._local_config(code_graph_backend="   ")
        blank = self._info()
        self.assertEqual(blank.get("code_graph_backend"), "auto")
        self.assertIs(blank.get("spannercg_present"), True)
        self.assertEqual(self._warnings_about(blank, "code_graph_backend"), [])

    def test_ac2_invalid_values_warn_and_leave_spannercg_off(self) -> None:
        bad_settings: list[dict[str, Any]] = [
            {"code_graph_backend": "neo4j"},
            {"code_graph_backend": 7},
            {"code_graph_backend": ["spannercg"]},
            {"spannercg_repo_id": ""},
            {"spannercg_repo_id": "   "},
            {"spannercg_repo_id": 42},
            {"spannercg_repo_id": "acme\nwidget"},
            {"spannercg_affected_tests": "yes"},
            {"spannercg_affected_tests": 1},
        ]
        self._static_graph()
        for bad in bad_settings:
            (key,) = bad
            with self.subTest(bad=bad):
                self._config(**bad)
                info = self._info()
                self.assertEqual(len(self._warnings_about(info, key)), 1, info["config_warnings"])
                self.assertIn("spannercg_present", info)
                self.assertIs(info["spannercg_present"], False)
                self.assertIsNone(info["spannercg_repo_id"])
                self.assertIsNone(info["spannercg_orientation"])
                # The static tier keeps working whatever the SpannerCG settings say.
                self.assertIs(info["semantic_graph_present"], True)
                self.assertEqual(info["semantic_graph_orientation"], STATIC_ORIENTATION)
                if key == "spannercg_affected_tests":
                    self.assertIs(info["spannercg_affected_tests"], False)

    def test_ac2_invalid_backend_stays_off_even_when_spannercg_json_exists(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        self._config(code_graph_backend="neo4j", spannercg_repo_id="cfg-id")
        info = self._info()
        self.assertEqual(len(self._warnings_about(info, "code_graph_backend")), 1)
        self.assertIn("spannercg_present", info)
        self.assertIs(info["spannercg_present"], False)
        self.assertIsNone(info["spannercg_orientation"])


# ---------------------------------------------------------------------------
# AC3: detection and the Turn-1 MCP orientation (`info --json`)
# ---------------------------------------------------------------------------


class SpannercgDetectionTests(_RepoCase):
    def _assert_orientation(self, info: dict[str, Any], repo_id: str | None) -> str:
        text = str(info.get("spannercg_orientation") or "")
        for tool in MCP_TOOLS:
            self.assertIn(tool, text)
        self.assertIn("MCP", text)
        self.assertRegex(text, r"(?i)turn[- ]?1")
        # Native MCP tool calls are preferred over the CLI, never the other way round.
        self.assertRegex(text, r"(?i)\bprefer[^.]*\bnative MCP\b[^.]*\bover\b[^.]*\bCLI\b")
        self.assertNotRegex(text, r"(?i)\bprefer[^.]*\bCLI\b[^.]*\bover\b[^.]*\bMCP\b")
        self.assertIn("CLI", text)
        self.assertNotIn("\n", text)
        self.assertLessEqual(len(text), 700, "the orientation must stay compact")
        if repo_id is not None:
            self.assertIn(repo_id, text)
        return text

    def test_ac3_spannercg_json_at_repo_root_is_detected(self) -> None:
        _write_json(
            self.repo / "spannercg.json", {"repo_id": "widget-api-main", "exclude": ["vendor/**"]}
        )
        info = self._info()
        self.assertIs(info.get("spannercg_present"), True)
        self.assertEqual(info.get("spannercg_repo_id"), "widget-api-main")
        self._assert_orientation(info, "widget-api-main")
        self.assertEqual(self._warnings_about(info, "spannercg"), [])
        # Nothing static was added, so the static tier still reports absent.
        self.assertIs(info["semantic_graph_present"], False)
        self.assertIsNone(info["semantic_graph_orientation"])

    def test_ac3_repo_id_key_spellings_and_missing_id(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repoId": "widget-camel"})
        camel = self._info()
        self.assertIs(camel.get("spannercg_present"), True)
        self.assertEqual(camel.get("spannercg_repo_id"), "widget-camel")

        # `repo_id` is the first choice when both spellings are present.
        _write_json(self.repo / "spannercg.json", {"repoId": "camel", "repo_id": "snake"})
        self.assertEqual(self._info().get("spannercg_repo_id"), "snake")

        # A file with no usable id still counts as detected; the id is simply unknown.
        for unusable in ({}, {"repo_id": 123}, {"repo_id": "  "}, {"repo_id": "a\nb"}):
            with self.subTest(unusable=unusable):
                _write_json(self.repo / "spannercg.json", unusable)
                info = self._info()
                self.assertIs(info.get("spannercg_present"), True)
                self.assertIsNone(info.get("spannercg_repo_id"))
                self._assert_orientation(info, None)

    def test_ac3_only_the_repo_root_file_counts(self) -> None:
        _write_json(self.repo / "services" / "api" / "spannercg.json", {"repo_id": "nested"})
        info = self._info()
        self.assertIn("spannercg_present", info)
        self.assertIs(info["spannercg_present"], False)
        self.assertIsNone(info["spannercg_repo_id"])

    def test_ac3_configured_repo_id_detects_without_a_file_and_wins_over_it(self) -> None:
        self._config(spannercg_repo_id="cfg-widget")
        info = self._info()
        self.assertIs(info.get("spannercg_present"), True)
        self.assertEqual(info.get("spannercg_repo_id"), "cfg-widget")
        self._assert_orientation(info, "cfg-widget")

        _write_json(self.repo / "spannercg.json", {"repo_id": "file-widget"})
        both = self._info()
        self.assertEqual(both.get("spannercg_repo_id"), "cfg-widget")
        self.assertNotIn("file-widget", str(both.get("spannercg_orientation")))

    def test_ac3_static_backend_never_reports_spannercg(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        self._config(code_graph_backend="static", spannercg_repo_id="cfg-widget")
        self._static_graph()
        info = self._info()
        self.assertEqual(info.get("code_graph_backend"), "static")
        self.assertIn("spannercg_present", info)
        self.assertIs(info["spannercg_present"], False)
        self.assertIsNone(info["spannercg_repo_id"])
        self.assertIsNone(info["spannercg_orientation"])
        self.assertEqual(self._warnings_about(info, "spannercg"), [])
        self.assertEqual(info["semantic_graph_orientation"], STATIC_ORIENTATION)

    def test_ac3_spannercg_backend_is_on_without_a_file_and_says_what_is_missing(self) -> None:
        self._config(code_graph_backend="spannercg")
        info = self._info()
        self.assertIs(info.get("spannercg_present"), True)
        self.assertIsNone(info.get("spannercg_repo_id"))
        self._assert_orientation(info, None)
        notes = self._warnings_about(info, "code_graph_backend")
        self.assertEqual(len(notes), 1, info["config_warnings"])
        self.assertIn("spannercg.json", notes[0])
        self.assertIn("spannercg_repo_id", notes[0])

    def test_ac3_orientation_names_the_static_graph_as_the_fallback(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        self.assertNotIn(".agent/graph.json", str(self._info().get("spannercg_orientation")))
        self._static_graph()
        info = self._info()
        text = self._assert_orientation(info, "widget-api-main")
        self.assertIn(".agent/graph.json", text)
        # Both tiers are reported; SpannerCG does not hide the static graph from `info`.
        self.assertIs(info["semantic_graph_present"], True)
        self.assertEqual(info["semantic_graph_orientation"], STATIC_ORIENTATION)

    def test_ac3_unusable_spannercg_json_is_not_detected_and_warns(self) -> None:
        target = self.repo / "spannercg.json"
        outside = self.tmp / "outside.json"
        _write_json(outside, {"repo_id": "outside-repo"})

        def corrupt() -> None:
            target.write_text("{not json", encoding="utf-8")

        def not_an_object() -> None:
            target.write_text('["widget-api-main"]', encoding="utf-8")

        def a_directory() -> None:
            target.mkdir()

        def symlink_out_of_the_repo() -> None:
            target.symlink_to(outside)

        def broken_symlink() -> None:
            target.symlink_to(self.tmp / "no-such-file.json")

        def nested_too_deep_to_parse() -> None:
            target.write_text("[" * 50_000 + "]" * 50_000, encoding="utf-8")

        def symlink_to_itself() -> None:
            target.symlink_to(target.name)

        for make in (
            corrupt,
            not_an_object,
            a_directory,
            symlink_out_of_the_repo,
            nested_too_deep_to_parse,
            symlink_to_itself,
            broken_symlink,
        ):
            with self.subTest(case=make.__name__):
                if target.is_symlink() or target.is_file():
                    target.unlink()
                elif target.is_dir():
                    target.rmdir()
                make()
                info = self._info()
                self.assertIn("spannercg_present", info)
                self.assertIs(info["spannercg_present"], False)
                self.assertIsNone(info["spannercg_repo_id"])
                self.assertIsNone(info["spannercg_orientation"])
                self.assertNotIn("outside-repo", json.dumps(info))
                notes = self._warnings_about(info, "spannercg.json")
                self.assertEqual(len(notes), 1, info["config_warnings"])

        # An explicit id still turns SpannerCG on, and the broken file is still reported.
        target.unlink()
        corrupt()
        self._config(spannercg_repo_id="cfg-widget")
        info = self._info()
        self.assertIs(info.get("spannercg_present"), True)
        self.assertEqual(info.get("spannercg_repo_id"), "cfg-widget")
        self.assertEqual(len(self._warnings_about(info, "spannercg.json")), 1)


# ---------------------------------------------------------------------------
# AC4: `spawn-reviewer` brief injection
# ---------------------------------------------------------------------------


def _brief_part(sent_prompt: str) -> str:
    """The brief without the completion callback, whose commands hold checkout paths."""
    return sent_prompt.split("\n---\n## Mandatory Reviewer Completion Callback", 1)[0]


class SpannercgSpawnReviewerTests(_RepoCase):
    # Settings of the host session. A test must not reach the host's model service or its
    # real `agentapi`, so they are all removed for the length of one command.
    _HOST_SESSION_VARS = (
        "ANTIGRAVITY_LS_ADDRESS",
        "ANTIGRAVITY_CSRF_TOKEN",
        "ANTIGRAVITY_APP_DATA_DIR",
        "ANTIGRAVITY_EXECUTABLE_DATA_DIR",
        "ANTIGRAVITY_CONVERSATION_ID",
        "COORDINATOR_DEV_MODEL",
    )

    def _spawn(
        self, prompt: str, *, role: str = "adv-rev", agentapi: bool = True
    ) -> tuple[dict[str, Any], str | None]:
        """Run `spawn-reviewer`. Returns (payload, prompt sent to the new worker or None).

        Nothing inside the CLI is replaced. A stand-in `agentapi` program on PATH writes
        down the brief it is given. The model is named with `--model`, so no model service
        is asked. With `agentapi=False` no `agentapi` can be found anywhere, and `--model
        inherit` asks for the hand-back to `invoke_subagent` as well.
        """
        bin_dir = self.tmp / "agent-bin"
        bin_dir.mkdir(exist_ok=True)
        home = self.tmp / "home"
        home.mkdir(exist_ok=True)
        args_file = self.tmp / "agentapi-args.txt"
        sent_file = self.tmp / "agentapi-brief.txt"
        for leftover in (args_file, sent_file):
            leftover.unlink(missing_ok=True)
        stand_in = bin_dir / "agentapi"
        stand_in.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' \"$1\" \"$2\" > '{args_file}'\n"
            'for last in "$@"; do :; done\n'
            f"printf '%s' \"$last\" > '{sent_file}'\n"
            'echo \'{"response": {"newConversation": {"conversationId": "conv-test-0001"}}}\'\n',
            encoding="utf-8",
        )
        stand_in.chmod(0o755)
        path = _path_without("agentapi")
        if agentapi:
            path = f"{bin_dir}{os.pathsep}{path}"
        model = "claude-sonnet-4" if agentapi else "inherit"

        with mock.patch.dict(os.environ, {"PATH": path, "HOME": str(home)}):
            for name in self._HOST_SESSION_VARS:
                os.environ.pop(name, None)
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "spawn-reviewer",
                    "--issue",
                    "208",
                    "--role",
                    role,
                    "--dev-model",
                    "gemini-2.5-pro",
                    "--model",
                    model,
                    "--prompt",
                    prompt,
                    "--json",
                ],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        if not sent_file.exists():
            return payload, None
        self.assertEqual(
            args_file.read_text(encoding="utf-8").splitlines(),
            ["new-conversation", "--model=claude-sonnet-4"],
        )
        return payload, sent_file.read_text(encoding="utf-8")

    def test_ac4_injects_spannercg_orientation_for_both_reviewer_roles(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        orientation = self._info().get("spannercg_orientation")
        self.assertTrue(orientation)
        for role in ("test-rev", "adv-rev"):
            with self.subTest(role=role):
                payload, sent = self._spawn(f"Audit {role} scope.", role=role)
                assert sent is not None
                self.assertIs(payload.get("dispatched"), True)
                self.assertIs(payload.get("spannercg_present"), True)
                self.assertEqual(payload.get("spannercg_repo_id"), "widget-api-main")
                self.assertEqual(payload.get("spannercg_orientation"), orientation)
                self.assertTrue(
                    sent.startswith(f"{SPANNERCG_HEADING}\n{orientation}\n\nAudit {role} scope.\n"),
                    sent[:400],
                )
                self.assertEqual(sent.count(SPANNERCG_HEADING), 1)
                self.assertNotIn(STATIC_HEADING, sent)
                self.assertIsNone(payload.get("semantic_graph_path"))

    def test_ac4_spannercg_replaces_the_static_section_but_names_its_path(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        self._static_graph()
        payload, sent = self._spawn("Review PR #208.")
        assert sent is not None
        self.assertTrue(sent.startswith(f"{SPANNERCG_HEADING}\n"), sent[:200])
        self.assertNotIn(STATIC_HEADING, sent)
        self.assertNotIn(STATIC_ORIENTATION, sent)
        self.assertIn(".agent/graph.json", sent)
        # The payload still tells the Coordinator about the static graph.
        self.assertEqual(payload.get("semantic_graph_path"), ".agent/graph.json")
        self.assertEqual(payload.get("semantic_graph_orientation"), STATIC_ORIENTATION)
        self.assertIs(payload.get("spannercg_present"), True)

    def test_ac4_falls_back_to_the_static_graph_section_when_spannercg_is_absent(self) -> None:
        self._static_graph()
        expected_start = f"{STATIC_HEADING}\n{STATIC_ORIENTATION}\n\nReview PR #208.\n"
        cases: list[tuple[str, dict[str, Any], bool]] = [
            ("no spannercg at all", {}, False),
            ("static backend with spannercg.json", {"code_graph_backend": "static"}, True),
        ]
        for label, settings, with_file in cases:
            with self.subTest(case=label):
                self._config(**settings)
                if with_file:
                    _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
                payload, sent = self._spawn("Review PR #208.")
                assert sent is not None
                self.assertTrue(sent.startswith(expected_start), sent[:400])
                self.assertNotIn("spannercg", _brief_part(sent).lower())
                self.assertIn("spannercg_present", payload)
                self.assertIs(payload["spannercg_present"], False)
                self.assertIn("spannercg_orientation", payload)
                self.assertIsNone(payload["spannercg_orientation"])
                self.assertIsNone(payload.get("spannercg_repo_id"))
                self.assertEqual(payload.get("semantic_graph_path"), ".agent/graph.json")

    def test_ac4_leaves_the_prompt_untouched_when_no_graph_exists(self) -> None:
        payload, sent = self._spawn("Review PR #208.")
        assert sent is not None
        self.assertTrue(sent.startswith("Review PR #208.\n"), sent[:200])
        self.assertNotIn("Turn-1", sent)
        self.assertIn("spannercg_present", payload)
        self.assertIs(payload["spannercg_present"], False)
        self.assertIsNone(payload["spannercg_orientation"])
        self.assertIsNone(payload.get("semantic_graph_path"))

    def test_ac4_does_not_inject_a_second_time(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        self._static_graph()
        orientation = str(self._info().get("spannercg_orientation") or "")
        self.assertIn("spannercg_explore", orientation)
        prompt = f"{SPANNERCG_HEADING}\n{orientation}\n\nReview PR #208."
        payload, sent = self._spawn(prompt)
        assert sent is not None
        self.assertEqual(sent.count(SPANNERCG_HEADING), 1)
        self.assertEqual(sent.count("spannercg_explore"), 1)
        self.assertTrue(sent.startswith(prompt + "\n"), sent[:400])
        # The static section is not added on top of a brief that already has SpannerCG.
        self.assertNotIn(STATIC_HEADING, sent)
        self.assertIs(payload.get("spannercg_present"), True)

    def test_ac4_an_incidental_tool_mention_still_gets_the_orientation(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        orientation = str(self._info().get("spannercg_orientation") or "")
        self.assertIn("spannercg_explore", orientation)
        # The brief names one tool in passing. It holds no orientation, so it must get one.
        prompt = "Review the spannercg_explore client."
        payload, sent = self._spawn(prompt)
        assert sent is not None
        self.assertTrue(
            sent.startswith(f"{SPANNERCG_HEADING}\n{orientation}\n\n{prompt}\n"), sent[:400]
        )
        self.assertEqual(sent.count(SPANNERCG_HEADING), 1)
        self.assertIn("widget-api-main", _brief_part(sent))
        for tool in MCP_TOOLS:
            self.assertIn(tool, _brief_part(sent))
        self.assertIs(payload.get("spannercg_present"), True)

    def test_ac4_fallback_payload_carries_the_spannercg_fields(self) -> None:
        _write_json(self.repo / "spannercg.json", {"repo_id": "widget-api-main"})
        orientation = self._info().get("spannercg_orientation")
        payload, sent = self._spawn("Audit PR #208.", agentapi=False)
        self.assertIsNone(sent)
        self.assertIs(payload["dispatched"], False)
        self.assertEqual(payload["fallback"], "invoke_subagent")
        self.assertIs(payload.get("spannercg_present"), True)
        self.assertEqual(payload.get("spannercg_repo_id"), "widget-api-main")
        self.assertTrue(orientation)
        self.assertEqual(payload.get("spannercg_orientation"), orientation)


# ---------------------------------------------------------------------------
# AC5, AC6: opt-in advisory affected-test discovery in `verify-gate`
# ---------------------------------------------------------------------------


class SpannercgAffectedTestsGateTests(_RepoCase):
    ODD_NAME = "src/odd name;$(touch pwned).py"
    # Two committed files a query answer must never be allowed to name: one whose name
    # holds a control character, and a link to a test file kept outside the repository.
    BELL_NAME = "tests/test_bell\x07.py"
    LINK_NAME = "tests/test_link.py"
    # A committed file at the repository root whose name starts like an option.
    DASH_NAME = "--example.py"
    # Committed test files with long paths. All of them together are too long for one
    # environment value, which Linux limits to 128 KiB; a few of them fit easily.
    BIG_COUNT = 180
    ENV_VALUE_LIMIT_BYTES = 131_072
    # The stand-in for a hung program ends on its own after this long, with no output. A
    # caller that enforces no time limit therefore gets a late empty answer, not a timeout,
    # and the test fails instead of hanging.
    HANG_SECONDS = 20
    head: str

    @classmethod
    def _commit_fixture(cls) -> None:
        # The base holds spannercg.json and the test files. The branch adds three files.
        commit_file(cls.repo, "spannercg.json", '{"repo_id": "widget-api-main"}\n', "base")
        commit_file(cls.repo, "tests/test_other.py", "def test_other():\n    pass\n", "base")
        commit_file(cls.repo, cls.BELL_NAME, "def test_bell():\n    pass\n", "base: bell")
        outside = cls.repo.parent / "outside_test.py"
        outside.write_text("def test_outside():\n    pass\n", encoding="utf-8")
        (cls.repo / cls.LINK_NAME).symlink_to(outside)
        git(cls.repo, "add", "--", cls.LINK_NAME)
        git(cls.repo, "commit", "-q", "-m", "base: link")
        commit_file(cls.repo, cls.DASH_NAME, "def test_dash():\n    pass\n", "base: dash")
        for rel in cls._big_paths():
            target = cls.repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("", encoding="utf-8")
        git(cls.repo, "add", "--", "tests/big")
        git(cls.repo, "commit", "-q", "-m", "base: long paths")
        set_origin_main(cls.repo, "HEAD")
        commit_file(cls.repo, "src/app.py", "print('hi')\n", "feat: app")
        commit_file(cls.repo, cls.ODD_NAME, "print('odd')\n", "feat: odd name")
        cls.head = commit_file(
            cls.repo, "tests/test_app.py", "def test_app():\n    pass\n", "test: app"
        )

    def setUp(self) -> None:
        super().setUp()
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self.calls = self.tmp / "spannercg-calls.txt"
        self.env_file = self.tmp / "gate-env.txt"
        self.pid_file = self.tmp / "spannercg.pid"
        # The gate writes down what it was given, so a test can read the gate's environment.
        self.gate_cmd = f"printf '%s' \"${{COORD_AFFECTED_TESTS-UNSET}}\" > '{self.env_file}'"

    def _fake_spannercg(self, body: str) -> None:
        """A stand-in `spannercg` that records its folder and arguments, then runs `body`."""
        script = self.bin_dir / "spannercg"
        script.write_text(
            f"#!/bin/sh\nprintf '%s\\n' \"$PWD\" \"$@\" > '{self.calls}'\n{body}\n",
            encoding="utf-8",
        )
        script.chmod(0o755)

    @classmethod
    def _big_paths(cls) -> list[str]:
        deep = "/".join(letter * 200 for letter in "def")
        return [f"tests/big/{deep}/test_{i:03d}_{'g' * 200}.py" for i in range(cls.BIG_COUNT)]

    def _hangs(self) -> None:
        """A stand-in that writes its process id, then stays silent for HANG_SECONDS."""
        self._fake_spannercg(f"echo $$ > '{self.pid_file}'\nexec sleep {self.HANG_SECONDS}")

    def _prints(self, text: str, exit_code: int = 0) -> None:
        out_file = self.tmp / "spannercg-stdout.txt"
        out_file.write_text(text, encoding="utf-8")
        self._fake_spannercg(f"cat '{out_file}'\nexit {exit_code}")

    def _gate(
        self, *extra: str, with_bin: bool = True, env: dict[str, str] | None = None
    ) -> dict[str, Any]:
        for leftover in (self.calls, self.env_file):
            leftover.unlink(missing_ok=True)
        path = _path_without_spannercg()
        if with_bin:
            path = f"{self.bin_dir}{os.pathsep}{path}"
        with mock.patch.dict(os.environ, {"PATH": path, **(env or {})}):
            _code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "verify-gate", "--issue", "208", "--json", *extra],
            )
        self.assertTrue(out.strip(), err)
        return json.loads(out)

    def _gate_env(self) -> str:
        self.assertTrue(self.env_file.is_file(), "the configured gate command did not run")
        return self.env_file.read_text(encoding="utf-8")

    def _query(
        self,
        changed_files: list[str] | None = None,
        *,
        with_bin: bool = True,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        """Call the public query function directly, with the stand-in program on PATH."""
        self.assertTrue(
            hasattr(self.wf, "query_spannercg_affected_tests"),
            "coord_lib.workflow_profiles.query_spannercg_affected_tests is missing",
        )
        self.calls.unlink(missing_ok=True)
        path = _path_without_spannercg()
        if with_bin:
            path = f"{self.bin_dir}{os.pathsep}{path}"
        files = ["src/app.py"] if changed_files is None else changed_files
        with mock.patch.dict(os.environ, {"PATH": path}):
            if timeout_seconds is None:
                result = self.wf.query_spannercg_affected_tests(self.repo, files)
            else:
                result = self.wf.query_spannercg_affected_tests(
                    self.repo, files, timeout_seconds=timeout_seconds
                )
        self.assertIsInstance(result, dict)
        return result

    def _assert_hung_program_was_stopped(self) -> None:
        pid = int(self.pid_file.read_text(encoding="utf-8").strip())
        with self.assertRaises(ProcessLookupError, msg="the hung program was left running"):
            os.kill(pid, 0)

    def _affected(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.assertIn("spannercg_affected", payload)
        affected = payload["spannercg_affected"]
        self.assertIsInstance(affected, dict)
        return affected

    def _assert_gate_ran_as_configured(self, payload: dict[str, Any]) -> None:
        self.assertIs(payload["passed"], True, payload.get("output_tail"))
        self.assertEqual(payload["command_exit_code"], 0)
        self.assertEqual(payload["gate_command"], self.gate_cmd)
        self.assertIsNone(payload["scoped_gate_pattern"])
        self.assertIs(payload["receipt_recorded"], True)
        self.assertEqual(payload["head_oid"], self.head)

    def test_ac5_flag_off_never_runs_spannercg(self) -> None:
        self._prints('["tests/test_app.py"]')
        for label, settings in (
            ("default", {}),
            ("explicit false", {"spannercg_affected_tests": False}),
            ("invalid value fails closed", {"spannercg_affected_tests": "yes"}),
        ):
            with self.subTest(case=label):
                self._config(gate_command=self.gate_cmd, **settings)
                payload = self._gate()
                affected = self._affected(payload)
                self.assertIs(affected["enabled"], False)
                self.assertEqual(affected["status"], "disabled")
                self.assertEqual(affected["tests"], [])
                self.assertFalse(self.calls.exists(), "spannercg ran although the flag is off")
                self.assertEqual(self._gate_env(), "UNSET")
                self._assert_gate_ran_as_configured(payload)

    def test_ac5_enabled_reports_tests_and_exports_them_to_the_gate(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        want = ["tests/test_app.py", "tests/test_other.py"]
        self._prints(json.dumps(want))
        payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        affected = self._affected(payload)
        self.assertIs(affected["enabled"], True)
        self.assertEqual(affected["status"], "ok")
        self.assertEqual(affected["tests"], want)
        self.assertEqual(self._gate_env(), "\n".join(want))
        self._assert_gate_ran_as_configured(payload)
        self.assertEqual(
            payload["changed_files"], ["src/app.py", self.ODD_NAME, "tests/test_app.py"]
        )
        # One call, from the worktree, with every changed file as its own argument: the odd
        # name reaches the program whole, and no shell ever expands it.
        self.assertEqual(
            self.calls.read_text(encoding="utf-8").splitlines(),
            [str(self.repo), "affected", "src/app.py", self.ODD_NAME, "tests/test_app.py"],
        )
        self.assertFalse((self.repo / "pwned").exists())

    def test_ac5_query_function_reads_the_three_answer_shapes(self) -> None:
        want = ["tests/test_app.py", "tests/test_other.py"]
        answers: list[tuple[str, str, list[str]]] = [
            ("json array", '["tests/test_app.py", "tests/test_other.py"]', want),
            ("tests object", '{"tests": ["tests/test_app.py", "tests/test_other.py"]}', want),
            ("lines", "./tests/test_app.py\n\n  tests/test_other.py  \n", want),
            (
                "repeats are dropped, order kept",
                '["tests/test_other.py", "./tests/test_other.py"]',
                want[1:],
            ),
            ("nothing printed", "", []),
            ("empty array", "[]", []),
            ("empty tests object", '{"tests": []}', []),
        ]
        for label, stdout, want_tests in answers:
            with self.subTest(answer=label):
                self._prints(stdout)
                result = self._query()
                self.assertEqual(result["status"], "ok")
                self.assertEqual(result["tests"], want_tests)
                self.assertEqual(
                    self.calls.read_text(encoding="utf-8").splitlines(),
                    [str(self.repo), "affected", "src/app.py"],
                )

    def test_ac5_query_function_passes_changed_files_as_plain_paths(self) -> None:
        self._prints("[]")
        # A changed file whose name starts with a dash must not be read as an option.
        result = self._query(["-rf.py", "--collect-only", "src/app.py"])
        self.assertEqual(result["status"], "ok")
        self.assertEqual(
            self.calls.read_text(encoding="utf-8").splitlines(),
            [str(self.repo), "affected", "./-rf.py", "./--collect-only", "src/app.py"],
        )

        # With nothing changed, or more files than one command line should carry, the
        # program is not started at all.
        self.assertTrue(hasattr(self.wf, "SPANNERCG_AFFECTED_MAX_FILES"))
        too_many = [f"src/f{i}.py" for i in range(self.wf.SPANNERCG_AFFECTED_MAX_FILES + 1)]
        for label, files in (("none", []), ("too many", too_many)):
            with self.subTest(files=label):
                skipped = self._query(files)
                self.assertEqual(skipped["status"], "skipped")
                self.assertEqual(skipped["tests"], [])
                self.assertFalse(self.calls.exists())

    def test_ac5_empty_result_is_ok_but_exports_nothing(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        self._prints("[]")
        payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "ok")
        self.assertEqual(affected["tests"], [])
        self.assertTrue(self.calls.exists(), "the query was expected to run")
        # Unset means "run everything". An empty value could be read as "run nothing".
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)

    def test_ac5_never_queries_when_spannercg_is_not_the_active_backend(self) -> None:
        self._prints('["tests/test_app.py"]')
        self._config(
            gate_command=self.gate_cmd, spannercg_affected_tests=True, code_graph_backend="static"
        )
        payload = self._gate()
        affected = self._affected(payload)
        self.assertIs(affected["enabled"], True)
        self.assertEqual(affected["status"], "inactive")
        self.assertEqual(affected["tests"], [])
        self.assertFalse(self.calls.exists())
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)

    def test_ac5_skip_command_does_not_query(self) -> None:
        self._prints('["tests/test_app.py"]')
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        payload = self._gate("--skip-command")
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "skipped")
        self.assertEqual(affected["tests"], [])
        self.assertFalse(self.calls.exists())
        self.assertFalse(self.env_file.exists())

    def test_ac6_every_failure_falls_back_to_the_configured_gate(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        cases: list[tuple[str, str, int]] = [
            ("non-zero exit", '["tests/test_app.py"]', 3),
            ("not a list of paths", "ERROR: graph is not ready, run index first", 0),
            ("one unsafe path", '["tests/test_app.py", "../outside_test.py"]', 0),
            ("existing file with a control character", json.dumps([self.BELL_NAME]), 0),
            ("link to a file outside the repository", json.dumps([self.LINK_NAME]), 0),
            ("existing dash-named file behind ./", json.dumps([f"./{self.DASH_NAME}"]), 0),
            ("existing file plus a trailing newline", json.dumps(["tests/test_app.py\n"]), 0),
            ("json nested too deep to parse", "[" * 50_000 + "]" * 50_000, 0),
        ]
        # Both odd files really exist, so only a check of the name or of where the path
        # leads can refuse them.
        self.assertTrue((self.repo / self.BELL_NAME).is_file())
        self.assertTrue((self.repo / self.LINK_NAME).is_file())
        self.assertTrue((self.repo / self.DASH_NAME).is_file())
        for label, stdout, exit_code in cases:
            with self.subTest(case=label):
                self._prints(stdout, exit_code)
                payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
                affected = self._affected(payload)
                self.assertIs(affected["enabled"], True)
                self.assertEqual(affected["status"], "error")
                # A partly bad answer is not trusted in part.
                self.assertEqual(affected["tests"], [])
                self.assertTrue(str(affected.get("detail") or "").strip())
                self.assertTrue(self.calls.exists(), "the query was expected to run")
                # A value inherited from an outer run must not reach the gate either.
                self.assertEqual(self._gate_env(), "UNSET")
                self._assert_gate_ran_as_configured(payload)

    def test_ac6_query_function_refuses_every_unusable_answer(self) -> None:
        good = '["tests/test_app.py"]'
        cases: list[tuple[str, str, int]] = [
            ("non-zero exit with a good answer", good, 3),
            ("prose instead of paths", "ERROR: graph is not ready, run index first", 0),
            ("broken json", '["tests/test_app.py"', 0),
            ("object without tests", '{"error": "repo not indexed"}', 0),
            ("tests is not a list", '{"tests": "tests/test_app.py"}', 0),
            ("entry is not a string", '["tests/test_app.py", 7]', 0),
            ("json scalar", "7", 0),
            ("parent traversal", '["tests/test_app.py", "../outside_test.py"]', 0),
            ("traversal inside the path", '["tests/../tests/test_app.py"]', 0),
            ("absolute path", f'["{self.repo}/tests/test_app.py"]', 0),
            ("home path", '["~/tests/test_app.py"]', 0),
            ("backslash path", '["tests\\\\test_app.py"]', 0),
            ("option-like entry", '["--collect-only"]', 0),
            ("control character", '["tests/test_app.py\\u0007"]', 0),
            ("existing file with a control character", json.dumps([self.BELL_NAME]), 0),
            ("existing control-character file as a line", f"{self.BELL_NAME}\n", 0),
            ("link to a file outside the repository", json.dumps([self.LINK_NAME]), 0),
            ("outside link beside a good path", f"tests/test_app.py\n{self.LINK_NAME}\n", 0),
            ("blank entry", '["tests/test_app.py", "  "]', 0),
            ("missing file", '["tests/test_app.py", "tests/test_missing.py"]', 0),
            ("a directory, not a file", '["tests"]', 0),
            ("a line that is not a file", "tests/test_app.py\nNo other tests affected.\n", 0),
            # Each of these names a file that exists once the entry is tidied up, so only
            # a check of the entry as given, and of the path as exported, can refuse it.
            ("existing dash-named file behind ./", json.dumps([f"./{self.DASH_NAME}"]), 0),
            ("existing dash-named file as a line", f"./{self.DASH_NAME}\n", 0),
            ("existing file plus a trailing newline", json.dumps(["tests/test_app.py\n"]), 0),
            ("existing file plus a trailing space", json.dumps(["tests/test_app.py "]), 0),
            ("existing file after a leading tab", json.dumps(["\ttests/test_app.py"]), 0),
            ("json nested too deep to parse", "[" * 50_000 + "]" * 50_000, 0),
            ("json object nested too deep", '{"tests":' * 50_000 + "[]" + "}" * 50_000, 0),
        ]
        for label, stdout, exit_code in cases:
            with self.subTest(case=label):
                self._prints(stdout, exit_code)
                result = self._query()
                self.assertEqual(result["status"], "error")
                self.assertEqual(result["tests"], [])
                self.assertTrue(str(result.get("detail") or "").strip())
                self.assertTrue(self.calls.exists(), "the query was expected to run")

        with self.subTest(case="program not installed"):
            missing = self._query(with_bin=False)
            self.assertEqual(missing["status"], "unavailable")
            self.assertEqual(missing["tests"], [])
            self.assertTrue(str(missing.get("detail") or "").strip())

    def test_ac6_answer_too_large_for_the_gate_environment_is_discarded_whole(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        big = self._big_paths()
        self.assertTrue(all((self.repo / rel).is_file() for rel in big))
        self.assertGreater(len("\n".join(big).encode("utf-8")), self.ENV_VALUE_LIMIT_BYTES)

        # Every path is a real test file, so the answer is valid. It is only too long to
        # hand over: exporting it would stop the gate command from starting at all.
        self._prints(json.dumps(big))
        payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "error")
        self.assertEqual(affected["tests"], [], "a list that cannot be passed is not cut short")
        self.assertRegex(str(affected.get("detail") or ""), r"(?i)too large")
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)

        # A list that fits is still passed on whole.
        some = big[:20]
        self._prints(json.dumps(some))
        payload = self._gate()
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "ok")
        self.assertEqual(affected["tests"], some)
        self.assertEqual(self._gate_env(), "\n".join(some))
        self._assert_gate_ran_as_configured(payload)

    def test_ac6_query_function_never_raises_when_its_scratch_file_fails(self) -> None:
        self._prints('["tests/test_app.py"]')
        no_space = OSError(28, "No space left on device")
        with mock.patch("tempfile.TemporaryFile", side_effect=no_space):
            result = self._query()
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["tests"], [])
        self.assertTrue(str(result.get("detail") or "").strip())

    def test_ac6_scratch_file_failure_in_the_query_leaves_the_gate_running(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        self._prints('["tests/test_app.py"]')
        real_temporary_file = tempfile.TemporaryFile
        calls: list[int] = []

        def first_call_fails(*args: Any, **kwargs: Any) -> Any:
            # The query asks for its scratch file before the gate command asks for its own.
            calls.append(1)
            if len(calls) == 1:
                raise OSError(28, "No space left on device")
            return real_temporary_file(*args, **kwargs)

        with mock.patch("tempfile.TemporaryFile", side_effect=first_call_fails):
            payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        self.assertGreaterEqual(len(calls), 2, "the gate command was expected to run too")
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "error")
        self.assertEqual(affected["tests"], [])
        self.assertTrue(str(affected.get("detail") or "").strip())
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)

    def test_ac6_detection_failure_in_the_checkout_leaves_the_gate_running(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        self._prints('["tests/test_app.py"]')
        # A static graph file nested too deeply to parse makes detection itself fail.
        graph = self.repo / ".agent" / "graph.json"
        graph.parent.mkdir()
        graph.write_text("[" * 50_000 + "]" * 50_000, encoding="utf-8")
        payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        affected = self._affected(payload)
        self.assertIs(affected["enabled"], True)
        self.assertEqual(affected["status"], "error")
        self.assertEqual(affected["tests"], [])
        self.assertTrue(str(affected.get("detail") or "").strip())
        self.assertFalse(self.calls.exists(), "no query is made when detection failed")
        self.assertEqual(self._gate_env(), "UNSET")
        # The graph file is not committed, so this run records no receipt; the gate
        # command itself must still run and pass.
        self.assertIs(payload["passed"], True, payload.get("output_tail"))
        self.assertEqual(payload["command_exit_code"], 0)
        self.assertEqual(payload["gate_command"], self.gate_cmd)

    def test_ac6_missing_program_falls_back_to_the_configured_gate(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        payload = self._gate(with_bin=False, env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        affected = self._affected(payload)
        self.assertIs(affected["enabled"], True)
        self.assertEqual(affected["status"], "unavailable")
        self.assertEqual(affected["tests"], [])
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)

    def test_ac6_timeout_falls_back_and_stops_the_program(self) -> None:
        self._config(gate_command=self.gate_cmd, spannercg_affected_tests=True)
        self._hangs()
        self.assertTrue(
            hasattr(self.wf, "SPANNERCG_AFFECTED_TIMEOUT_SECONDS"),
            "coord_lib.workflow_profiles.SPANNERCG_AFFECTED_TIMEOUT_SECONDS is missing",
        )
        self.assertGreater(self.wf.SPANNERCG_AFFECTED_TIMEOUT_SECONDS, 0)
        self.assertLessEqual(self.wf.SPANNERCG_AFFECTED_TIMEOUT_SECONDS, 30, "keep it short")

        started = time.monotonic()
        with mock.patch.object(self.wf, "SPANNERCG_AFFECTED_TIMEOUT_SECONDS", 0.5):
            payload = self._gate(env={"COORD_AFFECTED_TESTS": "stale/test_leak.py"})
        elapsed = time.monotonic() - started
        affected = self._affected(payload)
        self.assertEqual(affected["status"], "timeout")
        self.assertEqual(affected["tests"], [])
        self.assertTrue(str(affected.get("detail") or "").strip())
        self.assertEqual(self._gate_env(), "UNSET")
        self._assert_gate_ran_as_configured(payload)
        self.assertLess(elapsed, self.HANG_SECONDS / 2, "a hung query must not hold the gate")
        self._assert_hung_program_was_stopped()

    def test_ac6_query_function_honors_its_own_time_limit(self) -> None:
        self._hangs()
        started = time.monotonic()
        result = self._query(timeout_seconds=0.3)
        self.assertLess(time.monotonic() - started, self.HANG_SECONDS / 2)
        self.assertEqual(result["status"], "timeout")
        self.assertEqual(result["tests"], [])
        self.assertTrue(str(result.get("detail") or "").strip())
        self.assertEqual(
            self.calls.read_text(encoding="utf-8").splitlines(),
            [str(self.repo), "affected", "src/app.py"],
        )
        self._assert_hung_program_was_stopped()

    def test_ac6_a_failing_gate_still_fails_when_the_query_succeeds(self) -> None:
        self._config(gate_command="exit 7", spannercg_affected_tests=True)
        self._prints('["tests/test_app.py"]')
        payload = self._gate()
        self.assertEqual(self._affected(payload)["status"], "ok")
        self.assertIs(payload["passed"], False)
        self.assertEqual(payload["command_exit_code"], 7)
        self.assertIs(payload["receipt_recorded"], False)

    def test_ac6_scoped_gates_are_chosen_the_same_way_with_or_without_an_answer(self) -> None:
        scoped_marker = self.tmp / "scoped-ran.txt"
        scoped_cmd = f"printf '%s' \"${{COORD_AFFECTED_TESTS-UNSET}}\" > '{scoped_marker}'"
        self._config(
            gate_command=self.gate_cmd,
            scoped_gates={"src/**, tests/**": scoped_cmd},
            spannercg_affected_tests=True,
        )
        for label, stdout, want_status, want_env in (
            ("answer", '["tests/test_app.py"]', "ok", "tests/test_app.py"),
            ("no answer", "ERROR: graph is not ready", "error", "UNSET"),
        ):
            with self.subTest(case=label):
                scoped_marker.unlink(missing_ok=True)
                self._prints(stdout)
                payload = self._gate()
                self.assertEqual(self._affected(payload)["status"], want_status)
                self.assertEqual(payload["scoped_gate_pattern"], "src/**, tests/**")
                self.assertEqual(payload["gate_command"], scoped_cmd)
                self.assertIs(payload["passed"], True)
                self.assertEqual(scoped_marker.read_text(encoding="utf-8"), want_env)
                self.assertFalse(self.env_file.exists(), "the full gate ran beside the scoped one")


# ---------------------------------------------------------------------------
# AC8: the playbook documents the 3-tier model within the size caps
# ---------------------------------------------------------------------------


class SpannercgDocsTests(unittest.TestCase):
    def _ref(self, name: str) -> str:
        text = (REFS_DIR / name).read_text(encoding="utf-8")
        self.assertLessEqual(len(text.encode("utf-8")), REF_LIMIT, name)
        return text

    def test_ac8_playbook_documents_the_three_tier_graph_model(self) -> None:
        playbook = self._ref("agent-optimized-dev.md")
        for token in (
            ".agent/graph.json",
            ".agent/graph.index.json",
            "SpannerCG",
            "spannercg.json",
            *NEW_KEYS,
            *MCP_TOOLS,
            "spannercg_present",
            "spannercg affected",
            "COORD_AFFECTED_TESTS",
        ):
            self.assertIn(token, playbook, f"agent-optimized-dev.md missing {token}")
        for tier in ("Tier 1", "Tier 2", "Tier 3"):
            self.assertIn(tier, playbook, f"agent-optimized-dev.md missing {tier}")
        # The static graph stays the default, and the affected list never narrows the gate.
        self.assertRegex(playbook, r"(?i)optional")
        self.assertRegex(playbook, r"(?i)advisory")

    def test_ac8_setup_reference_lists_the_new_settings_and_info_fields(self) -> None:
        setup = self._ref("setup-and-backends.md")
        for token in (*NEW_KEYS, "spannercg_present", "spannercg_orientation"):
            self.assertIn(token, setup, f"setup-and-backends.md missing {token}")

    def test_ac8_skill_md_stays_within_its_cap(self) -> None:
        text = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
        body = text.split("---\n", 2)[2] if text.startswith("---\n") else text
        self.assertLessEqual(len(body.encode("utf-8")), SKILL_BODY_LIMIT)


if __name__ == "__main__":
    unittest.main()
