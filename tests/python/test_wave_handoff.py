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

"""Behavioral tests for `coord_cli.py wave-handoff` and `fresh_coordinator_per_wave` (#297)."""

from __future__ import annotations

import json
import os
import re
import stat
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import REPO_ROOT, commit_file, git, load_cli, make_repo, run_cli, write_config

SKILL_DIR = REPO_ROOT / "skills" / "coordinator"
SKILL_MD = SKILL_DIR / "SKILL.md"
GATE6_MD = SKILL_DIR / "references" / "gate-6-after-merge.md"
TEMPLATE_CFG = SKILL_DIR / "templates" / "coordinator.example.json"


def _body_of(text: str) -> str:
    m = re.match(r"---\n.*?\n---\n", text, re.S)
    return text[m.end() :] if m else text


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def _isolated_agentapi_env(home_dir: Path, *, extra_bin_dir: Path | None = None) -> dict[str, str]:
    """Build an env isolating agentapi discovery from the host machine."""
    raw_path = os.environ.get("PATH", "")
    clean_parts: list[str] = []
    if extra_bin_dir is not None:
        clean_parts.append(str(extra_bin_dir))
    for part in raw_path.split(os.pathsep):
        if not part:
            continue
        candidate = Path(part) / "agentapi"
        if candidate.exists():
            continue
        clean_parts.append(part)
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_EXECUTABLE_DATA_DIR"}
    }
    env["PATH"] = os.pathsep.join(clean_parts)
    env["HOME"] = str(home_dir)
    return env


def _write_fake_agentapi(bin_dir: Path, args_log: Path) -> Path:
    fake_bin = bin_dir / "agentapi"
    fake_bin.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys\n"
        f"open({str(args_log)!r}, 'w').write(json.dumps(sys.argv[1:]))\n"
        'print(json.dumps({"response": {"newConversation": '
        '{"conversationId": "conv-wave-5"}}}))\n',
        encoding="utf-8",
    )
    fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)
    return fake_bin


class WaveHandoffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _new_repo(self, *, with_init: bool = False) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = make_repo(Path(tmp.name) / "repo")
        if with_init:
            code, _, err = run_cli(self.cli, ["init", "--repo", str(repo), "--json"])
            self.assertEqual(code, 0, err)
            git(
                repo,
                "add",
                ".agents/coordinator/.gitignore",
                ".agents/coordinator/coordinator.json",
                ".agents/coordinator/review-pitfalls.md",
            )
            git(repo, "commit", "-q", "-m", "chore: init coordinator")
            git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        return repo

    def _info(self, repo: Path) -> dict[str, Any]:
        code, out, err = run_cli(self.cli, ["--repo-dir", str(repo), "info", "--json"])
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _handoff(self, repo: Path, *extra: str) -> tuple[int, dict[str, Any] | None, str, str]:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(repo), "wave-handoff", *extra, "--json"]
        )
        parsed = json.loads(out) if out.strip().startswith("{") else None
        return code, parsed, out, err

    def _add_clean_worktree(self, repo: Path, branch: str, rel_file: str) -> Path:
        wt_path = repo.parent / f"wt-{branch.replace('/', '-')}"
        git(repo, "worktree", "add", "-q", "-b", branch, str(wt_path), "HEAD")
        commit_file(wt_path, rel_file, "value = 1\n", f"feat: {branch}")
        return wt_path

    # ------------------------------------------------------------------
    # AC1: wave-handoff --write creates <100-line note with all sections
    # ------------------------------------------------------------------

    def test_ac1_write_creates_under_100_line_note_with_all_sections_and_json(self) -> None:
        repo = self._new_repo()
        wt_path = self._add_clean_worktree(repo, "feat/21-worktree-item", "src/locked_wt.py")
        rt = repo / ".agents" / "coordinator" / "runtime"

        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 1,
                    "ts": "2026-12-28T18:00:00Z",
                    "issue": 10,
                    "pr": 100,
                    "event": "MERGED",
                    "head_oid": "0000000000000000000000000000000000000010",
                    "agent": "pr-mgr",
                    "reason": "Merged cleanly",
                },
                {
                    "seq": 2,
                    "ts": "2026-12-28T19:00:00Z",
                    "issue": 12,
                    "pr": 102,
                    "event": "ADV_REVIEW_CLEAN",
                    "head_oid": "0000000000000000000000000000000000000012",
                    "agent": "adv-rev-12",
                    "reason": "LGTM",
                },
                {
                    "seq": 3,
                    "ts": "2026-12-28T19:10:00Z",
                    "issue": 21,
                    "pr": None,
                    "event": "RED_TESTS_READY",
                    "head_oid": "",
                    "agent": "dev-21",
                    "reason": "",
                },
            ],
        )
        _write_json(
            rt / "gh_meta_cache.json",
            {
                "merged_prs": {
                    "100": {
                        "number": 100,
                        "title": "Add billing export (#10)",
                        "mergedAt": "2026-12-28T18:00:00Z",
                        "closingIssues": [10],
                    },
                },
                "open_prs": [
                    {
                        "number": 102,
                        "title": "Add rate limiter (#12)",
                        "is_draft": False,
                        "head_branch": "feat/12-rate-limiter",
                        "closing_issues": [12],
                        "related_issues": [12],
                        "changed_files": ["src/rate_limit.py"],
                        "next_action": "WAITING_HUMAN_REVIEW",
                        "failing_checks": [],
                        "pending_checks": [],
                    }
                ],
                "issues": {
                    "10": {
                        "number": 10,
                        "title": "Billing export",
                        "state": "CLOSED",
                        "labels": [],
                    },
                    "12": {"number": 12, "title": "Rate limiter", "state": "OPEN", "labels": []},
                    "30": {
                        "number": 30,
                        "title": "Add webhook retries",
                        "state": "OPEN",
                        "labels": [],
                    },
                    "31": {
                        "number": 31,
                        "title": "Owner manual step",
                        "state": "OPEN",
                        "labels": ["human-only"],
                    },
                },
            },
        )

        code, data, out, err = self._handoff(
            repo,
            "--write",
            "--wave",
            "3",
            "--decision",
            "Keep retry backoff exponential",
            "--open-item",
            "Check nightly flake on staging",
            "--owner-request",
            "Prioritize webhook retries next",
        )
        self.assertEqual(code, 0, f"stderr={err}\nstdout={out}")
        self.assertIsNotNone(data)
        assert data is not None
        self.assertTrue(data["written"])
        self.assertFalse(data["held"])
        self.assertEqual(data["holds"], [])
        self.assertLess(data["line_count"], 100)
        self.assertTrue(data["unread"])
        self.assertIn("resume_prompt", data)
        self.assertIn("wave-handoff", data["resume_prompt"])

        note_path = rt / "wave_handoff.md"
        self.assertTrue(note_path.is_file())
        self.assertTrue((rt / ".gitignore").is_file())
        note_text = note_path.read_text(encoding="utf-8")
        self.assertLess(len(note_text.splitlines()), 100)
        self.assertEqual(len(note_text.splitlines()), data["line_count"])

        # All required sections and recorded facts appear in the written note.
        for needle in (
            "#100",
            "#102",
            "WAITING_HUMAN_REVIEW",
            "#12",
            "#21",
            "Gate 2",
            "src/rate_limit.py",
            "src/locked_wt.py",
            "feat/21-worktree-item",
            wt_path.name,
            "#30",
            "Keep retry backoff exponential",
            "Check nightly flake on staging",
            "Prioritize webhook retries next",
        ):
            self.assertIn(needle, note_text, f"Missing {needle!r} in:\n{note_text}")
        self.assertNotIn("#31", note_text)

        # Structured JSON sections match the recorded state.
        sections = data["sections"]
        self.assertTrue(any(m.get("pr") == 100 for m in sections["merged"]))
        self.assertTrue(
            any(
                p.get("number") == 102 and p.get("wait_state") == "WAITING_HUMAN_REVIEW"
                for p in sections["open_prs"]
            )
        )
        self.assertTrue(any(t.get("issue") == 21 for t in sections["in_flight_tickets"]))
        self.assertIn("src/rate_limit.py", sections["file_locks"])
        self.assertIn("src/locked_wt.py", sections["file_locks"])
        self.assertTrue(
            any(w.get("branch") == "feat/21-worktree-item" for w in sections["kept_worktrees"])
        )
        self.assertEqual([t["number"] for t in sections["next_ready_tickets"]], [30])
        self.assertEqual(
            sections["coordinator_notes"]["decisions"], ["Keep retry backoff exponential"]
        )
        self.assertEqual(
            sections["coordinator_notes"]["open_items"], ["Check nightly flake on staging"]
        )
        self.assertEqual(
            sections["coordinator_notes"]["owner_requests"], ["Prioritize webhook retries next"]
        )

        # Writing into runtime/ must NOT falsely trigger unsaved_work on a follow-up write.
        with tempfile.TemporaryDirectory() as env_tmp:
            empty_home = Path(env_tmp) / "home"
            empty_home.mkdir()
            with mock.patch.dict(os.environ, _isolated_agentapi_env(empty_home), clear=True):
                code2, data2, out2, err2 = self._handoff(repo, "--write")
            self.assertEqual(
                code2, 0, f"Follow-up write falsely held: stderr={err2}\nstdout={out2}"
            )
            assert data2 is not None
            self.assertTrue(data2["written"])
            self.assertFalse(data2["held"])
            self.assertIs(data2.get("agentapi_available"), False)

            fake_bin_dir = Path(env_tmp) / "bin"
            fake_bin_dir.mkdir()
            _write_fake_agentapi(fake_bin_dir, Path(env_tmp) / "args.json")
            with mock.patch.dict(
                os.environ,
                _isolated_agentapi_env(empty_home, extra_bin_dir=fake_bin_dir),
                clear=True,
            ):
                code3, data3, out3, err3 = self._handoff(repo, "--write")
            self.assertEqual(code3, 0, f"stderr={err3}\nstdout={out3}")
            assert data3 is not None
            self.assertIs(data3.get("agentapi_available"), True)

        # On an init-ed repo, follow-up --write into gitignored runtime/ succeeds, while an
        # uncommitted edit to a non-runtime .agents/coordinator/ file still triggers unsaved_work.
        init_repo = self._new_repo(with_init=True)
        code_i1, _, out_i1, err_i1 = self._handoff(init_repo, "--write")
        self.assertEqual(code_i1, 0, f"stderr={err_i1}\nstdout={out_i1}")
        code_i2, data_i2, out_i2, err_i2 = self._handoff(init_repo, "--write")
        self.assertEqual(code_i2, 0, f"stderr={err_i2}\nstdout={out_i2}")
        assert data_i2 is not None
        self.assertTrue(data_i2["written"])
        cfg_file = init_repo / ".agents" / "coordinator" / "coordinator.json"
        cfg_file.write_text(cfg_file.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        code_dirty_cfg, data_dirty_cfg, out_dc, err_dc = self._handoff(init_repo, "--write")
        self.assertEqual(code_dirty_cfg, 1, f"stdout={out_dc}\nstderr={err_dc}")
        self.assertIsNotNone(data_dirty_cfg)
        assert data_dirty_cfg is not None
        self.assertTrue(data_dirty_cfg["held"])
        self.assertIn("unsaved_work", [h["condition"] for h in data_dirty_cfg["holds"]])

    def test_ac1_large_state_stays_strictly_under_100_lines_and_keeps_notes(self) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": i,
                    "ts": "2026-12-28T19:00:00Z",
                    "issue": 200 + i,
                    "pr": 500 + i,
                    "event": "DRAFT_PR_OPEN",
                    "head_oid": f"{i:040d}",
                    "agent": f"dev-{200 + i}",
                    "reason": "",
                }
                for i in range(1, 26)
            ],
        )
        _write_json(
            rt / "gh_meta_cache.json",
            {
                "merged_prs": {
                    str(i): {
                        "number": i,
                        "title": f"Merged change {i}",
                        "mergedAt": "2026-12-28T18:00:00Z",
                        "closingIssues": [i],
                    }
                    for i in range(1, 41)
                },
                "open_prs": [
                    {
                        "number": 500 + i,
                        "title": f"Open change {i}",
                        "is_draft": False,
                        "head_branch": f"feat/{200 + i}-item",
                        "closing_issues": [200 + i],
                        "related_issues": [200 + i],
                        "changed_files": [f"src/mod_{i}_a.py", f"src/mod_{i}_b.py"],
                        "next_action": "WAITING_HUMAN_REVIEW",
                    }
                    for i in range(1, 21)
                ],
                "issues": {
                    str(700 + i): {
                        "number": 700 + i,
                        "title": f"Ready task {i}",
                        "state": "OPEN",
                        "labels": [],
                    }
                    for i in range(1, 31)
                },
            },
        )

        code, data, out, err = self._handoff(
            repo,
            "--write",
            "--decision",
            "Must survive truncation",
            "--owner-request",
            "Keep release branch frozen",
        )
        self.assertEqual(code, 0, f"stderr={err}\nstdout={out}")
        assert data is not None
        self.assertLess(data["line_count"], 100)
        note_text = (rt / "wave_handoff.md").read_text(encoding="utf-8")
        self.assertLess(len(note_text.splitlines()), 100)
        self.assertIn("Must survive truncation", note_text)
        self.assertIn("Keep release branch frozen", note_text)
        self.assertIn("more", note_text.lower())

    def test_ac1_local_tickets_and_view_only_refusal(self) -> None:
        repo = self._new_repo()
        tickets = repo / ".agents" / "coordinator" / "tickets"
        tickets.mkdir(parents=True, exist_ok=True)
        (tickets / "001-ready.md").write_text(
            "# #1: Ship local ticket\n\n**Status:** ready-for-agent\n", encoding="utf-8"
        )
        (tickets / "002-done.md").write_text(
            "# #2: Already done\n\n**Status:** done\n", encoding="utf-8"
        )
        write_config(repo, backlog_source="local")
        git(repo, "add", ".agents/coordinator/coordinator.json", ".agents/coordinator/tickets")
        git(repo, "commit", "-q", "-m", "chore: add local tickets")

        # COORD_VIEW_ONLY=1 must refuse --write without creating runtime/.
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            code_vo, data_vo, _, _ = self._handoff(repo, "--write")
        self.assertNotEqual(code_vo, 0)
        self.assertFalse((repo / ".agents" / "coordinator" / "runtime").exists())
        if data_vo is not None:
            self.assertFalse(data_vo.get("written"))

        # Normal --write reads local Markdown tickets for next_ready_tickets.
        code, data, out, err = self._handoff(repo, "--write")
        self.assertEqual(code, 0, f"stderr={err}\nstdout={out}")
        assert data is not None
        self.assertEqual([t["number"] for t in data["sections"]["next_ready_tickets"]], [1])

    # ------------------------------------------------------------------
    # AC2: info --json reports unread handoff & fresh_coordinator_per_wave
    # ------------------------------------------------------------------

    def test_ac2_init_and_info_fresh_coordinator_per_wave_default_override_and_validation(
        self,
    ) -> None:
        template_data = json.loads(TEMPLATE_CFG.read_text(encoding="utf-8"))
        self.assertIs(template_data.get("fresh_coordinator_per_wave"), True)

        repo = self._new_repo(with_init=True)
        cfg_data = json.loads(
            (repo / ".agents" / "coordinator" / "coordinator.json").read_text(encoding="utf-8")
        )
        self.assertIs(cfg_data.get("fresh_coordinator_per_wave"), True)

        # Default when omitted is True with no warning.
        write_config(repo)
        info_default = self._info(repo)
        self.assertIs(info_default["fresh_coordinator_per_wave"], True)
        self.assertFalse(
            any("fresh_coordinator_per_wave" in w for w in info_default["config_warnings"])
        )

        # Explicit false in coordinator.json overrides default.
        write_config(repo, fresh_coordinator_per_wave=False)
        info_false = self._info(repo)
        self.assertIs(info_false["fresh_coordinator_per_wave"], False)
        self.assertFalse(
            any("fresh_coordinator_per_wave" in w for w in info_false["config_warnings"])
        )

        # Local override beats project config.
        local_cfg = repo / ".agents" / "coordinator" / "coordinator.local.json"
        _write_json(local_cfg, {"fresh_coordinator_per_wave": True})
        self.assertIs(self._info(repo)["fresh_coordinator_per_wave"], True)
        _write_json(local_cfg, {"fresh_coordinator_per_wave": False})
        self.assertIs(self._info(repo)["fresh_coordinator_per_wave"], False)
        local_cfg.unlink()

        # Non-boolean values (including blank strings) fail closed to True with a warning.
        for bad_val in ("", "   ", "false", "true", "no", 0, 1, None, [], {}):
            with self.subTest(bad_val=bad_val):
                write_config(repo, fresh_coordinator_per_wave=bad_val)
                info_bad = self._info(repo)
                self.assertIs(info_bad["fresh_coordinator_per_wave"], True)
                self.assertTrue(
                    any("fresh_coordinator_per_wave" in w for w in info_bad["config_warnings"]),
                    f"Expected warning for {bad_val!r}, got {info_bad['config_warnings']}",
                )

    def test_ac2_info_reports_unread_handoff_read_only_and_fail_closed_on_corrupt_state(
        self,
    ) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"

        info_before = self._info(repo)
        self.assertIs(info_before.get("unread_wave_handoff"), False)
        self.assertIsInstance(info_before.get("wave_handoff"), dict)
        self.assertIs(info_before["wave_handoff"]["present"], False)
        self.assertIs(info_before["wave_handoff"]["unread"], False)
        self.assertIsNone(info_before["wave_handoff"]["path"])
        # info --json must stay strictly read-only and never create runtime/.
        self.assertFalse(rt.exists())

        code, _, out, err = self._handoff(repo, "--write")
        self.assertEqual(code, 0, f"stderr={err}\nstdout={out}")

        info_after = self._info(repo)
        self.assertIs(info_after["unread_wave_handoff"], True)
        self.assertIs(info_after["wave_handoff"]["present"], True)
        self.assertIs(info_after["wave_handoff"]["unread"], True)
        self.assertEqual(
            Path(info_after["wave_handoff"]["path"]), (rt / "wave_handoff.md").resolve()
        )
        self.assertLess(info_after["wave_handoff"]["line_count"], 100)
        self.assertTrue(info_after["wave_handoff"]["written_at"])

        # Corrupt state file alongside an existing note must fail closed as unread.
        (rt / "wave_handoff_state.json").write_text("{not valid json", encoding="utf-8")
        info_corrupt = self._info(repo)
        self.assertIs(info_corrupt["unread_wave_handoff"], True)
        self.assertIs(info_corrupt["wave_handoff"]["unread"], True)
        self.assertTrue(info_corrupt["wave_handoff"].get("error"))

        # Missing state file alongside an existing note must also report unread.
        (rt / "wave_handoff_state.json").unlink()
        info_missing_state = self._info(repo)
        self.assertIs(info_missing_state["unread_wave_handoff"], True)
        self.assertIs(info_missing_state["wave_handoff"]["unread"], True)

    # ------------------------------------------------------------------
    # AC3: reading marks read so later info --json no longer reports unread
    # ------------------------------------------------------------------

    def test_ac3_read_outputs_note_and_marks_read_until_rewritten(self) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"

        # Reading when no note exists returns exists=False cleanly.
        code_none, data_none, _, err_none = self._handoff(repo, "--read")
        self.assertEqual(code_none, 0, err_none)
        assert data_none is not None
        self.assertFalse(data_none["exists"])
        self.assertFalse(data_none["unread"])

        code_w, _, _, err_w = self._handoff(repo, "--write", "--decision", "Wave 1 choice")
        self.assertEqual(code_w, 0, err_w)
        self.assertIs(self._info(repo)["unread_wave_handoff"], True)

        # Under COORD_VIEW_ONLY=1, reading must not mark read on disk.
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            code_vo, data_vo, _, err_vo = self._handoff(repo, "--read")
        self.assertEqual(code_vo, 0, err_vo)
        assert data_vo is not None
        self.assertTrue(data_vo["exists"])
        self.assertIn("Wave 1 choice", data_vo["content"])
        self.assertFalse(data_vo["marked_read"])
        self.assertIs(self._info(repo)["unread_wave_handoff"], True)

        # Normal --read outputs note and marks it read.
        code_r, data_r, _, err_r = self._handoff(repo, "--read")
        self.assertEqual(code_r, 0, err_r)
        assert data_r is not None
        self.assertTrue(data_r["exists"])
        self.assertTrue(data_r["unread_before_read"])
        self.assertFalse(data_r["unread"])
        self.assertTrue(data_r["marked_read"])
        self.assertIn("Wave 1 choice", data_r["content"])

        info_read = self._info(repo)
        self.assertIs(info_read["unread_wave_handoff"], False)
        self.assertIs(info_read["wave_handoff"]["present"], True)
        self.assertIs(info_read["wave_handoff"]["unread"], False)
        self.assertTrue(info_read["wave_handoff"]["read_at"])

        # Writing a new note resets unread to True; default mode (no flags) reads & marks read.
        code_w2, _, _, err_w2 = self._handoff(repo, "--write", "--decision", "Wave 2 choice")
        self.assertEqual(code_w2, 0, err_w2)
        self.assertIs(self._info(repo)["unread_wave_handoff"], True)

        code_def, out_def, err_def = run_cli(self.cli, ["--repo-dir", str(repo), "wave-handoff"])
        self.assertEqual(code_def, 0, err_def)
        self.assertIn("Wave 2 choice", out_def)
        self.assertIs(self._info(repo)["unread_wave_handoff"], False)

        # External edit to wave_handoff.md marks it unread again via content hash mismatch.
        note_path = rt / "wave_handoff.md"
        note_path.write_text(
            note_path.read_text(encoding="utf-8") + "- Manual coordinator note\n",
            encoding="utf-8",
        )
        self.assertIs(self._info(repo)["unread_wave_handoff"], True)

    # ------------------------------------------------------------------
    # AC4: hold guards refuse and explicitly name blocking conditions
    # ------------------------------------------------------------------

    def test_ac4_holds_on_unanswered_owner_question(self) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"

        # 1) Un-dismissed [NEEDS_DECISION] on board.jsonl holds handoff.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 7,
                    "time": "2026-12-28 19:00:00 UTC",
                    "agent": "coordinator",
                    "issue": 42,
                    "text": (
                        "[NEEDS_DECISION] #42 — Pick API schema\n"
                        "Question: Use v2?\nConfirm: Yes / No"
                    ),
                }
            ],
        )
        code, data, out, err = self._handoff(repo, "--write")
        self.assertEqual(code, 1, f"Expected hold exit 1, got {code}: stdout={out} stderr={err}")
        self.assertIsNotNone(data, f"Expected JSON payload, got stdout={out} stderr={err}")
        assert data is not None
        self.assertTrue(data["held"])
        self.assertFalse(data["written"])
        self.assertIn("unanswered_owner_question", [h["condition"] for h in data["holds"]])
        self.assertFalse((rt / "wave_handoff.md").exists())

        # Text mode also refuses and names the blocking condition explicitly.
        code_txt, out_txt, err_txt = run_cli(
            self.cli, ["--repo-dir", str(repo), "wave-handoff", "--write"]
        )
        self.assertEqual(code_txt, 1)
        self.assertIn("unanswered_owner_question", f"{out_txt}\n{err_txt}")

        # Dismissing escalation in operator_state.json clears the board hold.
        _write_json(
            rt / "operator_state.json",
            {"dismissedEscalations": {"local:board:7": True}},
        )
        code_ok, data_ok, out_ok, err_ok = self._handoff(repo, "--write")
        self.assertEqual(code_ok, 0, f"stderr={err_ok}\nstdout={out_ok}")
        self.assertIsNotNone(data_ok)
        assert data_ok is not None
        self.assertTrue(data_ok["written"])
        (rt / "wave_handoff.md").unlink()

        # 2) Active LOOP_CAP_REACHED / REVIEW_CONFLICT holds until LOOP_RESOLVED.
        for blocking_event in ("LOOP_CAP_REACHED", "REVIEW_CONFLICT"):
            with self.subTest(event=blocking_event):
                _write_jsonl(
                    rt / "transitions.jsonl",
                    [
                        {
                            "seq": 10,
                            "ts": "2026-12-28T19:05:00Z",
                            "issue": 55,
                            "pr": 155,
                            "event": blocking_event,
                            "agent": "coordinator",
                            "reason": "Escalated to owner",
                        }
                    ],
                )
                code_lc, data_lc, out_lc, err_lc = self._handoff(repo, "--write")
                self.assertEqual(code_lc, 1, f"stdout={out_lc} stderr={err_lc}")
                self.assertIsNotNone(data_lc)
                assert data_lc is not None
                self.assertIn(
                    "unanswered_owner_question", [h["condition"] for h in data_lc["holds"]]
                )

        # Resolving the loop clears it.
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 10,
                    "ts": "2026-12-28T19:05:00Z",
                    "issue": 55,
                    "pr": 155,
                    "event": "LOOP_CAP_REACHED",
                    "agent": "coordinator",
                    "reason": "Hit 3 review rounds",
                },
                {
                    "seq": 11,
                    "ts": "2026-12-28T19:15:00Z",
                    "issue": 55,
                    "pr": 155,
                    "event": "LOOP_RESOLVED",
                    "agent": "coordinator",
                    "reason": "Owner picked option A",
                },
            ],
        )
        code_res, _, _, err_res = self._handoff(repo, "--write")
        self.assertEqual(code_res, 0, err_res)
        (rt / "wave_handoff.md").unlink()

        # 3) Open PR awaiting operator triage for untrusted threads holds handoff.
        _write_json(
            rt / "gh_meta_cache.json",
            {
                "open_prs": [
                    {
                        "number": 160,
                        "title": "External comment PR",
                        "next_action": "UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR",
                    }
                ]
            },
        )
        code_ut, data_ut, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code_ut, 1)
        self.assertIsNotNone(data_ut)
        assert data_ut is not None
        self.assertIn("unanswered_owner_question", [h["condition"] for h in data_ut["holds"]])
        (rt / "gh_meta_cache.json").unlink()

        # 4) Corrupt runtime state files fail closed rather than silently passing.
        for bad_name, bad_body in (
            ("board.jsonl", "{broken jsonl\n"),
            ("transitions.jsonl", "{broken transition\n"),
            ("operator_state.json", "{broken operator json"),
            ("gh_meta_cache.json", "{broken cache json"),
        ):
            with self.subTest(corrupt_file=bad_name):
                fresh = self._new_repo()
                fresh_rt = fresh / ".agents" / "coordinator" / "runtime"
                fresh_rt.mkdir(parents=True, exist_ok=True)
                (fresh_rt / bad_name).write_text(bad_body, encoding="utf-8")
                code_bad, data_bad, out_bad, err_bad = self._handoff(fresh, "--write")
                self.assertEqual(code_bad, 1, f"stdout={out_bad}\nstderr={err_bad}")
                self.assertIsNotNone(data_bad)
                assert data_bad is not None
                self.assertTrue(data_bad["held"])
                self.assertFalse(data_bad["written"])
                self.assertFalse((fresh_rt / "wave_handoff.md").exists())

    def test_ac4_holds_on_merge_in_progress(self) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"

        # 1) Real git merge conflict (MERGE_HEAD present in repo).
        git(repo, "checkout", "-q", "-b", "branch-a")
        commit_file(repo, "conflict.txt", "line from A\n", "commit A")
        git(repo, "checkout", "-q", "main")
        commit_file(repo, "conflict.txt", "line from main\n", "commit main")
        merge_proc = git(repo, "merge", "branch-a", check=False)
        del merge_proc
        self.assertTrue((repo / ".git" / "MERGE_HEAD").is_file())

        code, data, out, err = self._handoff(repo, "--write")
        self.assertEqual(code, 1, f"Expected hold on MERGE_HEAD: stdout={out} stderr={err}")
        self.assertIsNotNone(data, f"Expected JSON hold payload: stdout={out} stderr={err}")
        assert data is not None
        self.assertTrue(data["held"])
        self.assertIn("merge_in_progress", [h["condition"] for h in data["holds"]])
        self.assertFalse((rt / "wave_handoff.md").exists())

        git(repo, "merge", "--abort")

        # 2) Active git merge in a linked worktree also holds with merge_in_progress.
        wt = self._add_clean_worktree(repo, "feat/66-wt-merge", "wt_conflict.txt")
        commit_file(repo, "wt_conflict.txt", "main version\n", "commit main conflict")
        git(wt, "merge", "main", check=False)
        code_wtm, data_wtm, out_wtm, err_wtm = self._handoff(repo, "--write")
        self.assertEqual(code_wtm, 1, f"stdout={out_wtm} stderr={err_wtm}")
        self.assertIsNotNone(data_wtm)
        assert data_wtm is not None
        self.assertIn("merge_in_progress", [h["condition"] for h in data_wtm["holds"]])
        git(wt, "merge", "--abort")

        # 3) Active working pr-mgr in members.json holds with merge_in_progress.
        _write_json(
            rt / "members.json",
            {
                "members": {
                    "pr-mgr": {
                        "role": "pr-mgr",
                        "killed": False,
                        "wake_mode": "working",
                    }
                }
            },
        )
        code_pm, data_pm, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code_pm, 1)
        self.assertIsNotNone(data_pm)
        assert data_pm is not None
        self.assertIn("merge_in_progress", [h["condition"] for h in data_pm["holds"]])

        # Setting pr-mgr waiting clears the hold.
        _write_json(
            rt / "members.json",
            {
                "members": {
                    "pr-mgr": {
                        "role": "pr-mgr",
                        "killed": False,
                        "wake_mode": "waiting",
                    }
                }
            },
        )
        code_ok, data_ok, _, err_ok = self._handoff(repo, "--write")
        self.assertEqual(code_ok, 0, err_ok)
        self.assertIsNotNone(data_ok)
        assert data_ok is not None
        self.assertTrue(data_ok["written"])
        (rt / "wave_handoff.md").unlink()

        # 4) Corrupt members.json fails closed.
        (rt / "members.json").write_text("{corrupt", encoding="utf-8")
        code_cm, data_cm, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code_cm, 1)
        self.assertIsNotNone(data_cm)
        assert data_cm is not None
        self.assertTrue(data_cm["held"])

    def test_ac4_holds_on_unsaved_work_and_names_multiple_blockers(self) -> None:
        repo = self._new_repo()
        wt = self._add_clean_worktree(repo, "feat/88-unsaved", "src/saved.py")
        rt = repo / ".agents" / "coordinator" / "runtime"

        # Modified tracked file in main checkout triggers unsaved_work.
        (repo / "README.md").write_text("# widget modified\n", encoding="utf-8")
        code_main, data_main, out_main, err_main = self._handoff(repo, "--write")
        self.assertEqual(code_main, 1, f"stdout={out_main} stderr={err_main}")
        self.assertIsNotNone(data_main)
        assert data_main is not None
        self.assertTrue(data_main["held"])
        self.assertFalse(data_main["written"])
        self.assertIn("unsaved_work", [h["condition"] for h in data_main["holds"]])
        git(repo, "checkout", "--", "README.md")

        # Untracked file in linked worktree also triggers unsaved_work.
        (wt / "scratch_unsaved.py").write_text("x = 1\n", encoding="utf-8")
        code, data, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code, 1)
        self.assertIsNotNone(data)
        assert data is not None
        self.assertTrue(data["held"])
        self.assertFalse(data["written"])
        self.assertIn("unsaved_work", [h["condition"] for h in data["holds"]])

        # Combine with unanswered owner question + active merge: all three are reported.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 1,
                    "agent": "coordinator",
                    "issue": 88,
                    "text": "[NEEDS_DECISION] #88 — Confirm migration",
                }
            ],
        )
        _write_json(
            rt / "members.json",
            {"members": {"pr-mgr": {"role": "pr-mgr", "killed": False, "wake_mode": "working"}}},
        )
        code_all, data_all, _, _ = self._handoff(repo, "--write")
        self.assertNotEqual(code_all, 0)
        assert data_all is not None
        conditions = {h["condition"] for h in data_all["holds"]}
        self.assertEqual(
            conditions,
            {"unsaved_work", "unanswered_owner_question", "merge_in_progress"},
        )

    # ------------------------------------------------------------------
    # AC5: launch via agentapi or single-line in-place fallback
    # ------------------------------------------------------------------

    def test_ac5_launch_starts_new_conversation_via_agentapi_or_falls_back_in_place(self) -> None:
        repo = self._new_repo()

        # Launch without an existing handoff note refuses.
        code_missing, data_missing, out_missing, err_missing = self._handoff(repo, "--launch")
        self.assertEqual(code_missing, 1, f"stdout={out_missing} stderr={err_missing}")
        self.assertIsNotNone(data_missing, f"stdout={out_missing} stderr={err_missing}")
        assert data_missing is not None
        self.assertFalse(data_missing["launched"])

        # Write handoff note first.
        code_w, _, _, err_w = self._handoff(repo, "--write", "--wave", "4")
        self.assertEqual(code_w, 0, err_w)

        # When agentapi is available on an isolated PATH, --launch invokes `new-conversation`
        # and preserves unread_wave_handoff == True for the new coordinator.
        with tempfile.TemporaryDirectory() as bin_tmp:
            tmp_root = Path(bin_tmp)
            empty_home = tmp_root / "home"
            empty_home.mkdir()
            fake_bin_dir = tmp_root / "bin"
            fake_bin_dir.mkdir()
            args_log = tmp_root / "captured_args.json"
            _write_fake_agentapi(fake_bin_dir, args_log)

            with mock.patch.dict(
                os.environ,
                _isolated_agentapi_env(empty_home, extra_bin_dir=fake_bin_dir),
                clear=True,
            ):
                code_l, data_l, out_l, err_l = self._handoff(repo, "--launch")
            self.assertEqual(code_l, 0, f"stderr={err_l}\nstdout={out_l}")
            assert data_l is not None
            self.assertTrue(data_l["launched"])
            self.assertEqual(data_l["conversation_id"], "conv-wave-5")
            recorded_argv = json.loads(args_log.read_text(encoding="utf-8"))
            self.assertEqual(recorded_argv[0], "new-conversation")
            self.assertTrue(any("wave-handoff" in a for a in recorded_argv))
            self.assertIs(self._info(repo)["unread_wave_handoff"], True)

            # When host cannot open a new conversation (no agentapi in isolated env),
            # a fresh note returns continue_in_place with one status line in JSON and text modes.
            code_w2, _, _, err_w2 = self._handoff(repo, "--write", "--wave", "5")
            self.assertEqual(code_w2, 0, err_w2)
            isolated_no_api = _isolated_agentapi_env(empty_home)
            with mock.patch.dict(os.environ, isolated_no_api, clear=True):
                code_fb, data_fb, out_fb, err_fb = self._handoff(repo, "--launch")
                code_fb_txt, out_fb_txt, err_fb_txt = run_cli(
                    self.cli, ["--repo-dir", str(repo), "wave-handoff", "--launch"]
                )
            self.assertEqual(code_fb, 0, f"stderr={err_fb}\nstdout={out_fb}")
            assert data_fb is not None
            self.assertFalse(data_fb["launched"])
            self.assertEqual(data_fb["fallback"], "continue_in_place")
            self.assertTrue(data_fb["status_line"])
            self.assertNotIn("\n", data_fb["status_line"])
            self.assertEqual(code_fb_txt, 0, f"stderr={err_fb_txt}\nstdout={out_fb_txt}")
            txt_lines = [ln for ln in out_fb_txt.splitlines() if ln.strip()]
            self.assertEqual(len(txt_lines), 1, f"Expected one status line, got:\n{out_fb_txt}")
            self.assertIs(self._info(repo)["unread_wave_handoff"], True)

        # Hold guards still block --launch if unsaved work appears after --write.
        (repo / "dirty.txt").write_text("unsaved\n", encoding="utf-8")
        code_held, data_held, _, _ = self._handoff(repo, "--launch")
        self.assertNotEqual(code_held, 0)
        assert data_held is not None
        self.assertTrue(data_held["held"])
        self.assertFalse(data_held["launched"])
        self.assertIn("unsaved_work", [h["condition"] for h in data_held["holds"]])

    # ------------------------------------------------------------------
    # AC6: SKILL.md (<=20,000B), gate-6-after-merge.md, template checks
    # ------------------------------------------------------------------

    def test_ac6_skill_and_gate6_docs_and_byte_budget(self) -> None:
        skill_body = _body_of(SKILL_MD.read_text(encoding="utf-8"))
        gate6_body = _body_of(GATE6_MD.read_text(encoding="utf-8"))

        self.assertLessEqual(
            len(skill_body.encode("utf-8")),
            20_000,
            f"SKILL.md body exceeds 20,000 bytes ({len(skill_body.encode('utf-8'))})",
        )
        self.assertLessEqual(len(gate6_body.encode("utf-8")), 24_000)

        for label, text in (("SKILL.md", skill_body), ("gate-6-after-merge.md", gate6_body)):
            for token in (
                "fresh_coordinator_per_wave",
                "wave-handoff",
                "--write",
                "--launch",
                "prs",
                "backlog",
                "worktrees",
            ):
                self.assertIn(token, text, f"{label} must mention {token}")
            self.assertRegex(
                text,
                r"(?i)unread[^\n]*handoff|handoff[^\n]*unread",
                f"{label} must cover reading an unread handoff note on startup",
            )
            self.assertRegex(
                text,
                r"(?i)(?:end|terminate|shut down)[^\n]*worker",
                f"{label} must cover wave-boundary worker teardown",
            )
            self.assertRegex(text, r"(?i)live state", f"{label} must state live state precedence")
            self.assertRegex(
                text,
                r"(?i)unanswered.*question|question.*owner",
                f"{label} must cover unanswered owner question hold",
            )
            self.assertRegex(
                text,
                r"(?i)active merge|merge in progress",
                f"{label} must cover active merge hold",
            )
            self.assertRegex(text, r"(?i)unsaved work", f"{label} must cover unsaved work hold")
            self.assertRegex(
                text,
                r"(?i)same conversation|in place|one status line",
                f"{label} must cover in-place fallback when host cannot open a new conversation",
            )

    # ------------------------------------------------------------------
    # Round 1 adversarial review regression tests (B1..B5)
    # ------------------------------------------------------------------

    def test_r1_b1_board_escalation_briefs_directives_timestamps_and_scope(self) -> None:
        # 1) kind="brief" and agent="operator-ui" / kind="directive" posts quoting
        #    [NEEDS_DECISION] instructions must NOT trigger false holds.
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 1,
                    "time": "2026-12-28 19:00:00 UTC",
                    "agent": "coordinator",
                    "kind": "brief",
                    "issue": 10,
                    "text": "If concerns are found, escalate with [NEEDS_DECISION].",
                },
                {
                    "seq": 2,
                    "time": "2026-12-28 19:01:00 UTC",
                    "agent": "operator-ui",
                    "kind": "directive",
                    "issue": 10,
                    "text": "[Operator UI] Assess PR #10 and post [NEEDS_DECISION] on concerns.",
                },
            ],
        )
        code_ok, data_ok, out_ok, err_ok = self._handoff(repo, "--write")
        self.assertEqual(code_ok, 0, f"False hold on brief/directive: {out_ok}\n{err_ok}")
        assert data_ok is not None
        self.assertTrue(data_ok["written"])
        (rt / "wave_handoff.md").unlink()

        # 2) Genuine operator-ui reply clears a real coordinator [NEEDS_DECISION] hold.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 3,
                    "time": "2026-12-28 19:05:00 UTC",
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": 15,
                    "text": "[NEEDS_DECISION] #15 — Pick rollout option",
                },
                {
                    "seq": 4,
                    "time": "2026-12-28 19:06:00 UTC",
                    "agent": "operator-ui",
                    "kind": "directive",
                    "issue": 15,
                    "text": "Proceed with option A.",
                },
            ],
        )
        code_op, data_op, out_op, err_op = self._handoff(repo, "--write")
        self.assertEqual(code_op, 0, f"operator-ui reply should clear hold: {out_op}\n{err_op}")
        assert data_op is not None
        self.assertTrue(data_op["written"])
        (rt / "wave_handoff.md").unlink()

        # 3) A new [NEEDS_DECISION] posted AFTER LOOP_RESOLVED (or with missing timestamps)
        #    must NOT be silently cleared by the earlier LOOP_RESOLVED transition.
        _write_jsonl(
            rt / "transitions.jsonl",
            [
                {
                    "seq": 10,
                    "ts": "2026-12-28T19:10:00Z",
                    "issue": 20,
                    "event": "LOOP_RESOLVED",
                    "agent": "coordinator",
                    "reason": "Earlier ruling",
                }
            ],
        )
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 5,
                    "time": "2026-12-28 19:15:00 UTC",
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": 20,
                    "text": "[NEEDS_DECISION] #20 — New schema question after loop ruling",
                }
            ],
        )
        code_newer, data_newer, out_newer, err_newer = self._handoff(repo, "--write")
        self.assertEqual(
            code_newer, 1, f"Expected hold on newer question: {out_newer}\n{err_newer}"
        )
        assert data_newer is not None
        self.assertIn("unanswered_owner_question", [h["condition"] for h in data_newer["holds"]])

        # Missing board post timestamp fails closed instead of letting LOOP_RESOLVED clear it.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 6,
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": 20,
                    "text": "[NEEDS_DECISION] #20 — Timestamp-less escalation",
                }
            ],
        )
        code_nots, data_nots, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code_nots, 1)
        assert data_nots is not None
        self.assertIn("unanswered_owner_question", [h["condition"] for h in data_nots["holds"]])

        # Earlier question before LOOP_RESOLVED IS cleared when timestamps compare cleanly.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 7,
                    "time": "2026-12-28 19:05:00 UTC",
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": 20,
                    "text": "[NEEDS_DECISION] #20 — Resolved earlier question",
                }
            ],
        )
        code_old, _, out_old, err_old = self._handoff(repo, "--write")
        self.assertEqual(code_old, 0, f"Earlier question should clear: {out_old}\n{err_old}")
        (rt / "wave_handoff.md").unlink()

        # 4) An owner reply scoped to issue=99 must NOT clear a general issue=None question.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 8,
                    "time": "2026-12-28 19:20:00 UTC",
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": None,
                    "text": "[NEEDS_DECISION] Release window freeze?",
                },
                {
                    "seq": 9,
                    "time": "2026-12-28 19:21:00 UTC",
                    "agent": "owner",
                    "kind": "post",
                    "issue": 99,
                    "text": "Looks good on #99.",
                },
            ],
        )
        code_scope, data_scope, _, _ = self._handoff(repo, "--write")
        self.assertEqual(code_scope, 1)
        assert data_scope is not None
        self.assertIn("unanswered_owner_question", [h["condition"] for h in data_scope["holds"]])

        # An unscoped owner reply (issue=None) DOES clear the general question.
        _write_jsonl(
            rt / "board.jsonl",
            [
                {
                    "seq": 8,
                    "time": "2026-12-28 19:20:00 UTC",
                    "agent": "coordinator",
                    "kind": "post",
                    "issue": None,
                    "text": "[NEEDS_DECISION] Release window freeze?",
                },
                {
                    "seq": 10,
                    "time": "2026-12-28 19:22:00 UTC",
                    "agent": "owner",
                    "kind": "post",
                    "issue": None,
                    "text": "Yes, freeze until Monday.",
                },
            ],
        )
        code_gen, _, out_gen, err_gen = self._handoff(repo, "--write")
        self.assertEqual(code_gen, 0, f"Unscoped owner reply should clear: {out_gen}\n{err_gen}")

    def test_r1_b2_malformed_open_prs_fails_closed_without_crashing(self) -> None:
        for bad_open_prs in (123, "bad", {"a": 1}, ["not-a-dict"]):
            with self.subTest(open_prs=bad_open_prs):
                repo = self._new_repo()
                rt = repo / ".agents" / "coordinator" / "runtime"
                _write_json(rt / "gh_meta_cache.json", {"open_prs": bad_open_prs})
                code, data, out, err = self._handoff(repo, "--write")
                self.assertEqual(code, 1, f"stdout={out}\nstderr={err}")
                self.assertIsNotNone(data)
                assert data is not None
                self.assertTrue(data["held"])
                self.assertFalse(data["written"])
                self.assertIn("unanswered_owner_question", [h["condition"] for h in data["holds"]])

    def test_r1_b3_cached_blockers_and_tombstones_filter_next_ready_tickets(self) -> None:
        repo = self._new_repo()
        rt = repo / ".agents" / "coordinator" / "runtime"
        _write_json(
            rt / "gh_meta_cache.json",
            {
                "merged_prs": {
                    "289": {
                        "number": 289,
                        "title": "Merged feature (#289)",
                        "mergedAt": "2026-12-28T17:00:00Z",
                        "closingIssues": [289],
                    }
                },
                "tombstones": {
                    "290": {
                        "terminal": True,
                        "merged_pr": 290,
                        "merged_at": "2026-12-28T17:30:00Z",
                        "seq": 50,
                    }
                },
                "issues": {
                    "100": {
                        "number": 100,
                        "title": "Unblocked foundation",
                        "state": "OPEN",
                        "labels": [],
                    },
                    "101": {
                        "number": 101,
                        "title": "Blocked by native blocker",
                        "state": "OPEN",
                        "labels": [],
                        "native_open_blockers": [100],
                    },
                    "102": {
                        "number": 102,
                        "title": "Blocked by text blocker",
                        "state": "OPEN",
                        "labels": [],
                        "text_open_blockers": [100],
                    },
                    "103": {
                        "number": 103,
                        "title": "Unblocked because blocker merged",
                        "state": "OPEN",
                        "labels": [],
                        "native_open_blockers": [290],
                    },
                    "289": {
                        "number": 289,
                        "title": "Stale OPEN cache for merged_prs issue",
                        "state": "OPEN",
                        "labels": [],
                    },
                    "290": {
                        "number": 290,
                        "title": "Stale OPEN cache for tombstoned issue",
                        "state": "OPEN",
                        "labels": [],
                    },
                    "291": {
                        "number": 291,
                        "title": "Clean ready follow-up",
                        "state": "OPEN",
                        "labels": [],
                    },
                },
            },
        )
        code, data, out, err = self._handoff(repo, "--write")
        self.assertEqual(code, 0, f"stderr={err}\nstdout={out}")
        assert data is not None
        ready_nums = [t["number"] for t in data["sections"]["next_ready_tickets"]]
        self.assertEqual(ready_nums, [100, 103, 291])

    def test_r1_b4_view_only_blocks_launch_without_invoking_agentapi(self) -> None:
        repo = self._new_repo()
        code_w, _, _, err_w = self._handoff(repo, "--write")
        self.assertEqual(code_w, 0, err_w)

        with tempfile.TemporaryDirectory() as bin_tmp:
            tmp_root = Path(bin_tmp)
            empty_home = tmp_root / "home"
            empty_home.mkdir()
            fake_bin_dir = tmp_root / "bin"
            fake_bin_dir.mkdir()
            args_log = tmp_root / "should_not_exist.json"
            _write_fake_agentapi(fake_bin_dir, args_log)

            env = _isolated_agentapi_env(empty_home, extra_bin_dir=fake_bin_dir)
            env["COORD_VIEW_ONLY"] = "1"
            with mock.patch.dict(os.environ, env, clear=True):
                code_l, data_l, out_l, err_l = self._handoff(repo, "--launch")
            self.assertEqual(code_l, 1, f"stdout={out_l}\nstderr={err_l}")
            self.assertIsNotNone(data_l)
            assert data_l is not None
            self.assertFalse(data_l["launched"])
            self.assertFalse(args_log.exists(), "agentapi must not run under COORD_VIEW_ONLY=1")

    def test_r1_b5_bare_repo_with_linked_worktree_succeeds_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            seed = make_repo(tmp_root / "seed")
            bare_dir = tmp_root / "project.git"
            git(tmp_root, "clone", "--bare", "-q", str(seed), str(bare_dir))
            linked_wt = tmp_root / "main-wt"
            git(
                tmp_root,
                f"--git-dir={bare_dir}",
                "worktree",
                "add",
                "-q",
                str(linked_wt),
                "main",
            )

            code, data, out, err = self._handoff(linked_wt, "--write")
            self.assertEqual(code, 0, f"Bare repo falsely held: stdout={out}\nstderr={err}")
            self.assertIsNotNone(data)
            assert data is not None
            self.assertTrue(data["written"])
            self.assertFalse(data["held"])
            self.assertEqual(data["holds"], [])

    # ------------------------------------------------------------------
    # Round 2 updates: same-model launch, resume prompt order, owner notice
    # ------------------------------------------------------------------

    def test_r2_launch_model_flag_status_line_and_resume_prompt_ordering(self) -> None:
        repo = self._new_repo()
        code_w, data_w, out_w, err_w = self._handoff(repo, "--write", "--wave", "4")
        self.assertEqual(code_w, 0, f"stderr={err_w}\nstdout={out_w}")
        assert data_w is not None
        prompt = data_w["resume_prompt"]

        # Resume prompt opens with exact coordinator framing and ordered startup steps:
        # SKILL.md -> wave-handoff --read -> live prs/backlog/worktrees -> state picked-up wave.
        self.assertTrue(
            prompt.startswith("You are the Coordinator for this repo"),
            f"Unexpected resume_prompt opening: {prompt!r}",
        )
        skill_path_str = str(SKILL_MD.resolve())
        idx_skill = prompt.find(skill_path_str)
        idx_read = prompt.find("wave-handoff --read")
        idx_live = prompt.find("prs")
        idx_wave = prompt.find("Wave 5")
        self.assertGreater(idx_skill, 0, f"Missing resolved SKILL.md path in: {prompt!r}")
        self.assertGreater(idx_read, idx_skill, "SKILL.md must come before wave-handoff --read")
        self.assertGreater(idx_live, idx_read, "wave-handoff --read must come before live state")
        self.assertGreater(idx_wave, 0, "Expected next wave (Wave 5) in resume_prompt")
        self.assertIn("backlog", prompt)
        self.assertIn("worktrees", prompt)
        self.assertRegex(prompt, r"(?i)first message[^\n]*Wave 5")

        with tempfile.TemporaryDirectory() as bin_tmp:
            tmp_root = Path(bin_tmp)
            empty_home = tmp_root / "home"
            empty_home.mkdir()
            fake_bin_dir = tmp_root / "bin"
            fake_bin_dir.mkdir()
            args_log = tmp_root / "captured_args.json"
            _write_fake_agentapi(fake_bin_dir, args_log)
            env = _isolated_agentapi_env(empty_home, extra_bin_dir=fake_bin_dir)

            # 1) --launch WITH --model passes --model=<id> and names the model in status_line.
            with mock.patch.dict(os.environ, env, clear=True):
                code_m, data_m, out_m, err_m = self._handoff(
                    repo, "--launch", "--model", "frontier-test-model"
                )
            self.assertEqual(code_m, 0, f"stderr={err_m}\nstdout={out_m}")
            assert data_m is not None
            self.assertTrue(data_m["launched"])
            self.assertEqual(data_m["model"], "frontier-test-model")
            self.assertFalse(data_m["model_omitted"])
            self.assertIn("frontier-test-model", data_m["status_line"])
            self.assertNotIn("--model was omitted", data_m["status_line"])
            argv_with_model = json.loads(args_log.read_text(encoding="utf-8"))
            self.assertIn("--model=frontier-test-model", argv_with_model)

            # 2) --launch WITHOUT --model on a newly written note omits --model and notes it.
            code_w2, _, _, err_w2 = self._handoff(repo, "--write", "--wave", "4")
            self.assertEqual(code_w2, 0, err_w2)
            with mock.patch.dict(os.environ, env, clear=True):
                code_o, data_o, out_o, err_o = self._handoff(repo, "--launch")
            self.assertEqual(code_o, 0, f"stderr={err_o}\nstdout={out_o}")
            assert data_o is not None
            self.assertTrue(data_o["launched"])
            self.assertIsNone(data_o["model"])
            self.assertTrue(data_o["model_omitted"])
            self.assertIn("--model", data_o["status_line"])
            self.assertRegex(data_o["status_line"], r"(?i)omitted")
            argv_no_model = json.loads(args_log.read_text(encoding="utf-8"))
            self.assertFalse(any(a.startswith("--model=") for a in argv_no_model))

    def test_r2_skill_and_gate6_document_same_model_and_owner_handoff_lines(self) -> None:
        skill_body = _body_of(SKILL_MD.read_text(encoding="utf-8"))
        gate6_body = _body_of(GATE6_MD.read_text(encoding="utf-8"))
        self.assertLessEqual(len(skill_body.encode("utf-8")), 20_000)

        for label, text in (("SKILL.md", skill_body), ("gate-6-after-merge.md", gate6_body)):
            self.assertIn("--launch --model", text, f"{label} must instruct --launch --model")
            self.assertRegex(
                text,
                r"(?i)cannot tell[^\n]*model|omit[^\n]*--model",
                f"{label} must state what to do when current model cannot be determined",
            )
            self.assertRegex(
                text,
                r"(?i)one line[^\n]*new conversation",
                f"{label} must instruct ending old conversation with one line naming the new one",
            )
            self.assertRegex(
                text,
                r"(?i)first message[^\n]*wave|wave[^\n]*first message",
                f"{label} must instruct the new conversation's first message to state its wave",
            )

    # ------------------------------------------------------------------
    # Round 3 fixes: duplicate launch refusal, timeout handling, non-stalling holds
    # ------------------------------------------------------------------

    def test_r3_duplicate_launch_refused_until_rewrite_and_timeout_warns(self) -> None:
        repo = self._new_repo()
        code_w, _, _, err_w = self._handoff(repo, "--write", "--wave", "6")
        self.assertEqual(code_w, 0, err_w)

        with tempfile.TemporaryDirectory() as bin_tmp:
            tmp_root = Path(bin_tmp)
            empty_home = tmp_root / "home"
            empty_home.mkdir()
            fake_bin_dir = tmp_root / "bin"
            fake_bin_dir.mkdir()
            args_log = tmp_root / "captured_args.json"
            _write_fake_agentapi(fake_bin_dir, args_log)
            env = _isolated_agentapi_env(empty_home, extra_bin_dir=fake_bin_dir)

            # First --launch succeeds and records conversation ID in wave_handoff_state.json.
            with mock.patch.dict(os.environ, env, clear=True):
                code_1, data_1, out_1, err_1 = self._handoff(repo, "--launch")
            self.assertEqual(code_1, 0, f"stderr={err_1}\nstdout={out_1}")
            assert data_1 is not None
            self.assertTrue(data_1["launched"])
            self.assertEqual(data_1["conversation_id"], "conv-wave-5")

            # Second --launch for the SAME note refuses and names the running conversation ID.
            args_log.unlink()
            with mock.patch.dict(os.environ, env, clear=True):
                code_2, data_2, out_2, err_2 = self._handoff(repo, "--launch")
            self.assertEqual(code_2, 1, f"Expected duplicate launch refusal: {out_2}\n{err_2}")
            assert data_2 is not None
            self.assertFalse(data_2["launched"])
            self.assertTrue(data_2.get("already_launched"))
            self.assertIn("conv-wave-5", data_2["status_line"])
            self.assertFalse(args_log.exists(), "Duplicate --launch must not re-invoke agentapi")

            # A new --write clears the recorded launch state so --launch works again.
            code_w2, _, _, err_w2 = self._handoff(repo, "--write", "--wave", "7")
            self.assertEqual(code_w2, 0, err_w2)
            with mock.patch.dict(os.environ, env, clear=True):
                code_3, data_3, out_3, err_3 = self._handoff(repo, "--launch")
            self.assertEqual(code_3, 0, f"stderr={err_3}\nstdout={out_3}")
            assert data_3 is not None
            self.assertTrue(data_3["launched"])
            self.assertTrue(args_log.exists())

            # When agentapi new-conversation times out, report uncertain launch (never in-place).
            code_w3, _, _, err_w3 = self._handoff(repo, "--write", "--wave", "8")
            self.assertEqual(code_w3, 0, err_w3)
            import subprocess as _sp

            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(
                    self.cli,
                    "_exec_agentapi",
                    side_effect=_sp.TimeoutExpired(cmd=["agentapi"], timeout=30),
                ),
            ):
                code_t, data_t, out_t, err_t = self._handoff(repo, "--launch")
            self.assertEqual(code_t, 1, f"stdout={out_t}\nstderr={err_t}")
            assert data_t is not None
            self.assertFalse(data_t["launched"])
            self.assertTrue(data_t.get("timed_out"))
            self.assertIn("may have started, check before continuing", data_t["status_line"])
            self.assertNotIn("continuing next wave in this conversation", data_t["status_line"])

            # A blind retry after timeout on the same note also refuses instead of double-launching.
            args_log.unlink()
            with mock.patch.dict(os.environ, env, clear=True):
                code_t2, data_t2, _, _ = self._handoff(repo, "--launch")
            self.assertEqual(code_t2, 1)
            assert data_t2 is not None
            self.assertFalse(data_t2["launched"])
            self.assertIn("may have started, check before continuing", data_t2["status_line"])
            self.assertFalse(args_log.exists())

    def test_r3_hold_never_stalls_work_in_cli_and_docs(self) -> None:
        repo = self._new_repo()
        (repo / "owner_wip.txt").write_text("uncommitted\n", encoding="utf-8")

        code_j, data_j, out_j, err_j = self._handoff(repo, "--write")
        self.assertEqual(code_j, 1, f"stdout={out_j}\nstderr={err_j}")
        assert data_j is not None
        self.assertTrue(data_j["held"])
        self.assertRegex(data_j.get("guidance", ""), r"(?i)carry on[^\n]*this conversation")
        self.assertRegex(data_j.get("status_line", ""), r"(?i)carry on[^\n]*this conversation")

        code_t, out_t, err_t = run_cli(
            self.cli, ["--repo-dir", str(repo), "wave-handoff", "--write"]
        )
        self.assertEqual(code_t, 1, err_t)
        self.assertIn("unsaved_work", out_t)
        self.assertRegex(out_t, r"(?i)carry on[^\n]*this conversation")

        skill_body = _body_of(SKILL_MD.read_text(encoding="utf-8"))
        gate6_body = _body_of(GATE6_MD.read_text(encoding="utf-8"))
        self.assertLessEqual(len(skill_body.encode("utf-8")), 20_000)
        for label, text in (("SKILL.md", skill_body), ("gate-6-after-merge.md", gate6_body)):
            self.assertRegex(
                text,
                r"(?i)clear[^\n]*carry on[^\n]*this conversation",
                f"{label} must instruct carrying on in this conversation when a hold cannot clear",
            )


if __name__ == "__main__":
    unittest.main()
