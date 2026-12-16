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

"""Issue #179: `coord_cli.py wave-review --json`, the structured wave review payload."""

from __future__ import annotations

import atexit
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import commit_file, git, load_cli, make_repo, run_cli, write_config

EARLY = "2026-05-01T00:00:00Z"
FINDING_TS = "2026-06-01T00:00:00Z"
AFTER_FINDING = "2026-06-02T00:00:00Z"
TIERS = ["must_read", "skim", "collapsed"]
TOP_LEVEL_KEYS = {
    "ok",
    "schema_version",
    "base",
    "head",
    "merge_base",
    "wave",
    "workflow_profile",
    "summary",
    "line_breakdown",
    "wave_brief",
    "files",
    "lineage",
    "acceptance",
    "by_risk",
    "by_ticket",
    "virtual_files",
    "review_status",
}


def _commit(repo: Path, files: dict[str, str], message: str, *, date: str = EARLY) -> str:
    for rel, content in files.items():
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        git(repo, "add", "--", rel)
    env = {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date}
    subprocess.run(
        ["git", "-C", str(repo), "commit", "-q", "-m", message],
        env=env,
        check=True,
        capture_output=True,
    )
    return git(repo, "rev-parse", "HEAD")


def _merge(repo: Path, branch: str, message: str, *, date: str = EARLY) -> str:
    env = {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date}
    subprocess.run(
        ["git", "-C", str(repo), "merge", "-q", "--no-ff", branch, "-m", message],
        env=env,
        check=True,
        capture_output=True,
    )
    return git(repo, "rev-parse", "HEAD")


def _py(count: int, *, first: str = "") -> str:
    lines = [first] if first else []
    lines += [f"value_{i} = {i}" for i in range(count)]
    return "\n".join(lines) + "\n"


def _function(name: str, body_lines: int) -> list[str]:
    lines = [f"def {name}(rows):"]
    lines += [f"    step_{i} = {i}" for i in range(body_lines)]
    lines.append("    return 0")
    return lines


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def _transition(seq: int, issue: int, event: str, **extra: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "seq": seq,
        "ts": extra.pop("ts", FINDING_TS),
        "issue": issue,
        "pr": None,
        "event": event,
        "head_oid": "",
        "agent": "adv-rev",
        "reason": extra.pop("reason", ""),
    }
    row.update(extra)
    return row


_TEMPLATE: dict[str, Any] = {}


def _template_repo() -> dict[str, Any]:
    """Build the standard wave repo once per test run; every test works on a copy.

    `preview/wave-1` holds four ticket slices, one merged lane and one unlinked commit.
    Commit dates are fixed, so the copies keep the same commit ids.
    """
    if _TEMPLATE:
        return _TEMPLATE
    root = Path(tempfile.mkdtemp(prefix="wave-review-template-"))
    atexit.register(shutil.rmtree, root, ignore_errors=True)
    repo = make_repo(root / "repo", remote_url="")
    commit_file(repo, ".agents/coordinator/coordinator.json", "{}\n", "add settings")
    git(repo, "checkout", "-q", "-b", "preview/wave-1")
    shas: dict[str, str] = {}
    shas["sha_c1"] = _commit(
        repo,
        {
            "src/auth/session.py": _py(8),
            "src/widgets/render.py": _py(19, first="# AGENT_UNIT: renders widget cards"),
        },
        "feat(#12): session auth and widget cards",
    )
    shas["sha_c2"] = _commit(
        repo,
        {
            "src/worker/lock_pool.py": _py(10),
            "docs/guide.md": "# Guide\n\nHow to order widgets.\n",
            "tests/test_orders.py": (
                "def test_ac1_parses_orders():\n    assert True\n\n\n"
                "def test_ac2_rejects_empty_orders():\n    assert True\n\n\n"
                "def test_helper_unrelated():\n    assert True\n"
            ),
        },
        "feat: lock pool and order tests (#13)\n\nAC3: orders keep their unicode names",
    )
    shas["sha_c3"] = _commit(
        repo,
        {
            "pyproject.toml": '[project]\nname = "widget"\nversion = "0.1.0"\n',
            "src/widgets/layout.py": _py(210),
        },
        "chore(#12): widget layout and project settings",
    )
    git(repo, "checkout", "-q", "-b", "feat/14-orders")
    shas["sha_lane"] = _commit(
        repo,
        {
            "src/orders/parse.py": _py(
                10, first="#!/usr/bin/env python3\n# AGENT_UNIT: parses widget order files"
            ),
            "src/orders/parse.test.mjs": (
                'import test from "node:test";\ntest("AC1: parses a line", () => {});\n'
            ),
        },
        "add orders parser",
    )
    git(repo, "checkout", "-q", "preview/wave-1")
    shas["sha_merge"] = _merge(
        repo, "feat/14-orders", "Merge branch 'feat/14-orders' into preview/wave-1"
    )
    shas["sha_tidy"] = _commit(repo, {"README.md": "# widget\n\nTidy.\n"}, "tidy readme")
    shas["head_sha"] = git(repo, "rev-parse", "HEAD")
    shas["base_sha"] = git(repo, "rev-parse", "main")
    _TEMPLATE.update({"repo": repo, "shas": shas})
    return _TEMPLATE


class _WaveReviewCase(unittest.TestCase):
    """A copy of the standard wave repo (see `_template_repo`)."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        template = _template_repo()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        shutil.copytree(template["repo"], self.repo, symlinks=True)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        for name, sha in template["shas"].items():
            setattr(self, name, sha)

    def _review(self, *extra: str) -> tuple[int, dict[str, Any]]:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "wave-review", "--json", *extra]
        )
        self.assertTrue(out.strip(), f"no JSON answer (exit {code}): {err}")
        return code, json.loads(out)

    def _ok(self, *extra: str) -> dict[str, Any]:
        code, payload = self._review("--base", "main", "--head", "preview/wave-1", *extra)
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["ok"], payload)
        return payload

    @staticmethod
    def _files(payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
        return {f["path"]: f for f in payload["files"]}

    @staticmethod
    def _slice(payload: dict[str, Any], ticket: int | None) -> dict[str, Any]:
        for entry in payload["by_ticket"]:
            if entry["ticket"] == ticket:
                return entry
        raise AssertionError(f"no by_ticket slice for {ticket}: {payload['by_ticket']}")

    def _transitions(self, rows: list[dict[str, Any]]) -> None:
        _write_jsonl(self.runtime / "transitions.jsonl", rows)


class PayloadShapeTests(_WaveReviewCase):
    """AC1/AC2: the payload carries every section, refs, and stays deterministic."""

    def test_ac1_payload_has_every_section_and_resolved_refs(self) -> None:
        payload = self._ok()
        self.assertTrue(TOP_LEVEL_KEYS.issubset(payload), sorted(TOP_LEVEL_KEYS - set(payload)))
        self.assertEqual(payload["schema_version"], 1)
        self.assertEqual(payload["base"], {"ref": "main", "sha": self.base_sha})
        self.assertEqual(payload["head"], {"ref": "preview/wave-1", "sha": self.head_sha})
        self.assertEqual(payload["merge_base"], self.base_sha)
        self.assertEqual(payload["wave"], 1)
        self.assertEqual(payload["workflow_profile"], "traditional")
        self.assertEqual(payload["summary"]["files"], 10)
        self.assertEqual(payload["summary"]["must_read"], 4)
        self.assertEqual(payload["summary"]["skim"], 2)
        self.assertEqual(payload["summary"]["collapsed"], 4)
        self.assertEqual(payload["summary"]["tickets"], [12, 13, 14])

    def test_ac1_every_file_reports_its_diff_facts(self) -> None:
        files = self._files(self._ok())
        layout = files["src/widgets/layout.py"]
        self.assertEqual(layout["status"], "A")
        self.assertEqual(layout["added"], 210)
        self.assertEqual(layout["removed"], 0)
        self.assertEqual(layout["changed_lines"], 210)
        self.assertFalse(layout["binary"])
        readme = files["README.md"]
        self.assertEqual(readme["status"], "M")
        self.assertEqual(readme["changed_lines"], readme["added"] + readme["removed"])

    def test_ac2_output_is_byte_identical_across_runs(self) -> None:
        argv = [
            "--repo-dir",
            str(self.repo),
            "wave-review",
            "--base",
            "main",
            "--head",
            "preview/wave-1",
            "--json",
        ]
        code_a, out_a, err_a = run_cli(self.cli, argv)
        code_b, out_b, err_b = run_cli(self.cli, argv)
        self.assertEqual((code_a, code_b), (0, 0), err_a + err_b)
        self.assertEqual(out_a, out_b)

    def test_ac1_defaults_base_to_main_and_head_to_checked_out_head(self) -> None:
        code, payload = self._review()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["base"]["ref"], "main")
        self.assertEqual(payload["head"], {"ref": "HEAD", "sha": self.head_sha})

    def test_ac1_configured_base_branch_falls_back_to_the_origin_ref(self) -> None:
        git(self.repo, "update-ref", "refs/remotes/origin/trunk", self.base_sha)
        write_config(self.repo, base_branch="trunk")
        code, payload = self._review("--head", "preview/wave-1")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["base"], {"ref": "origin/trunk", "sha": self.base_sha})

    def test_ac1_wave_flag_defaults_head_to_the_preview_branch(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        code, payload = self._review("--wave", "1")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["head"], {"ref": "preview/wave-1", "sha": self.head_sha})
        self.assertEqual(payload["wave"], 1)

    def test_ac1_unknown_ref_is_refused_with_exit_2(self) -> None:
        code, payload = self._review("--base", "no-such-branch", "--head", "preview/wave-1")
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertIn("no-such-branch", payload["error"])

    def test_ac4_runs_offline_without_sockets_or_network_git(self) -> None:
        seen: list[list[str]] = []
        real_run = subprocess.run
        real_popen = subprocess.Popen

        def recording_run(cmd: Any, *a: Any, **kw: Any) -> Any:
            seen.append([str(c) for c in cmd] if isinstance(cmd, (list, tuple)) else [str(cmd)])
            return real_run(cmd, *a, **kw)

        def recording_popen(cmd: Any, *a: Any, **kw: Any) -> Any:
            seen.append([str(c) for c in cmd] if isinstance(cmd, (list, tuple)) else [str(cmd)])
            return real_popen(cmd, *a, **kw)

        def no_network(*_a: Any, **_kw: Any) -> Any:
            raise AssertionError("wave-review must not open a network connection")

        with (
            mock.patch.object(socket.socket, "connect", no_network),
            mock.patch.object(socket, "create_connection", no_network),
            mock.patch("subprocess.run", side_effect=recording_run),
            mock.patch("subprocess.Popen", side_effect=recording_popen),
        ):
            payload = self._ok("--wave", "1")
        self.assertEqual(payload["summary"]["files"], 10)
        self.assertTrue(seen, "expected local git calls")
        for argv in seen:
            self.assertNotIn("fetch", argv, argv)
            self.assertNotIn("ls-remote", argv, argv)
            self.assertNotIn("gh", [Path(a).name for a in argv[:1]], argv)


class RiskTierTests(_WaveReviewCase):
    """AC1/AC2: risk tiers from path heuristics, diff size and hotspots."""

    def test_ac1_tiers_follow_path_contract_and_size_signals(self) -> None:
        files = self._files(self._ok())
        expected = {
            "src/auth/session.py": "must_read",
            "src/worker/lock_pool.py": "must_read",
            "pyproject.toml": "must_read",
            "src/widgets/layout.py": "must_read",
            "src/widgets/render.py": "skim",
            "src/orders/parse.py": "skim",
            "docs/guide.md": "collapsed",
            "README.md": "collapsed",
            "tests/test_orders.py": "collapsed",
            "src/orders/parse.test.mjs": "collapsed",
        }
        self.assertEqual({p: f["tier"] for p, f in files.items()}, expected)
        self.assertIn("sensitive_path", files["src/auth/session.py"]["risk_signals"])
        self.assertIn("concurrency_path", files["src/worker/lock_pool.py"]["risk_signals"])
        self.assertIn("shared_contract", files["pyproject.toml"]["risk_signals"])
        self.assertIn("large_diff", files["src/widgets/layout.py"]["risk_signals"])
        self.assertIn("non_source", files["docs/guide.md"]["risk_signals"])
        self.assertIn("test_file", files["tests/test_orders.py"]["risk_signals"])
        self.assertIn("test_file", files["src/orders/parse.test.mjs"]["risk_signals"])
        for path, entry in files.items():
            self.assertFalse(entry["hotspot"], path)
            if entry["tier"] == "must_read":
                self.assertTrue(entry["risk_reasons"], path)
                self.assertTrue(all(isinstance(r, str) and r for r in entry["risk_reasons"]))

    def test_ac1_protected_wiring_files_are_must_read(self) -> None:
        write_config(self.repo, protected_wiring_files=["src/orders/parse.py"])
        files = self._files(self._ok())
        self.assertEqual(files["src/orders/parse.py"]["tier"], "must_read")
        self.assertIn("protected_wiring", files["src/orders/parse.py"]["risk_signals"])

    def test_ac1_sensitive_test_file_stays_collapsed(self) -> None:
        _commit(
            self.repo,
            {
                "tests/test_auth_session.py": _py(4),
                "tests/test_lock_pool.py": _py(4),
                "tests/conftest.py": _py(3),
                "tests/_auth_fixture.py": _py(3),
                "src/auth/login.css": ".login { color: red; }\n",
                ".github/workflows/ci.yml": "name: ci\n",
            },
            "test(#12): session tests, fixtures, styles, and CI",
        )
        files = self._files(self._ok())
        for collapsed_path in (
            "tests/test_auth_session.py",
            "tests/test_lock_pool.py",
            "tests/conftest.py",
            "tests/_auth_fixture.py",
            "src/auth/login.css",
        ):
            self.assertEqual(files[collapsed_path]["tier"], "collapsed", collapsed_path)
            self.assertNotIn("sensitive_path", files[collapsed_path]["risk_signals"])
            self.assertNotIn("concurrency_path", files[collapsed_path]["risk_signals"])
        self.assertIn("test_file", files["tests/test_auth_session.py"]["risk_signals"])
        self.assertIn("test_file", files["tests/conftest.py"]["risk_signals"])
        self.assertIn("test_file", files["tests/_auth_fixture.py"]["risk_signals"])
        # Production sensitive paths and CI workflows remain Must Read.
        self.assertEqual(files["src/auth/session.py"]["tier"], "must_read")
        self.assertEqual(files[".github/workflows/ci.yml"]["tier"], "must_read")

    def test_ac1_renaming_production_sensitive_into_test_keeps_must_read(self) -> None:
        (self.repo / "tests").mkdir(exist_ok=True)
        git(self.repo, "mv", "src/auth/session.py", "tests/test_moved_session.py")
        _commit(self.repo, {}, "refactor(#12): move auth module into tests")
        files = self._files(self._ok("--base", self.head_sha))
        moved = files["tests/test_moved_session.py"]
        self.assertEqual(moved["old_path"], "src/auth/session.py")
        self.assertEqual(moved["tier"], "must_read")
        self.assertIn("sensitive_path", moved["risk_signals"])

    def test_ac1_stylesheets_and_assets_never_promote_to_must_read(self) -> None:
        asset_paths = [
            "src/auth/panel.css",
            "src/styles/theme.scss",
            "src/styles/base.sass",
            "src/styles/vars.less",
            "assets/token.svg",
            "assets/logo.png",
            "assets/hero.jpg",
            "assets/banner.jpeg",
            "assets/card.webp",
            "assets/spin.gif",
            "assets/favicon.ico",
            "assets/font.woff2",
            "assets/font.ttf",
        ]
        _commit(
            self.repo,
            {p: "/* asset */\n" for p in asset_paths},
            "style(#12): add stylesheets and assets",
        )
        self._transitions(
            [
                _transition(1, 12, "ADV_CHANGES_NEEDED", round=1, origin="CODE_BUG",
                            reason="src/widgets/render.py drops the empty-card guard"),
                _transition(2, 12, "ADV_REVIEW_CLEAN", round=2),
            ]
        )  # fmt: skip
        files = self._files(self._ok())
        for p in asset_paths:
            self.assertEqual(files[p]["tier"], "collapsed", p)
            self.assertFalse(files[p]["hotspot"], p)

    def test_ac1_websocket_and_state_transition_production_files_promote(self) -> None:
        _commit(
            self.repo,
            {
                "src/realtime/websocket_hub.py": _py(5),
                "src/orders/state_transition.py": _py(5),
            },
            "feat(#15): websocket hub and state transitions",
        )
        files = self._files(self._ok())
        ws = files["src/realtime/websocket_hub.py"]
        st = files["src/orders/state_transition.py"]
        self.assertEqual(ws["tier"], "must_read")
        self.assertIn("concurrency_path", ws["risk_signals"])
        self.assertEqual(st["tier"], "must_read")
        self.assertIn("state_transition", st["risk_signals"])

    def test_ac1_renaming_a_sensitive_or_wiring_file_keeps_it_must_read(self) -> None:
        write_config(self.repo, protected_wiring_files=["src/orders/parse.py"])
        (self.repo / "src" / "misc").mkdir()
        git(self.repo, "mv", "src/auth/session.py", "src/misc/helper.py")
        git(self.repo, "mv", "src/orders/parse.py", "docs/parse.txt")
        _commit(self.repo, {}, "refactor(#12): move modules")
        files = self._files(self._ok("--base", self.head_sha))
        helper = files["src/misc/helper.py"]
        self.assertEqual((helper["status"], helper["old_path"]), ("R", "src/auth/session.py"))
        self.assertEqual(helper["tier"], "must_read")
        self.assertIn("sensitive_path", helper["risk_signals"])
        moved = files["docs/parse.txt"]
        self.assertEqual(moved["old_path"], "src/orders/parse.py")
        self.assertEqual(moved["tier"], "must_read")
        self.assertIn("protected_wiring", moved["risk_signals"])

    def test_ac1_gitlink_does_not_hide_headers_of_later_files(self) -> None:
        # A gitlink to a commit that is not in this repository, as a submodule would be.
        gitlink = "1" * 40
        git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{gitlink},deps/sub")
        _commit(
            self.repo,
            {"src/zz_app.py": _py(3, first="# AGENT_UNIT: parses widgets")},
            "feat(#12): vendored dependency and app",
        )
        files = self._files(self._ok("--base", self.head_sha))
        self.assertIn("deps/sub", files)
        self.assertEqual(files["src/zz_app.py"]["agent_unit"]["summary"], "parses widgets")

    def test_ac1_renamed_test_file_does_not_gain_path_signals(self) -> None:
        before = _commit(self.repo, {"tests/test_lock_pool.py": _py(4)}, "test(#13): pool")
        git(self.repo, "mv", "tests/test_lock_pool.py", "tests/test_lock_pool_v2.py")
        _commit(self.repo, {}, "test(#13): rename pool tests")
        files = self._files(self._ok("--base", before))
        renamed = files["tests/test_lock_pool_v2.py"]
        self.assertEqual(renamed["old_path"], "tests/test_lock_pool.py")
        self.assertEqual(renamed["tier"], "collapsed")
        self.assertNotIn("concurrency_path", renamed["risk_signals"])

    def test_ac1_generated_files_are_collapsed(self) -> None:
        write_config(self.repo, generated_file_globs=["src/widgets/render.py"])
        files = self._files(self._ok())
        self.assertEqual(files["src/widgets/render.py"]["tier"], "collapsed")
        self.assertIn("generated", files["src/widgets/render.py"]["risk_signals"])

    def test_ac1_pure_rename_is_collapsed(self) -> None:
        git(self.repo, "mv", "src/widgets/render.py", "src/widgets/cards.py")
        _commit(self.repo, {}, "refactor(#12): rename render module")
        files = self._files(self._ok("--base", "preview/wave-1~1"))
        self.assertEqual(set(files), {"src/widgets/cards.py"})
        cards = files["src/widgets/cards.py"]
        self.assertEqual(cards["status"], "R")
        self.assertEqual(cards["old_path"], "src/widgets/render.py")
        self.assertEqual(cards["tier"], "collapsed")
        self.assertIn("pure_rename", cards["risk_signals"])

    def test_ac2_chapters_are_ordered_and_sorted_by_score_then_path(self) -> None:
        payload = self._ok()
        files = self._files(payload)
        self.assertEqual([c["tier"] for c in payload["by_risk"]], TIERS)
        for chapter in payload["by_risk"]:
            paths = chapter["files"]
            self.assertTrue(all(files[p]["tier"] == chapter["tier"] for p in paths))
            ranked = sorted(paths, key=lambda p: (-files[p]["risk_score"], p))
            self.assertEqual(paths, ranked)
        self.assertEqual(sorted(p for c in payload["by_risk"] for p in c["files"]), sorted(files))


class HotspotTests(_WaveReviewCase):
    """AC1: runtime hotspots promote a ticket's files to Must Read."""

    def test_ac1_two_adversarial_rounds_promote_the_ticket_files(self) -> None:
        self._transitions(
            [
                _transition(1, 12, "ADV_CHANGES_NEEDED", round=1, origin="CODE_BUG",
                            reason="src/widgets/render.py drops the empty-card guard"),
                _transition(2, 12, "ADV_REVIEW_CLEAN", round=2),
            ]
        )  # fmt: skip
        files = self._files(self._ok())
        render = files["src/widgets/render.py"]
        self.assertEqual(render["tier"], "must_read")
        self.assertTrue(render["hotspot"])
        self.assertIn("hotspot", render["risk_signals"])
        self.assertTrue(files["src/widgets/layout.py"]["hotspot"])
        self.assertFalse(files["src/orders/parse.py"]["hotspot"])
        self.assertEqual(files["src/orders/parse.py"]["tier"], "skim")

    def test_ac1_a_single_clean_round_is_not_a_hotspot(self) -> None:
        self._transitions([_transition(1, 12, "ADV_REVIEW_CLEAN", round=1)])
        files = self._files(self._ok())
        self.assertEqual(files["src/widgets/render.py"]["tier"], "skim")
        self.assertFalse(files["src/widgets/render.py"]["hotspot"])

    def test_ac1_reopened_ticket_starts_its_round_count_again(self) -> None:
        self._transitions(
            [
                _transition(1, 12, "ADV_CHANGES_NEEDED", round=1, origin="CODE_BUG",
                            reason="src/widgets/render.py drops the empty-card guard"),
                _transition(2, 12, "ADV_REVIEW_CLEAN", round=2),
                _transition(3, 12, "REOPENED"),
            ]
        )  # fmt: skip
        files = self._files(self._ok())
        self.assertFalse(files["src/widgets/render.py"]["hotspot"])

    def test_ac1_bounce_promotes_production_files_but_not_tests(self) -> None:
        self._transitions(
            [_transition(1, 14, "BOUNCE", origin="CODE_BUG",
                         reason="src/orders/parse.py splits on the wrong delimiter")]
        )  # fmt: skip
        files = self._files(self._ok())
        self.assertEqual(files["src/orders/parse.py"]["tier"], "must_read")
        self.assertTrue(files["src/orders/parse.py"]["hotspot"])
        self.assertEqual(files["src/orders/parse.test.mjs"]["tier"], "collapsed")
        self.assertEqual(files["tests/test_orders.py"]["tier"], "collapsed")

    def test_ac1_weak_tests_rounds_do_not_promote_files_to_must_read(self) -> None:
        self._transitions(
            [
                _transition(1, 14, "TESTS_CHANGES_NEEDED", round=1, origin="WEAK_TESTS",
                            reason="Add edge-case assertion for empty line"),
                _transition(2, 14, "ADV_CHANGES_NEEDED", round=1, origin="WEAK_TESTS",
                            reason="Test suite does not check trailing delimiter"),
                _transition(3, 14, "ADV_REVIEW_CLEAN", round=2),
                _transition(4, 14, "BOUNCE", round=2, origin="WEAK_TESTS",
                            reason="Test suite misses empty delimiter case"),
            ]
        )  # fmt: skip
        files = self._files(self._ok())
        parse = files["src/orders/parse.py"]
        self.assertEqual(parse["tier"], "skim")
        self.assertFalse(parse["hotspot"])
        self.assertEqual(files["src/orders/parse.test.mjs"]["tier"], "collapsed")

    def test_ac1_weak_tests_bounce_alone_does_not_promote_files(self) -> None:
        self._transitions(
            [
                _transition(1, 14, "BOUNCE", origin="WEAK_TESTS",
                            reason="Test suite misses empty delimiter case"),
            ]
        )  # fmt: skip
        files = self._files(self._ok())
        parse = files["src/orders/parse.py"]
        self.assertEqual(parse["tier"], "skim")
        self.assertFalse(parse["hotspot"])
        self.assertEqual(files["src/orders/parse.test.mjs"]["tier"], "collapsed")

    def test_ac1_wave_review_fix_comment_promotes_the_file_but_a_nit_does_not(self) -> None:
        for path, kind in (("src/widgets/render.py", "fix"), ("src/orders/parse.py", "nit")):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "wave-review", "--comment", "--wave", "1",
                 "--file", path, "--line", "2", "--body", "Check this line", "--kind", kind,
                 "--json"],
            )  # fmt: skip
            self.assertEqual(code, 0, err or out)
        files = self._files(self._ok())
        self.assertEqual(files["src/widgets/render.py"]["tier"], "must_read")
        self.assertTrue(files["src/widgets/render.py"]["hotspot"])
        self.assertEqual(files["src/orders/parse.py"]["tier"], "skim")

    def test_ac1_fix_comment_path_is_normalized_before_matching(self) -> None:
        code, out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "wave-review", "--comment", "--wave", "1",
             "--file", "./src/widgets/render.py", "--body", "Guard empty cards",
             "--kind", "fix", "--json"],
        )  # fmt: skip
        self.assertEqual(code, 0, err or out)
        self.assertEqual(json.loads(out)["record"]["file"], "src/widgets/render.py")
        files = self._files(self._ok())
        self.assertEqual(files["src/widgets/render.py"]["tier"], "must_read")
        self.assertTrue(files["src/widgets/render.py"]["hotspot"])


class LineageAndUnitTests(_WaveReviewCase):
    """AC1/AC2: AGENT_UNIT headers, ticket-to-commit lineage and ticket slices."""

    def test_ac1_agent_unit_header_on_line_one_or_after_a_shebang(self) -> None:
        files = self._files(self._ok())
        self.assertEqual(
            files["src/widgets/render.py"]["agent_unit"],
            {"summary": "renders widget cards", "raw": "# AGENT_UNIT: renders widget cards"},
        )
        self.assertEqual(
            files["src/orders/parse.py"]["agent_unit"]["summary"], "parses widget order files"
        )
        self.assertIsNone(files["src/auth/session.py"]["agent_unit"])
        self.assertIsNone(files["docs/guide.md"]["agent_unit"])

    def test_186_ac2_python_docstring_closers_are_stripped(self) -> None:
        """#186 AC2: a one-line `\"\"\"` or `'''` AGENT_UNIT docstring drops its closer."""
        _commit(
            self.repo,
            {
                "src/widgets/doc_unit.py": _py(3, first='"""AGENT_UNIT: loads widget docs"""'),
                "src/widgets/quote_unit.py": _py(3, first="'''AGENT_UNIT: saves widget docs'''"),
                "src/widgets/spaced_unit.py": _py(3, first='"""AGENT_UNIT: lists widgets  """'),
            },
            "add documented widget units",
        )
        files = self._files(self._ok())
        self.assertEqual(
            files["src/widgets/doc_unit.py"]["agent_unit"],
            {"summary": "loads widget docs", "raw": '"""AGENT_UNIT: loads widget docs"""'},
        )
        self.assertEqual(
            files["src/widgets/quote_unit.py"]["agent_unit"]["summary"], "saves widget docs"
        )
        self.assertEqual(
            files["src/widgets/spaced_unit.py"]["agent_unit"]["summary"], "lists widgets"
        )

    def test_ac1_lineage_maps_commits_and_merges_to_tickets(self) -> None:
        payload = self._ok()
        by_sha = {entry["sha"]: entry for entry in payload["lineage"]}
        self.assertEqual(
            set(by_sha),
            {self.sha_c1, self.sha_c2, self.sha_c3, self.sha_lane, self.sha_merge, self.sha_tidy},
        )
        self.assertEqual(by_sha[self.sha_c1]["tickets"], [12])
        self.assertEqual(by_sha[self.sha_c2]["tickets"], [13])
        self.assertTrue(by_sha[self.sha_merge]["is_merge"])
        self.assertEqual(by_sha[self.sha_merge]["tickets"], [14])
        self.assertFalse(by_sha[self.sha_lane]["is_merge"])
        self.assertEqual(by_sha[self.sha_lane]["tickets"], [14])
        self.assertEqual(by_sha[self.sha_tidy]["tickets"], [])
        self.assertEqual(by_sha[self.sha_c1]["subject"], "feat(#12): session auth and widget cards")

        files = self._files(payload)
        self.assertEqual(files["src/orders/parse.py"]["tickets"], [14])
        self.assertIn(self.sha_lane, files["src/orders/parse.py"]["commits"])
        self.assertEqual(files["src/widgets/render.py"]["tickets"], [12])
        self.assertEqual(files["README.md"]["tickets"], [])

    def test_ac1_bundle_branch_merge_names_every_ticket(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/20-21-cart-totals")
        _commit(self.repo, {"src/cart/totals.py": _py(5)}, "add cart totals")
        git(self.repo, "checkout", "-q", "preview/wave-1")
        _merge(self.repo, "feat/20-21-cart-totals", "Merge branch 'feat/20-21-cart-totals'")
        files = self._files(self._ok())
        self.assertEqual(files["src/cart/totals.py"]["tickets"], [20, 21])

    def test_ac2_by_ticket_slices_are_ascending_with_unlinked_last(self) -> None:
        payload = self._ok()
        self.assertEqual([s["ticket"] for s in payload["by_ticket"]], [12, 13, 14, None])
        self.assertEqual(
            sorted(self._slice(payload, 12)["files"]),
            ["pyproject.toml", "src/auth/session.py", "src/widgets/layout.py",
             "src/widgets/render.py"],
        )  # fmt: skip
        self.assertEqual(
            sorted(self._slice(payload, 14)["files"]),
            ["src/orders/parse.py", "src/orders/parse.test.mjs"],
        )
        unlinked = self._slice(payload, None)
        self.assertEqual(unlinked["files"], ["README.md"])
        self.assertEqual(unlinked["key"], "unlinked")
        self.assertIn(self.sha_tidy, unlinked["commits"])
        self.assertEqual(self._slice(payload, 12)["key"], "#12")


class AcceptanceTests(_WaveReviewCase):
    """AC1: AC1..ACk checklist mapped to tests and the verify-wave receipt."""

    def _receipt(self, name: str, row: dict[str, Any]) -> None:
        _write_jsonl(self.runtime / name, [row])

    def test_ac1_ac_checklist_maps_tests_per_ticket_without_receipts(self) -> None:
        payload = self._ok()
        acceptance = payload["acceptance"]
        ticket13 = {ac["id"]: ac for ac in acceptance["tickets"]["13"]}
        self.assertEqual(list(ticket13), ["AC1", "AC2", "AC3"])
        self.assertEqual(
            ticket13["AC1"]["tests"],
            [{"file": "tests/test_orders.py", "name": "test_ac1_parses_orders"}],
        )
        self.assertEqual(ticket13["AC1"]["status"], "mapped_unverified")
        self.assertEqual(ticket13["AC2"]["status"], "mapped_unverified")
        self.assertEqual(ticket13["AC3"]["tests"], [])
        self.assertEqual(ticket13["AC3"]["status"], "unmapped")
        # Text comes from an `ACk:` line in a commit message or local ticket, else from
        # the first mapped test's name.
        self.assertEqual(ticket13["AC3"]["text"], "orders keep their unicode names")
        self.assertEqual(ticket13["AC1"]["text"], "parses orders")
        self.assertEqual(ticket13["AC2"]["text"], "rejects empty orders")
        ticket14 = acceptance["tickets"]["14"]
        self.assertEqual(
            ticket14,
            [
                {
                    "id": "AC1",
                    "tests": [{"file": "src/orders/parse.test.mjs", "name": "AC1: parses a line"}],
                    "status": "mapped_unverified",
                    "text": "parses a line",
                }
            ],
        )
        self.assertIsNone(acceptance["verify_wave"])
        self.assertIsNone(acceptance["gate_receipt"])
        self.assertEqual(
            self._slice(payload, 13)["acceptance_checklist"], acceptance["tickets"]["13"]
        )

    def test_ac1_passing_gate_receipt_on_head_verifies_mapped_acs(self) -> None:
        self._receipt(
            "gate_receipts.jsonl",
            {"ts": FINDING_TS, "head_oid": self.head_sha, "passed": True, "issue": 12},
        )
        acceptance = self._ok()["acceptance"]
        ticket13 = {ac["id"]: ac for ac in acceptance["tickets"]["13"]}
        self.assertEqual(ticket13["AC1"]["status"], "verified")
        self.assertEqual(ticket13["AC3"]["status"], "unmapped")
        gate = acceptance["gate_receipt"]
        self.assertTrue(gate["passed"])
        self.assertEqual(gate["head_oid"], self.head_sha)
        self.assertIsNone(acceptance["verify_wave"])

    def test_ac1_passing_wave_receipt_on_head_is_summarized_and_verifies(self) -> None:
        self._receipt(
            "wave_receipts.jsonl",
            {"ts": FINDING_TS, "branch": "preview/wave-1", "head_oid": self.head_sha,
             "passed": True, "exit_code": 0, "duration_seconds": 1.5, "timed_out": False},
        )  # fmt: skip
        acceptance = self._ok()["acceptance"]
        wave = acceptance["verify_wave"]
        self.assertTrue(wave["passed"])
        self.assertFalse(wave["stale"])
        self.assertEqual(wave["head_oid"], self.head_sha)
        self.assertEqual(wave["branch"], "preview/wave-1")
        self.assertEqual(acceptance["tickets"]["13"][0]["status"], "verified")

    def test_ac1_wave_receipt_for_an_older_head_is_stale_and_does_not_verify(self) -> None:
        self._receipt(
            "wave_receipts.jsonl",
            {"ts": FINDING_TS, "branch": "preview/wave-1", "head_oid": self.sha_c1,
             "passed": True, "exit_code": 0, "duration_seconds": 1.5, "timed_out": False},
        )  # fmt: skip
        acceptance = self._ok()["acceptance"]
        self.assertTrue(acceptance["verify_wave"]["stale"])
        self.assertEqual(acceptance["verify_wave"]["head_oid"], self.sha_c1)
        self.assertEqual(acceptance["tickets"]["13"][0]["status"], "mapped_unverified")

    def test_ac1_stale_wave_receipt_is_found_when_head_is_the_checked_out_branch(self) -> None:
        self._receipt(
            "wave_receipts.jsonl",
            {"ts": FINDING_TS, "branch": "preview/wave-1", "head_oid": self.sha_c1,
             "passed": True, "exit_code": 0, "duration_seconds": 1.5, "timed_out": False},
        )  # fmt: skip
        code, payload = self._review("--base", "main")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["head"]["ref"], "HEAD")
        wave = payload["acceptance"]["verify_wave"]
        self.assertIsNotNone(wave)
        self.assertTrue(wave["stale"])
        self.assertEqual(wave["head_oid"], self.sha_c1)

    def test_ac1_failing_wave_receipt_on_head_does_not_verify(self) -> None:
        self._receipt(
            "wave_receipts.jsonl",
            {"ts": FINDING_TS, "branch": "preview/wave-1", "head_oid": self.head_sha,
             "passed": False, "exit_code": 1, "duration_seconds": 1.5, "timed_out": False},
        )  # fmt: skip
        acceptance = self._ok()["acceptance"]
        self.assertFalse(acceptance["verify_wave"]["passed"])
        self.assertEqual(acceptance["tickets"]["13"][0]["status"], "mapped_unverified")


class ContextCardTests(_WaveReviewCase):
    """AC3: a compact context card on every chapter and ticket slice."""

    def setUp(self) -> None:
        super().setUp()
        self.sha_fix = _commit(
            self.repo,
            {"src/widgets/render.py": _py(20, first="# AGENT_UNIT: renders widget cards")},
            "fix(#12): restore the empty-card guard",
            date=AFTER_FINDING,
        )
        self._transitions(
            [
                _transition(1, 12, "ADV_CHANGES_NEEDED", round=1, origin="CODE_BUG",
                            reason="src/widgets/render.py drops the empty-card guard"),
                _transition(2, 12, "ADV_REVIEW_CLEAN", round=2, ts=AFTER_FINDING),
            ]
        )  # fmt: skip

    def test_ac3_every_chapter_and_slice_has_a_context_card(self) -> None:
        payload = self._ok()
        for entry in [*payload["by_risk"], *payload["by_ticket"]]:
            card = entry["context_card"]
            self.assertEqual(
                set(card), {"what_changed", "bugs_already_caught_by_swarm", "human_check_prompts"}
            )
            self.assertIsInstance(card["what_changed"], list)
            self.assertLessEqual(len(card["human_check_prompts"]), 6)
            self.assertTrue(all(isinstance(p, str) and p for p in card["human_check_prompts"]))
        for chapter in payload["by_risk"]:
            if chapter["files"]:
                self.assertTrue(chapter["context_card"]["what_changed"], chapter["tier"])

    def test_ac3_caught_bugs_list_the_finding_and_its_fix_commits(self) -> None:
        payload = self._ok()
        bugs = self._slice(payload, 12)["context_card"]["bugs_already_caught_by_swarm"]
        self.assertEqual(len(bugs), 1, bugs)
        bug = bugs[0]
        self.assertEqual(bug["ticket"], 12)
        self.assertEqual(bug["event"], "ADV_CHANGES_NEEDED")
        self.assertEqual(bug["round"], 1)
        self.assertEqual(bug["origin"], "CODE_BUG")
        self.assertEqual(bug["reason"], "src/widgets/render.py drops the empty-card guard")
        fix_shas = [c["sha"] for c in bug["fix_commits"]]
        self.assertIn(self.sha_fix, fix_shas)
        self.assertNotIn(self.sha_c1, fix_shas)
        self.assertNotIn(self.sha_c3, fix_shas)
        self.assertEqual(
            self._slice(payload, 13)["context_card"]["bugs_already_caught_by_swarm"], []
        )
        must_read = payload["by_risk"][0]
        self.assertEqual(must_read["context_card"]["bugs_already_caught_by_swarm"], bugs)

    def test_ac3_human_check_prompts_name_risky_files_and_hotspot_tickets(self) -> None:
        payload = self._ok()
        must_read = payload["by_risk"][0]
        prompts = must_read["context_card"]["human_check_prompts"]
        self.assertTrue(prompts)
        self.assertTrue(any(p_path in " ".join(prompts) for p_path in must_read["files"]))
        ticket_prompts = self._slice(payload, 12)["context_card"]["human_check_prompts"]
        self.assertTrue(any("#12" in p for p in ticket_prompts), ticket_prompts)
        all_prompts = [
            p
            for entry in [*payload["by_risk"], *payload["by_ticket"]]
            for p in entry["context_card"]["human_check_prompts"]
        ]
        joined = "\n".join(all_prompts)
        self.assertNotIn("adversarial round(s)", joined)
        self.assertNotIn("Re-read ", joined)

    def test_ac3_deduplicates_findings_and_strips_raw_internal_tags(self) -> None:
        write_config(self.repo, protected_wiring_files=["src/orders/parse.py"])
        self._transitions(
            [
                _transition(
                    1,
                    12,
                    "ADV_CHANGES_NEEDED",
                    round=1,
                    origin="CODE_BUG",
                    reason=(
                        "ADV_CHANGES_NEEDED ORIGIN: CODE_BUG: Missing empty-card guard in render"
                    ),
                ),
                _transition(
                    2,
                    14,
                    "ADV_CHANGES_NEEDED",
                    round=1,
                    origin="CODE_BUG",
                    reason="[ADV_CHANGES_NEEDED] [CODE_BUG] missing empty-card guard in render!",
                ),
                _transition(
                    3,
                    14,
                    "BOUNCE",
                    round=2,
                    origin="WEAK_TESTS",
                    reason="WEAK_TESTS TESTS_CHANGES_NEEDED: Add boundary test for empty input",
                ),
            ]
        )  # fmt: skip
        payload = self._ok()
        must_card = payload["by_risk"][0]["context_card"]
        bugs = must_card["bugs_already_caught_by_swarm"]
        # Duplicate findings across #12 and #14 collapse into one entry.
        guard_bugs = [b for b in bugs if "empty-card guard" in b["summary"].lower()]
        self.assertEqual(len(guard_bugs), 1, bugs)
        self.assertEqual(guard_bugs[0]["tickets"], [12, 14])
        self.assertEqual(guard_bugs[0]["origin"], "CODE_BUG")
        self.assertEqual(guard_bugs[0]["event"], "ADV_CHANGES_NEEDED")
        for b in bugs:
            for text in (b["summary"], b["reason"]):
                for raw_tag in (
                    "ADV_CHANGES_NEEDED",
                    "WEAK_TESTS",
                    "TESTS_CHANGES_NEEDED",
                    "BOUNCE",
                    "ORIGIN:",
                    "CODE_BUG",
                ):
                    self.assertNotIn(raw_tag, text, b)
        for p in must_card["human_check_prompts"]:
            for raw_tag in (
                "ADV_CHANGES_NEEDED",
                "WEAK_TESTS",
                "TESTS_CHANGES_NEEDED",
                "BOUNCE",
                "ORIGIN:",
                "CODE_BUG",
                "adversarial round(s)",
                "Re-read ",
            ):
                self.assertNotIn(raw_tag, p, p)

    def test_ac3_sanitizer_preserves_paths_and_prose_with_lowercase_bucket_words(self) -> None:
        _commit(
            self.repo,
            {
                "src/spec-runner/lock_pool.py": _py(4),
                "src/infra-auth/session.py": _py(4),
            },
            "feat(#15): spec runner and infra auth",
        )
        self._transitions(
            [
                _transition(
                    1,
                    15,
                    "ADV_CHANGES_NEEDED",
                    round=1,
                    origin="CODE_BUG",
                    reason=(
                        "Spec-compliant parser and the spec: plan-v2 check fail; "
                        "Re-read of cache in src/x.py races with writer. CODE_BUG"
                    ),
                ),
            ]
        )  # fmt: skip
        payload = self._ok()
        ticket15 = self._slice(payload, 15)
        bugs = ticket15["context_card"]["bugs_already_caught_by_swarm"]
        self.assertEqual(len(bugs), 1, bugs)
        self.assertEqual(
            bugs[0]["summary"],
            "Spec-compliant parser and the spec: plan-v2 check fail; "
            "Re-read of cache in src/x.py races with writer.",
        )
        self.assertNotIn("CODE_BUG", bugs[0]["summary"])
        must_prompts = "\n".join(payload["by_risk"][0]["context_card"]["human_check_prompts"])
        ticket_prompts = "\n".join(ticket15["context_card"]["human_check_prompts"])
        self.assertIn("src/spec-runner/lock_pool.py", ticket_prompts)
        self.assertIn("src/infra-auth/session.py", ticket_prompts)
        self.assertIn("src/spec-runner/lock_pool.py", must_prompts + "\n" + ticket_prompts)

    def test_ac3_fix_commits_are_found_for_fractional_and_offset_timestamps(self) -> None:
        self._transitions(
            [
                _transition(1, 12, "ADV_CHANGES_NEEDED", round=1, origin="CODE_BUG",
                            ts="2026-06-01T00:00:00.250+00:00",
                            reason="src/widgets/render.py drops the empty-card guard"),
                _transition(2, 12, "ADV_REVIEW_CLEAN", round=2, ts=AFTER_FINDING),
            ]
        )  # fmt: skip
        bugs = self._slice(self._ok(), 12)["context_card"]["bugs_already_caught_by_swarm"]
        self.assertEqual([c["sha"] for c in bugs[0]["fix_commits"]], [self.sha_fix])

    def test_ac3_what_changed_carries_agent_unit_summaries(self) -> None:
        payload = self._ok()
        what = " ".join(self._slice(payload, 12)["context_card"]["what_changed"])
        self.assertIn("renders widget cards", what)


class VirtualFileTests(_WaveReviewCase):
    """AC2: virtual files for agent_optimized and traditional projections."""

    def test_ac2_agent_optimized_stitches_units_per_directory(self) -> None:
        write_config(self.repo, workflow_profile="agent_optimized")
        payload = self._ok()
        self.assertEqual(payload["workflow_profile"], "agent_optimized")
        vfs = {vf["directory"]: vf for vf in payload["virtual_files"]}
        self.assertEqual(
            set(vfs),
            {".", "docs", "src/auth", "src/orders", "src/widgets", "src/worker", "tests"},
        )
        widgets = vfs["src/widgets"]
        bounds = widgets["boundaries"]
        self.assertEqual([b["path"] for b in bounds], ["src/widgets/layout.py",
                                                       "src/widgets/render.py"])  # fmt: skip
        self.assertEqual(bounds[0]["start_line"], 1)
        for prev, nxt in zip(bounds, bounds[1:], strict=False):
            self.assertEqual(nxt["start_line"], prev["end_line"] + 1)
        lines = widgets["content"].splitlines()
        self.assertEqual(bounds[-1]["end_line"], widgets["total_lines"])
        self.assertEqual(len(lines), widgets["total_lines"])
        for bound in bounds:
            self.assertIn(bound["path"], lines[bound["start_line"] - 1])
        self.assertEqual(bounds[1]["agent_unit"]["summary"], "renders widget cards")
        self.assertEqual(bounds[0]["tier"], "must_read")
        self.assertEqual(bounds[1]["tier"], "skim")

    def test_ac2_workflow_profile_flag_overrides_the_setting(self) -> None:
        write_config(self.repo, workflow_profile="agent_optimized")
        payload = self._ok("--workflow-profile", "traditional")
        self.assertEqual(payload["workflow_profile"], "traditional")
        self.assertIn("path", payload["virtual_files"][0])

    def test_ac2_traditional_keeps_small_files_whole(self) -> None:
        vfs = {vf["path"]: vf for vf in self._ok()["virtual_files"]}
        self.assertEqual(len(vfs), 10)
        render = vfs["src/widgets/render.py"]
        self.assertFalse(render["split"])
        self.assertEqual(len(render["sections"]), 1)
        self.assertEqual(render["sections"][0]["changed_lines"], render["changed_lines"])
        self.assertTrue(vfs["src/widgets/layout.py"]["split"])

    def test_ac2_traditional_splits_large_python_diffs_by_symbol_ranked_by_risk(self) -> None:
        lines: list[str] = []
        for name in ("compute_totals", "refresh_token", "render_rows"):
            if lines:
                lines += ["", ""]
            lines += _function(name, 58)
        _commit(self.repo, {"src/billing/report.py": "\n".join(lines) + "\n"},
                "feat(#15): billing report")  # fmt: skip
        vfs = {vf["path"]: vf for vf in self._ok()["virtual_files"]}
        report = vfs["src/billing/report.py"]
        self.assertTrue(report["split"])
        sections = report["sections"]
        named = {s["symbol"]: s for s in sections}
        self.assertTrue({"compute_totals", "refresh_token", "render_rows"}.issubset(named))
        for name in ("compute_totals", "refresh_token", "render_rows"):
            self.assertEqual(named[name]["changed_lines"], 60, name)
        self.assertEqual(named["compute_totals"]["start_line"], 1)
        self.assertEqual(named["compute_totals"]["end_line"], 60)
        self.assertEqual(sections[0]["symbol"], "refresh_token")
        ranked = sorted(sections, key=lambda s: (-s["risk_score"], s["start_line"]))
        self.assertEqual(sections, ranked)

    def test_ac2_type_change_keeps_every_other_file_s_hunks(self) -> None:
        lock = self.repo / "src" / "worker" / "lock_pool.py"
        lock.unlink()
        os.symlink("../auth/session.py", lock)
        git(self.repo, "add", "--", "src/worker/lock_pool.py")
        retyped = "\n".join(f"value_{i} = {i} + 1" for i in range(210)) + "\n"
        _commit(self.repo, {"src/widgets/layout.py": retyped}, "fix(#12): retype values")
        payload = self._ok("--base", self.head_sha)
        files = self._files(payload)
        self.assertEqual(files["src/worker/lock_pool.py"]["status"], "T")
        vfs = {vf["path"]: vf for vf in payload["virtual_files"]}
        layout = vfs["src/widgets/layout.py"]
        self.assertEqual(layout["changed_lines"], 420)
        self.assertTrue(layout["split"])
        self.assertEqual(sum(s["changed_lines"] for s in layout["sections"]), 420)
        stitched = self._ok("--base", self.head_sha, "--workflow-profile", "agent_optimized")
        widgets = {vf["directory"]: vf for vf in stitched["virtual_files"]}["src/widgets"]
        self.assertIn("+value_0 = 0 + 1", widgets["content"])
        self.assertNotIn("(no text change)", widgets["content"])

    def test_ac2_traditional_splits_other_languages_by_hunk_header(self) -> None:
        base_lines = [f"function part{i}() {{" if i % 40 == 0 else f"  let v{i} = {i};"
                      for i in range(400)]  # fmt: skip
        _commit(self.repo, {"src/ui/table.js": "\n".join(base_lines) + "\n"}, "add table (#16)")
        changed = list(base_lines)
        for i in (5, 6, 7, 205, 206, 207):
            changed[i] = f"  let v{i} = {i} + 1;"
        for i in range(300, 380):
            changed[i] = f"  let w{i} = {i};"
        _commit(self.repo, {"src/ui/table.js": "\n".join(changed) + "\n"}, "tune table (#16)")
        vfs = {vf["path"]: vf for vf in self._ok("--base", "preview/wave-1~1")["virtual_files"]}
        table = vfs["src/ui/table.js"]
        self.assertEqual(table["changed_lines"], 172)
        self.assertTrue(table["split"])
        self.assertGreaterEqual(len(table["sections"]), 3)
        self.assertEqual(sum(s["changed_lines"] for s in table["sections"]), 172)
        self.assertGreater(table["sections"][0]["changed_lines"], 100)


class EmptyAndPerformanceTests(unittest.TestCase):
    """AC4/AC5: clean diffs and a 100-file diff in under two seconds."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo", remote_url="")
        commit_file(self.repo, ".agents/coordinator/coordinator.json", "{}\n", "add settings")
        git(self.repo, "checkout", "-q", "-b", "preview/wave-3")

    def _run(self) -> tuple[int, dict[str, Any], float]:
        argv = ["--repo-dir", str(self.repo), "wave-review", "--base", "main", "--head",
                "preview/wave-3", "--json"]  # fmt: skip
        started = time.perf_counter()
        code, out, err = run_cli(self.cli, argv)
        elapsed = time.perf_counter() - started
        self.assertTrue(out.strip(), err)
        return code, json.loads(out), elapsed

    def test_ac5_empty_diff_is_a_clean_payload(self) -> None:
        code, payload, _ = self._run()
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["wave"], 3)
        self.assertEqual(payload["files"], [])
        self.assertEqual(payload["lineage"], [])
        self.assertEqual(payload["by_ticket"], [])
        self.assertEqual(payload["virtual_files"], [])
        self.assertEqual(payload["summary"]["files"], 0)
        self.assertEqual(payload["summary"]["tickets"], [])
        self.assertEqual([c["tier"] for c in payload["by_risk"]], TIERS)
        self.assertTrue(all(c["files"] == [] for c in payload["by_risk"]))
        self.assertEqual(payload["acceptance"]["tickets"], {})
        lb = payload["line_breakdown"]
        self.assertEqual(
            set(lb), {"core_logic", "ui_components", "styling_assets", "tests_fixtures"}
        )
        for bucket in lb.values():
            self.assertEqual(
                bucket, {"files": 0, "added": 0, "removed": 0, "changed_lines": 0, "pct": 0.0}
            )
        self.assertIsNone(payload["wave_brief"])

    def test_ac4_ac5_hundred_file_diff_finishes_under_two_seconds(self) -> None:
        for d in range(10):
            files = {
                f"src/area{d}/unit{u}.py": _py(20, first=f"# AGENT_UNIT: unit {d}.{u}")
                for u in range(10)
            }
            _commit(self.repo, files, f"feat(#{30 + d}): area {d}")
        code, payload, first = self._run()
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["summary"]["files"], 100)
        self.assertEqual(payload["summary"]["tickets"], list(range(30, 40)))
        # Best of two runs, so one stall on a busy machine does not fail the bound.
        _code, _payload, second = self._run()
        elapsed = min(first, second)
        self.assertLess(elapsed, 2.0, f"wave-review took {elapsed:.2f}s on a 100-file diff")


class LineBreakdownTests(_WaveReviewCase):
    """AC2: deterministic category line breakdown matching diff totals exactly."""

    def test_ac2_line_breakdown_splits_four_categories_and_matches_totals(self) -> None:
        _commit(
            self.repo,
            {
                "sidecars/board/ui/WaveSummary.tsx": (
                    "export function WaveSummary() {\n  return null;\n}\n"
                ),
                "sidecars/board/ui/wave_card.js": "export const card = () => 1;\n",
                "sidecars/board/styles.css": ".wave { display: block; }\n",
                "assets/wave.svg": "<svg></svg>\n",
                "tests/conftest.py": "import pytest\n",
                "tests/_wave_fixture.py": "FIXTURE = 1\n",
            },
            "feat(#18): add UI components, styles, and fixtures",
        )
        payload = self._ok()
        lb = payload["line_breakdown"]
        self.assertEqual(
            set(lb), {"core_logic", "ui_components", "styling_assets", "tests_fixtures"}
        )
        summary = payload["summary"]
        total_changed = summary["added"] + summary["removed"]
        self.assertEqual(sum(b["files"] for b in lb.values()), summary["files"])
        self.assertEqual(sum(b["added"] for b in lb.values()), summary["added"])
        self.assertEqual(sum(b["removed"] for b in lb.values()), summary["removed"])
        self.assertEqual(sum(b["changed_lines"] for b in lb.values()), total_changed)
        self.assertAlmostEqual(sum(b["pct"] for b in lb.values()), 100.0, places=1)
        files = self._files(payload)
        self.assertEqual(files["sidecars/board/ui/WaveSummary.tsx"]["category"], "ui_components")
        self.assertEqual(files["sidecars/board/ui/wave_card.js"]["category"], "ui_components")
        self.assertEqual(files["sidecars/board/styles.css"]["category"], "styling_assets")
        self.assertEqual(files["assets/wave.svg"]["category"], "styling_assets")
        self.assertEqual(files["tests/conftest.py"]["category"], "tests_fixtures")
        self.assertEqual(files["tests/_wave_fixture.py"]["category"], "tests_fixtures")
        self.assertEqual(files["tests/test_orders.py"]["category"], "tests_fixtures")
        self.assertEqual(files["src/orders/parse.test.mjs"]["category"], "tests_fixtures")
        self.assertEqual(files["src/auth/session.py"]["category"], "core_logic")
        self.assertEqual(lb["ui_components"]["files"], 2)
        self.assertEqual(lb["styling_assets"]["files"], 2)
        self.assertEqual(lb["tests_fixtures"]["files"], 4)


class WaveBriefTests(_WaveReviewCase):
    """AC4: optional wave_brief.json merge and safe fallback behavior."""

    def test_ac4_merges_valid_wave_brief_matching_head_sha(self) -> None:
        brief = {
            "wave": 1,
            "head_sha": self.head_sha,
            "executive_summary": "Ships auth session handling, lock pool, and widget rendering.",
            "human_judgment_callouts": [
                "Verify session token expiry behavior.",
                "Confirm widget layout handles empty state.",
            ],
            "preview_walkthrough": [
                "Open Wave Review tab on preview/wave-1.",
                "Inspect Must Read files first.",
            ],
            "file_summaries": {
                "src/auth/session.py": {
                    "summary": "Adds session token validation helper.",
                    "why_flagged": "Touches auth session handling.",
                }
            },
        }
        self.runtime.mkdir(parents=True, exist_ok=True)
        (self.runtime / "wave_brief.json").write_text(json.dumps(brief), encoding="utf-8")
        payload = self._ok()
        wb = payload["wave_brief"]
        self.assertIsNotNone(wb)
        self.assertEqual(wb["head_sha"], self.head_sha)
        self.assertEqual(wb["executive_summary"], brief["executive_summary"])
        self.assertEqual(wb["human_judgment_callouts"], brief["human_judgment_callouts"])
        self.assertEqual(wb["preview_walkthrough"], brief["preview_walkthrough"])
        self.assertEqual(
            wb["file_summaries"]["src/auth/session.py"],
            brief["file_summaries"]["src/auth/session.py"],
        )
        files = self._files(payload)
        self.assertEqual(
            files["src/auth/session.py"]["summary"],
            "Adds session token validation helper.",
        )
        self.assertEqual(
            files["src/auth/session.py"]["why_flagged"],
            "Touches auth session handling.",
        )
        self.assertIsNone(files["src/widgets/render.py"]["summary"])
        self.assertIsNone(files["src/widgets/render.py"]["why_flagged"])

    def test_ac4_falls_back_cleanly_when_absent_invalid_or_stale_sha(self) -> None:
        # 1. Absent
        payload = self._ok()
        self.assertIsNone(payload["wave_brief"])
        self.assertIsNone(self._files(payload)["src/auth/session.py"]["summary"])
        # 2. Invalid JSON
        self.runtime.mkdir(parents=True, exist_ok=True)
        (self.runtime / "wave_brief.json").write_text("{not valid json", encoding="utf-8")
        payload_bad = self._ok()
        self.assertIsNone(payload_bad["wave_brief"])
        # 3. Stale / mismatched head SHA
        stale = {
            "wave": 1,
            "head_sha": self.sha_c1,
            "executive_summary": "Stale summary from earlier commit.",
            "human_judgment_callouts": ["Old check"],
            "preview_walkthrough": ["Old step"],
            "file_summaries": {"src/auth/session.py": {"summary": "Stale", "why_flagged": "Stale"}},
        }
        (self.runtime / "wave_brief.json").write_text(json.dumps(stale), encoding="utf-8")
        payload_stale = self._ok()
        self.assertIsNone(payload_stale["wave_brief"])
        self.assertIsNone(self._files(payload_stale)["src/auth/session.py"]["summary"])


if __name__ == "__main__":
    unittest.main()
