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

"""Behavioral tests for #119 (verify-gate HEAD pinning) and #122 (sensitive fast-track)."""

from __future__ import annotations

import ast
import json
import subprocess
import sys
import tempfile
import threading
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
    pr_node,
    review_comment,
    run_cli,
    set_origin_main,
    write_config,
)


def _read_receipts(repo: Path) -> list[dict[str, Any]]:
    path = repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
    if not path.is_file():
        return []
    return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


class Issue119VerifyGateHeadPinningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        write_config(self.repo, gate_command="true", settle_seconds=0, default_reviewers=[])
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: add coordinator config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

    def test_ac1_verify_gate_pins_unchanged_clean_head_and_records_receipt(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/119-clean", "origin/main")
        start_sha = commit_file(self.repo, "src/app.py", "VAL = 1\n", "feat: add app")

        code, out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "verify-gate", "--issue", "119", "--json"],
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertTrue(payload["passed"])
        self.assertFalse(payload["head_moved"])
        self.assertFalse(payload["retry_required"])
        self.assertTrue(payload["receipt_recorded"])
        self.assertIsNone(payload["receipt_warning"])
        self.assertEqual(payload["start_head_oid"], start_sha)
        self.assertEqual(payload["end_head_oid"], start_sha)
        self.assertEqual(payload["head_oid"], start_sha)

        receipts = _read_receipts(self.repo)
        self.assertEqual(len(receipts), 1)
        self.assertEqual(receipts[0]["head_oid"], start_sha)
        self.assertTrue(receipts[0]["passed"])

    def test_ac2_verify_gate_refuses_receipt_when_head_advances_during_gate_command(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/119-move", "origin/main")
        start_sha = commit_file(self.repo, "src/app.py", "VAL = 1\n", "feat: initial")

        advance_cmd = (
            'python3 -c "'
            "import pathlib, subprocess; "
            "pathlib.Path('src/extra.py').write_text('EXTRA = 2\\n', encoding='utf-8'); "
            "subprocess.run(['git', 'add', 'src/extra.py'], check=True); "
            "subprocess.run(['git', 'commit', '-q', '-m', 'feat: advance during gate'], check=True)"
            '"'
        )
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "119",
                "--gate-command",
                advance_cmd,
                "--json",
            ],
        )
        end_sha = git(self.repo, "rev-parse", "HEAD")
        self.assertNotEqual(start_sha, end_sha)
        self.assertEqual(code, 1, err or out)
        payload = json.loads(out)
        self.assertFalse(payload["passed"], err or out)
        self.assertTrue(payload["head_moved"], err or out)
        self.assertTrue(payload["retry_required"], err or out)
        self.assertEqual(payload["command_exit_code"], 0, err or out)
        self.assertFalse(payload["receipt_recorded"], err or out)
        self.assertEqual(payload["start_head_oid"], start_sha)
        self.assertEqual(payload["end_head_oid"], end_sha)
        warning = str(payload.get("receipt_warning") or "")
        self.assertIn(start_sha, warning)
        self.assertIn(end_sha, warning)
        self.assertIn("verify-gate", warning)
        self.assertEqual(_read_receipts(self.repo), [])

        # Text mode surfaces the warning naming both SHAs; failing while moving writes no receipt.
        second_start = end_sha
        fail_and_advance_cmd = (
            'python3 -c "'
            "import pathlib, subprocess, sys; "
            "pathlib.Path('src/third.py').write_text('THIRD = 3\\n', encoding='utf-8'); "
            "subprocess.run(['git', 'add', 'src/third.py'], check=True); "
            "subprocess.run(['git', 'commit', '-q', '-m', 'feat: advance and fail'], check=True); "
            "sys.exit(1)"
            '"'
        )
        code_txt, out_txt, _err_txt = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "119",
                "--gate-command",
                fail_and_advance_cmd,
            ],
        )
        second_end = git(self.repo, "rev-parse", "HEAD")
        self.assertEqual(code_txt, 1)
        self.assertIn(second_start, out_txt)
        self.assertIn(second_end, out_txt)
        self.assertEqual(_read_receipts(self.repo), [])

    def test_ac2_verify_gate_refuses_receipt_when_head_advances_while_queued(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/119-queue", "origin/main")
        start_sha = commit_file(self.repo, "src/app.py", "VAL = 1\n", "feat: before queue")

        rt_dir = self.repo / ".agents" / "coordinator" / "runtime"
        rt_dir.mkdir(parents=True, exist_ok=True)
        holder = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
        self.addCleanup(lambda: holder.poll() is None and holder.kill())
        queue_path = rt_dir / "gate_queue.json"
        queue_path.write_text(
            json.dumps(
                {
                    "next_seq": 2,
                    "max_parallel_gates": 1,
                    "entries": [
                        {
                            "seq": 1,
                            "issue": 999,
                            "pid": holder.pid,
                            "worktree": str(self.repo),
                            "state": "running",
                            "slot": 0,
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        result: dict[str, Any] = {}

        def run_vg() -> None:
            result["out"] = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "verify-gate",
                    "--issue",
                    "119",
                    "--max-parallel-gates",
                    "1",
                    "--json",
                ],
            )

        thread = threading.Thread(target=run_vg, daemon=True)
        thread.start()

        # Wait until verify-gate enqueues behind slot 0, then advance HEAD before releasing slot.
        deadline = time.monotonic() + 5.0
        saw_queued = False
        while time.monotonic() < deadline:
            if queue_path.is_file():
                entries = json.loads(queue_path.read_text(encoding="utf-8")).get("entries", [])
                if any(e.get("issue") == 119 and e.get("state") == "queued" for e in entries):
                    saw_queued = True
                    break
            time.sleep(0.02)
        self.assertTrue(saw_queued, "verify-gate did not enqueue behind slot 0")

        end_sha = commit_file(self.repo, "src/queued_move.py", "Q = 1\n", "feat: moved in queue")
        holder.terminate()
        holder.wait(timeout=5)
        thread.join(timeout=10)
        self.assertFalse(thread.is_alive(), "verify-gate thread did not finish")

        _code, out, err = result["out"]
        self.assertEqual(_code, 1, err or out)
        payload = json.loads(out)
        self.assertFalse(payload["passed"], err or out)
        self.assertTrue(payload["head_moved"], err or out)
        self.assertTrue(payload["retry_required"], err or out)
        self.assertFalse(payload["receipt_recorded"], err or out)
        self.assertEqual(payload["start_head_oid"], start_sha)
        self.assertEqual(payload["end_head_oid"], end_sha)
        warning = str(payload.get("receipt_warning") or "")
        self.assertIn(start_sha, warning)
        self.assertIn(end_sha, warning)
        self.assertEqual(_read_receipts(self.repo), [])

    def test_ac3_promote_ready_refuses_commit_that_advanced_during_verify_gate(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/119-promote", "origin/main")
        commit_file(self.repo, "src/app.py", "VAL = 1\n", "feat: first")
        advance_cmd = (
            'python3 -c "'
            "import pathlib, subprocess; "
            "pathlib.Path('src/moved.py').write_text('M = 1\\n', encoding='utf-8'); "
            "subprocess.run(['git', 'add', 'src/moved.py'], check=True); "
            "subprocess.run(['git', 'commit', '-q', '-m', 'feat: advanced'], check=True)"
            '"'
        )
        _code, out_vg, _err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "119",
                "--gate-command",
                advance_cmd,
                "--json",
            ],
        )
        vg_payload = json.loads(out_vg)
        self.assertFalse(vg_payload["receipt_recorded"])
        new_sha = git(self.repo, "rev-parse", "HEAD")

        node = pr_node(
            119,
            new_sha,
            is_draft=True,
            branch="feat/119-promote",
            comments=[
                review_comment(
                    f"### Adversarial Review — Round 1 (`{new_sha[:7]}`) — LGTM\n\nVerified.",
                    at="2026-11-07T12:00:00Z",
                )
            ],
            files=["src/app.py", "src/moved.py"],
        )
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", return_value=[]),
            mock.patch.object(self.cli, "run_gh_cli", return_value=""),
        ):
            code_pr, out_pr, err_pr = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "119",
                    "--issue",
                    "119",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertNotEqual(code_pr, 0, err_pr or out_pr)
        res = json.loads(out_pr)
        blocker_codes = [b["code"] for b in res.get("blockers", [])]
        self.assertIn("LOCAL_GATE_NOT_VERIFIED_ON_HEAD", blocker_codes)

    def test_round1_b1_dirty_start_cleaned_during_gate_refuses_receipt(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/119-dirty-start", "origin/main")
        start_sha = commit_file(self.repo, "src/app.py", "VAL = 'broken'\n", "feat: broken")
        # Leave an uncommitted edit at start, then let gate_command revert it to clean.
        (self.repo / "src/app.py").write_text("VAL = 'fixed'\n", encoding="utf-8")
        clean_cmd = (
            'python3 -c "'
            "import pathlib, subprocess; "
            "assert 'fixed' in pathlib.Path('src/app.py').read_text(encoding='utf-8'); "
            "subprocess.run(['git', 'checkout', '-q', '--', 'src/app.py'], check=True)"
            '"'
        )
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "119",
                "--gate-command",
                clean_cmd,
                "--json",
            ],
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertEqual(payload["start_head_oid"], start_sha)
        self.assertEqual(payload["end_head_oid"], start_sha)
        self.assertFalse(payload["receipt_recorded"])
        self.assertIn("uncommitted changes", str(payload.get("receipt_warning") or ""))
        self.assertEqual(_read_receipts(self.repo), [])


class Issue122SensitiveFastTrackAndWarningsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        commit_file(
            self.repo,
            ".agents/coordinator/review-pitfalls.md",
            "# Pitfalls\n",
            "chore: add pitfalls",
        )
        commit_file(self.repo, "docs/PRD.md", "# PRD\n", "docs: add PRD")
        commit_file(self.repo, "auth/notes.md", "# Auth notes\n", "docs: add auth notes")
        commit_file(self.repo, ".githooks/pre-push", "#!/bin/sh\nexit 0\n", "chore: add hook")
        verify_script = self.repo / "scripts" / "verify.sh"
        verify_script.parent.mkdir(parents=True, exist_ok=True)
        verify_script.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        verify_script.chmod(0o755)
        git(self.repo, "add", "--", "scripts/verify.sh")
        git(self.repo, "commit", "-q", "-m", "chore: add gate script")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

    def _run_vg(self, branch: str, rel_path: str, content: str) -> dict[str, Any]:
        git(self.repo, "checkout", "-q", "-b", branch, "origin/main")
        target = self.repo / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        if rel_path == "scripts/verify.sh":
            target.chmod(0o755)
        git(self.repo, "add", "--", rel_path)
        git(self.repo, "commit", "-q", "-m", f"update {rel_path}")
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "122",
                "--base",
                "origin/main",
                "--json",
            ],
        )
        self.assertEqual(code, 0, err or out)
        return json.loads(out)

    def _run_backlog(self, issues: list[dict[str, Any]]) -> dict[str, Any]:
        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if "/issues?" in endpoint:
                return issues if "page=1" in endpoint or "page=" not in endpoint else []
            return []

        with (
            mock.patch.object(
                self.cli, "load_command_tickets", side_effect=AssertionError("unexpected")
            ),
            mock.patch.object(self.cli, "_fetch_open_prs_with_fallback", return_value=([], None)),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
        ):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "backlog", "--no-cache", "--json"],
            )
        self.assertEqual(code, 0, err or out)
        return json.loads(out)

    def test_ac4_legacy_fast_track_globs_never_fast_track_sensitive_paths(self) -> None:
        # 1. Legacy fast_track_globs with default sensitive_paths + gate_command script.
        legacy_globs = [
            ".agents/**",
            ".githooks/**",
            "scripts/**",
            "**/*.md",
            "docs/**",
            "LICENSE",
            ".gitignore",
        ]
        write_config(
            self.repo,
            gate_command="./scripts/verify.sh",
            fast_track_globs=legacy_globs,
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: legacy coordinator config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (rel_path, body) in enumerate(
            [
                (
                    ".agents/coordinator/coordinator.json",
                    json.dumps(
                        {
                            "gate_command": "./scripts/verify.sh",
                            "fast_track_globs": legacy_globs,
                            "settle_seconds": 10,
                        }
                    )
                    + "\n",
                ),
                (".agents/coordinator/review-pitfalls.md", "# Pitfalls\n- keep strict\n"),
                (".githooks/pre-push", "#!/bin/sh\necho check\n"),
                (".githooks/notes.md", "# Hook notes\n"),
                ("scripts/verify.sh", "#!/bin/sh\necho ok\n"),
                ("auth/notes.md", "# Auth design\n"),
            ],
            start=1,
        ):
            with self.subTest(case="legacy_defaults", path=rel_path):
                payload = self._run_vg(f"feat/122-def-{idx}", rel_path, body)
                self.assertFalse(payload["fast_track_eligible"], payload)

        # Mixed non-sensitive + sensitive edit on one branch must NOT be fast-track eligible.
        with self.subTest(case="mixed_readme_and_hook"):
            git(self.repo, "checkout", "-q", "-b", "feat/122-mixed", "origin/main")
            commit_file(self.repo, "README.md", "# Widget\nUpdated doc.\n", "update readme")
            commit_file(self.repo, ".githooks/pre-push", "#!/bin/sh\necho mixed\n", "update hook")
            code_mix, out_mix, err_mix = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "verify-gate",
                    "--issue",
                    "122",
                    "--base",
                    "origin/main",
                    "--json",
                ],
            )
            self.assertEqual(code_mix, 0, err_mix or out_mix)
            self.assertFalse(json.loads(out_mix)["fast_track_eligible"])

        # 2. Custom sensitive_paths + legacy fast_track_globs blocks custom path AND hard floor.
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command="./scripts/verify.sh",
            sensitive_paths=["custom/secret_notes.md"],
            fast_track_globs=legacy_globs,
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: custom sensitive_paths")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (rel_path, body) in enumerate(
            [
                ("custom/secret_notes.md", "# Secret notes\n"),
                (
                    ".agents/coordinator/coordinator.json",
                    json.dumps(
                        {
                            "gate_command": "./scripts/verify.sh",
                            "sensitive_paths": ["custom/secret_notes.md"],
                            "fast_track_globs": legacy_globs,
                            "dry_run": True,
                        }
                    )
                    + "\n",
                ),
                (".githooks/pre-push", "#!/bin/sh\necho custom-hook\n"),
            ],
            start=1,
        ):
            with self.subTest(case="custom_sensitive", path=rel_path):
                payload = self._run_vg(f"feat/122-cust-{idx}", rel_path, body)
                self.assertFalse(payload["fast_track_eligible"], payload)

        # 3. sensitive_paths: [] cannot disable hard floor (.agents/coordinator/**, .githooks/**).
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command="./scripts/verify.sh",
            sensitive_paths=[],
            fast_track_globs=legacy_globs,
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: empty sensitive_paths")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (rel_path, body) in enumerate(
            [
                (
                    ".agents/coordinator/coordinator.json",
                    json.dumps(
                        {
                            "gate_command": "./scripts/verify.sh",
                            "sensitive_paths": [],
                            "fast_track_globs": legacy_globs,
                            "auto_merge": True,
                        }
                    )
                    + "\n",
                ),
                (".agents/coordinator/review-pitfalls.md", "# Pitfalls\n- floor\n"),
                (".githooks/pre-push", "#!/bin/sh\necho floor\n"),
                (".githooks/notes.md", "# Hook md\n"),
            ],
            start=1,
        ):
            with self.subTest(case="empty_sensitive_hard_floor", path=rel_path):
                payload = self._run_vg(f"feat/122-floor-{idx}", rel_path, body)
                self.assertFalse(payload["fast_track_eligible"], payload)

    def test_round1_b2_renaming_sensitive_file_out_stays_not_fast_track(self) -> None:
        legacy_globs = [".agents/**", "**/*.md", "docs/**"]
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command="./scripts/verify.sh",
            fast_track_globs=legacy_globs,
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: config for rename checks")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (src, dst) in enumerate(
            [
                (".githooks/pre-push", "docs/pre-push.md"),
                (".agents/coordinator/review-pitfalls.md", "docs/pitfalls.md"),
                ("scripts/verify.sh", "docs/verify.md"),
            ],
            start=1,
        ):
            with self.subTest(src=src, dst=dst):
                git(self.repo, "checkout", "-q", "-b", f"feat/122-mv-{idx}", "origin/main")
                git(self.repo, "mv", src, dst)
                git(self.repo, "commit", "-q", "-m", f"rename {src} to {dst}")
                code, out, err = run_cli(
                    self.cli,
                    [
                        "--repo-dir",
                        str(self.repo),
                        "verify-gate",
                        "--issue",
                        "122",
                        "--base",
                        "origin/main",
                        "--skip-command",
                        "--json",
                    ],
                )
                self.assertEqual(code, 0, err or out)
                self.assertFalse(json.loads(out)["fast_track_eligible"])

    def test_round1_b3_committed_ignored_coord_files_stay_not_fast_track(self) -> None:
        legacy_globs = [".agents/**", "**/*.md", "docs/**"]
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command="true",
            sensitive_paths=[],
            fast_track_globs=legacy_globs,
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: empty sensitive_paths for b3")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (rel_path, body) in enumerate(
            [
                (".agents/coordinator/coordinator.local.json", '{"dry_run": true}\n'),
                (".agents/coordinator/nit-backlog.md", "# Nits\n"),
                (
                    ".agents/coordinator/runtime/gate_receipts.jsonl",
                    '{"head_oid": "0000000000000001", "passed": true}\n',
                ),
            ],
            start=1,
        ):
            with self.subTest(path=rel_path):
                git(self.repo, "checkout", "-q", "-b", f"feat/122-b3-{idx}", "origin/main")
                commit_file(self.repo, "README.md", f"# Widget\nChange {idx}.\n", "docs: readme")
                target = self.repo / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(body, encoding="utf-8")
                git(self.repo, "add", "-f", "--", rel_path)
                git(self.repo, "commit", "-q", "-m", f"commit {rel_path}")
                code, out, err = run_cli(
                    self.cli,
                    [
                        "--repo-dir",
                        str(self.repo),
                        "verify-gate",
                        "--issue",
                        "122",
                        "--base",
                        "origin/main",
                        "--json",
                    ],
                )
                self.assertEqual(code, 0, err or out)
                self.assertFalse(json.loads(out)["fast_track_eligible"])

    def test_ac4_backlog_never_fast_tracks_sensitive_paths(self) -> None:
        legacy_globs = [
            ".agents/**",
            ".githooks/**",
            "scripts/**",
            "**/*.md",
            "docs/**",
            "LICENSE",
            ".gitignore",
        ]
        # 4a. backlog --json with unset sensitive_paths blocks default + gate_command script.
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            backlog_source="github",
            gate_command="./scripts/verify.sh",
            fast_track_globs=legacy_globs,
            ready_labels=["ready-for-agent"],
        )
        default_issues = [
            {
                "number": 199,
                "title": "Docs: update auth notes",
                "body": "Update `auth/notes.md` with login flow.",
                "state": "open",
                "user": {"login": "leaddev", "type": "User"},
                "author_association": "OWNER",
                "labels": [{"name": "ready-for-agent"}, {"name": "docs"}],
                "assignees": [],
                "html_url": "https://github.com/acme-org/widget-api/issues/199",
                "issue_dependencies_summary": {"blocked_by": 0},
            },
            {
                "number": 200,
                "title": "Update verification script",
                "body": "Update `scripts/verify.sh` to run ruff.",
                "state": "open",
                "user": {"login": "leaddev", "type": "User"},
                "author_association": "OWNER",
                "labels": [{"name": "ready-for-agent"}],
                "assignees": [],
                "html_url": "https://github.com/acme-org/widget-api/issues/200",
                "issue_dependencies_summary": {"blocked_by": 0},
            },
        ]
        bl_defaults = self._run_backlog(default_issues)
        ready_def = {r["number"]: r for r in bl_defaults["dispatchable_ready"]}
        self.assertFalse(ready_def[199]["non_code_ticket"])
        self.assertEqual(ready_def[199]["doc_overlap_files"], [])
        self.assertIn("auth/notes.md", ready_def[199]["code_overlap_files"])
        self.assertFalse(ready_def[200]["non_code_ticket"])
        self.assertEqual(ready_def[200]["doc_overlap_files"], [])
        self.assertIn("scripts/verify.sh", ready_def[200]["code_overlap_files"])

        # 4b. backlog --json with custom sensitive_paths also blocks hard floor + custom path.
        write_config(
            self.repo,
            backlog_source="github",
            gate_command="./scripts/verify.sh",
            sensitive_paths=["custom/secret_notes.md"],
            fast_track_globs=legacy_globs,
            ready_labels=["ready-for-agent"],
        )
        commit_file(self.repo, "custom/secret_notes.md", "# Custom\n", "add custom file")
        issues = [
            {
                "number": 201,
                "title": "Docs: update coordinator config",
                "body": "Update `.agents/coordinator/coordinator.json` settings.",
                "state": "open",
                "user": {"login": "leaddev", "type": "User"},
                "author_association": "OWNER",
                "labels": [{"name": "ready-for-agent"}, {"name": "docs"}],
                "assignees": [],
                "html_url": "https://github.com/acme-org/widget-api/issues/201",
                "issue_dependencies_summary": {"blocked_by": 0},
            },
            {
                "number": 202,
                "title": "Update hook docs",
                "body": "Update `.githooks/notes.md` with push rules.",
                "state": "open",
                "user": {"login": "leaddev", "type": "User"},
                "author_association": "OWNER",
                "labels": [{"name": "ready-for-agent"}],
                "assignees": [],
                "html_url": "https://github.com/acme-org/widget-api/issues/202",
                "issue_dependencies_summary": {"blocked_by": 0},
            },
            {
                "number": 203,
                "title": "Update custom sensitive note",
                "body": "Edit `custom/secret_notes.md`.",
                "state": "open",
                "user": {"login": "leaddev", "type": "User"},
                "author_association": "OWNER",
                "labels": [{"name": "ready-for-agent"}],
                "assignees": [],
                "html_url": "https://github.com/acme-org/widget-api/issues/203",
                "issue_dependencies_summary": {"blocked_by": 0},
            },
        ]
        bl = self._run_backlog(issues)
        ready = {r["number"]: r for r in bl["dispatchable_ready"]}
        for num in (201, 202, 203):
            self.assertFalse(ready[num]["non_code_ticket"], f"Issue #{num} must not fast-track")
            self.assertEqual(ready[num]["doc_overlap_files"], [], f"Issue #{num} doc_overlap")
            self.assertTrue(ready[num]["code_overlap_files"], f"Issue #{num} code_overlap")

    def test_ac5_pure_non_sensitive_markdown_remains_fast_track_eligible(self) -> None:
        write_config(
            self.repo,
            gate_command="true",
            fast_track_globs=[".agents/**", "**/*.md", "docs/**", "LICENSE", ".gitignore"],
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: legacy config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        for idx, (rel_path, body) in enumerate(
            [
                ("README.md", "# Widget\nUpdated docs.\n"),
                ("docs/PRD.md", "# PRD\nUpdated section.\n"),
            ],
            start=1,
        ):
            with self.subTest(path=rel_path):
                payload = self._run_vg(f"docs/122-clean-{idx}", rel_path, body)
                self.assertTrue(payload["fast_track_eligible"], payload)

        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            backlog_source="github",
            gate_command="true",
            fast_track_globs=["[!.]*.md", "docs/**", "LICENSE", ".gitignore"],
            ready_labels=["ready-for-agent"],
        )
        bl = self._run_backlog(
            [
                {
                    "number": 204,
                    "title": "Docs: update PRD",
                    "body": "Update `docs/PRD.md` with new examples.",
                    "state": "open",
                    "user": {"login": "leaddev", "type": "User"},
                    "author_association": "OWNER",
                    "labels": [{"name": "ready-for-agent"}, {"name": "docs"}],
                    "assignees": [],
                    "html_url": "https://github.com/acme-org/widget-api/issues/204",
                    "issue_dependencies_summary": {"blocked_by": 0},
                }
            ]
        )
        ready = {r["number"]: r for r in bl["dispatchable_ready"]}
        self.assertTrue(ready[204]["non_code_ticket"])
        self.assertEqual(ready[204]["doc_overlap_files"], ["docs/PRD.md"])

    def test_ac6_info_and_audit_ci_parity_warn_on_legacy_fast_track_globs_only(self) -> None:
        wf_dir = self.repo / ".github" / "workflows"
        wf_dir.mkdir(parents=True, exist_ok=True)
        (wf_dir / "ci.yml").write_text("run: pytest\n", encoding="utf-8")

        # 1. Legacy fast_track_globs triggers warnings in info and audit-ci-parity (JSON & text).
        write_config(
            self.repo,
            gate_command="pytest",
            fast_track_globs=[".agents/**", "**/*.md", "docs/**", "LICENSE", ".gitignore"],
        )

        code_i_json, out_i_json, err_i_json = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "info", "--json"]
        )
        self.assertEqual(code_i_json, 0, err_i_json)
        info_data = json.loads(out_i_json)
        info_warns = info_data["config_warnings"]
        self.assertTrue(info_warns, info_data)
        info_warn_txt = " ".join(info_warns)
        self.assertIn(".agents/**", info_warn_txt)
        self.assertIn("**/*.md", info_warn_txt)
        self.assertIn("[!.]*.md", info_warn_txt)

        code_i_txt, out_i_txt, err_i_txt = run_cli(self.cli, ["--repo-dir", str(self.repo), "info"])
        self.assertEqual(code_i_txt, 0, err_i_txt)
        self.assertIn("WARNING:", out_i_txt)
        for warning in info_warns:
            self.assertIn(warning, out_i_txt)

        code_a_json, out_a_json, err_a_json = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "audit-ci-parity", "--json"]
        )
        self.assertEqual(code_a_json, 0, err_a_json)
        audit_data = json.loads(out_a_json)
        self.assertTrue(audit_data["passed"])
        audit_warns = audit_data["config_warnings"]
        self.assertTrue(audit_warns, audit_data)
        audit_warn_txt = " ".join(audit_warns)
        self.assertIn(".agents/**", audit_warn_txt)
        self.assertIn("**/*.md", audit_warn_txt)

        code_a_txt, out_a_txt, err_a_txt = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "audit-ci-parity"]
        )
        self.assertEqual(code_a_txt, 0, err_a_txt)
        self.assertIn("warning:", out_a_txt.lower())
        for warning in audit_warns:
            self.assertIn(warning, out_a_txt)

        # 2. Single legacy glob alone (e.g. **/*.md or .agents/**) also triggers a warning.
        for single_glob in ("**/*.md", ".agents/**"):
            with self.subTest(single_glob=single_glob):
                write_config(
                    self.repo,
                    gate_command="pytest",
                    fast_track_globs=[single_glob, "docs/**"],
                )
                _, out_si, _ = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
                si_warns = json.loads(out_si)["config_warnings"]
                self.assertTrue(si_warns)
                self.assertIn(single_glob, " ".join(si_warns))
                self.assertIn("[!.]*.md", " ".join(si_warns))

                _, out_sa, _ = run_cli(
                    self.cli, ["--repo-dir", str(self.repo), "audit-ci-parity", "--json"]
                )
                sa_warns = json.loads(out_sa)["config_warnings"]
                self.assertTrue(sa_warns)
                self.assertIn(single_glob, " ".join(sa_warns))

        # 3. Updated fast_track_globs stays quiet in both info and audit-ci-parity.
        write_config(
            self.repo,
            gate_command="pytest",
            fast_track_globs=["[!.]*.md", "docs/**", "LICENSE", ".gitignore"],
        )
        _, out_i_clean, _ = run_cli(self.cli, ["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(json.loads(out_i_clean)["config_warnings"], [])
        _, out_i_clean_txt, _ = run_cli(self.cli, ["--repo-dir", str(self.repo), "info"])
        self.assertNotIn("WARNING:", out_i_clean_txt)
        for warning in info_warns:
            self.assertNotIn(warning, out_i_clean_txt)

        _, out_a_clean, _ = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "audit-ci-parity", "--json"]
        )
        self.assertEqual(json.loads(out_a_clean)["config_warnings"], [])
        _, out_a_clean_txt, _ = run_cli(self.cli, ["--repo-dir", str(self.repo), "audit-ci-parity"])
        self.assertNotIn("warning:", out_a_clean_txt.lower())
        for warning in audit_warns:
            self.assertNotIn(warning, out_a_clean_txt)


class StructuralPathPolicyTests(unittest.TestCase):
    def test_ac7_path_policy_module_exists_with_apache_header_and_line_caps(self) -> None:
        scripts_dir = REPO_ROOT / "skills" / "coordinator" / "scripts"
        mod_path = scripts_dir / "coord_lib" / "path_policy.py"
        self.assertTrue(mod_path.is_file(), f"Missing {mod_path}")
        src = mod_path.read_text(encoding="utf-8")
        lines = src.splitlines()
        header = "\n".join(lines[:20])
        self.assertIn("Licensed under the Apache License, Version 2.0", header)

        # path_policy.py must remain a pure leaf module with zero coord_lib / coord_cli imports.
        tree = ast.parse(src, filename=str(mod_path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertFalse(
                        alias.name == "coord_cli" or alias.name.startswith("coord_lib"),
                        f"path_policy.py must be a leaf module, found import {alias.name}",
                    )
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0, "path_policy.py must have no relative imports")
                mod = node.module or ""
                self.assertFalse(
                    mod == "coord_cli" or mod.startswith("coord_lib"),
                    f"path_policy.py must be a leaf module, found import from {mod}",
                )

        for py_path in sorted(scripts_dir.rglob("*.py")):
            if "__pycache__" in py_path.parts:
                continue
            count = len(py_path.read_text(encoding="utf-8").splitlines())
            self.assertLessEqual(count, 2500, f"{py_path.name} exceeded 2500 lines ({count})")


class Issue133RenameAndCopyTouchedPathsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        self.gate_log = self.tmp / "gate_exec.log"
        self.full_gate_cmd = (
            f'python3 -c "import pathlib; '
            f"p = pathlib.Path({str(self.gate_log)!r}); "
            f"p.write_text((p.read_text() if p.exists() else '') + 'FULL_GATE\\n')\""
        )
        self.docs_scoped_cmd = (
            f'python3 -c "import pathlib; '
            f"p = pathlib.Path({str(self.gate_log)!r}); "
            f"p.write_text((p.read_text() if p.exists() else '') + 'SCOPED_DOCS\\n')\""
        )
        self.templates_path_cmd = (
            f'python3 -c "import pathlib; '
            f"p = pathlib.Path({str(self.gate_log)!r}); "
            f"p.write_text((p.read_text() if p.exists() else '') + 'TEMPLATES_PATH_GATE\\n')\""
        )
        template_lines = "\n".join(f"welcome line {i}" for i in range(1, 21)) + "\n"
        commit_file(self.repo, "templates/welcome.txt", template_lines, "feat: add template")
        commit_file(
            self.repo,
            ".github/workflows/old.yml",
            "name: old\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - run: echo ok\n",
            "ci: add workflow",
        )
        write_config(
            self.repo,
            gate_command=self.full_gate_cmd,
            fast_track_globs=["[!.]*.md", "docs/**", "LICENSE", ".gitignore"],
            settle_seconds=0,
            default_reviewers=[],
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

    def test_133_ac1_rename_and_copy_to_docs_are_not_fast_track_and_expose_touched_files(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/133-rename-docs", "origin/main")
        (self.repo / "docs" / "examples").mkdir(parents=True, exist_ok=True)
        git(self.repo, "mv", "templates/welcome.txt", "docs/examples/welcome.txt")
        git(self.repo, "commit", "-q", "-m", "docs: move welcome template")

        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertFalse(payload["fast_track_eligible"], payload)
        self.assertEqual(payload["changed_files"], ["docs/examples/welcome.txt"])
        self.assertEqual(
            payload["touched_files"],
            ["docs/examples/welcome.txt", "templates/welcome.txt"],
        )

        # Copy detection: modifying and copying captures both old_p and new_p in diff entries.
        git(self.repo, "checkout", "-q", "-b", "feat/133-copy-docs", "origin/main")
        orig = (self.repo / "templates/welcome.txt").read_text(encoding="utf-8")
        (self.repo / "docs/examples").mkdir(parents=True, exist_ok=True)
        (self.repo / "docs/examples/welcome.txt").write_text(orig, encoding="utf-8")
        (self.repo / "templates/welcome.txt").write_text(orig + "extra\n", encoding="utf-8")
        git(self.repo, "add", "docs/examples/welcome.txt", "templates/welcome.txt")
        git(self.repo, "commit", "-q", "-m", "docs: copy welcome template")

        entries = self.cli._collect_branch_diff_entries(self.repo, "origin/main")
        copy_entries = [e for e in entries if e[0] == "C"]
        self.assertTrue(copy_entries, f"Expected copy diff entry, got {entries}")
        self.assertEqual(
            copy_entries[0][1:], ("templates/welcome.txt", "docs/examples/welcome.txt")
        )
        code_cp, out_cp, err_cp = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(code_cp, 0, err_cp or out_cp)
        cp_payload = json.loads(out_cp)
        self.assertFalse(cp_payload["fast_track_eligible"], cp_payload)
        self.assertIn("templates/welcome.txt", cp_payload["touched_files"])
        self.assertIn("docs/examples/welcome.txt", cp_payload["touched_files"])

    def test_133_ac2_scoped_gates_runs_full_gate_command_when_rename_source_outside_scope(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command=self.full_gate_cmd,
            scoped_gates={"docs/**": self.docs_scoped_cmd},
            fast_track_globs=["[!.]*.md", "docs/**", "LICENSE", ".gitignore"],
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: add docs scoped gate")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "-b", "feat/133-scoped", "origin/main")
        (self.repo / "docs/examples").mkdir(parents=True, exist_ok=True)
        git(self.repo, "mv", "templates/welcome.txt", "docs/examples/welcome.txt")
        git(self.repo, "commit", "-q", "-m", "move template to docs")

        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--json",
            ],
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertIsNone(payload["scoped_gate_pattern"], payload)
        self.assertEqual(payload["gate_command"], self.full_gate_cmd)
        self.assertEqual(self.gate_log.read_text(encoding="utf-8").splitlines(), ["FULL_GATE"])

    def test_133_ac3_path_gates_triggers_on_rename_source_pattern(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        write_config(
            self.repo,
            gate_command="true",
            path_gates={"templates/**": self.templates_path_cmd},
            settle_seconds=0,
        )
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: add templates path gate")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "-b", "feat/133-path-gate", "origin/main")
        (self.repo / "docs/examples").mkdir(parents=True, exist_ok=True)
        git(self.repo, "mv", "templates/welcome.txt", "docs/examples/welcome.txt")
        git(self.repo, "commit", "-q", "-m", "move template to docs")

        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--json",
            ],
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertEqual(len(payload["path_gate_results"]), 1, payload)
        self.assertEqual(payload["path_gate_results"][0]["pattern"], "templates/**")
        self.assertEqual(
            self.gate_log.read_text(encoding="utf-8").splitlines(), ["TEMPLATES_PATH_GATE"]
        )

    def test_133_ac4_rename_out_of_locked_or_unassigned_dir_and_workflow_rename_safe(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/133-locks-drift", "origin/main")
        (self.repo / "docs/examples").mkdir(parents=True, exist_ok=True)
        git(self.repo, "mv", "templates/welcome.txt", "docs/examples/welcome.txt")
        git(self.repo, "mv", ".github/workflows/old.yml", "docs/old.md")
        git(self.repo, "commit", "-q", "-m", "move template and workflow out")

        code_lock, out_lock, err_lock = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--locked-files",
                "templates/**",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(code_lock, 1, err_lock or out_lock)
        lock_payload = json.loads(out_lock)
        self.assertFalse(lock_payload["passed"])
        self.assertIn("templates/welcome.txt", lock_payload["locked_file_collisions"])

        code_drift, out_drift, err_drift = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--assigned-files",
                "docs/**",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(code_drift, 1, err_drift or out_drift)
        drift_payload = json.loads(out_drift)
        self.assertFalse(drift_payload["passed"])
        self.assertIn("templates/welcome.txt", drift_payload["assigned_file_drift"])

        # Deleted workflow source path (.github/workflows/old.yml) must not crash hazard scan.
        code_wf, out_wf, err_wf = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "133",
                "--base",
                "origin/main",
                "--skip-command",
                "--json",
            ],
        )
        self.assertEqual(code_wf, 0, err_wf or out_wf)
        wf_payload = json.loads(out_wf)
        self.assertIn(".github/workflows/old.yml", wf_payload["touched_files"])
        self.assertFalse(wf_payload["fast_track_eligible"])

    def test_133_ac5_collect_touched_paths_public_helper_handles_all_diff_codes(self) -> None:
        diff_entries = [
            ("R", "templates/welcome.txt", "docs/examples/welcome.txt"),
            ("C", "src/base.py", "docs/copied.md"),
            ("D", "legacy/old.py", "legacy/old.py"),
            ("A", "src/added.py", "src/added.py"),
            ("D", "legacy/old_empty.py", ""),
            ("A", "", "src/added_empty.py"),
            ("M", "src/mod.py", "src/mod.py"),
            (
                "M",
                ".agents/coordinator/runtime/gate_queue.json",
                ".agents/coordinator/runtime/gate_queue.json",
            ),
            (
                "M",
                ".agents/coordinator/coordinator.local.json",
                ".agents/coordinator/coordinator.local.json",
            ),
            ("M", ".agents/coordinator/nit-backlog.md", ".agents/coordinator/nit-backlog.md"),
        ]
        touched = self.cli.collect_touched_paths(diff_entries)
        self.assertEqual(
            touched,
            [
                "docs/copied.md",
                "docs/examples/welcome.txt",
                "legacy/old.py",
                "legacy/old_empty.py",
                "src/added.py",
                "src/added_empty.py",
                "src/base.py",
                "src/mod.py",
                "templates/welcome.txt",
            ],
        )
        unfiltered = self.cli.collect_touched_paths(diff_entries, include_ignored=True)
        self.assertIn(".agents/coordinator/runtime/gate_queue.json", unfiltered)
        self.assertIn(".agents/coordinator/coordinator.local.json", unfiltered)
        self.assertIn(".agents/coordinator/nit-backlog.md", unfiltered)


class Issue135VerifyGateHeadMovedExitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo")
        write_config(self.repo, gate_command="true", settle_seconds=0, default_reviewers=[])
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "chore: config")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

    def test_135_ac1_ac3_head_moved_mid_run_exits_one_and_clean_run_exits_zero(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/135-move", "origin/main")
        commit_file(self.repo, "src/app.py", "VAL = 1\n", "feat: clean base")

        # Clean unchanged run: exit 0, passed=True, head_moved=False, retry_required=False.
        code_ok, out_ok, err_ok = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "verify-gate", "--issue", "135", "--json"],
        )
        self.assertEqual(code_ok, 0, err_ok or out_ok)
        ok_payload = json.loads(out_ok)
        self.assertTrue(ok_payload["passed"], ok_payload)
        self.assertFalse(ok_payload["head_moved"], ok_payload)
        self.assertFalse(ok_payload["retry_required"], ok_payload)
        self.assertTrue(ok_payload["receipt_recorded"], ok_payload)
        self.assertEqual(ok_payload["command_exit_code"], 0, ok_payload)

        # Mid-run HEAD advance with command exit 0: exit 1, passed=False, retry_required=True.
        advance_cmd = (
            'python3 -c "'
            "import pathlib, subprocess; "
            "pathlib.Path('src/mid.py').write_text('MID = 1\\n', encoding='utf-8'); "
            "subprocess.run(['git', 'add', 'src/mid.py'], check=True); "
            "subprocess.run(['git', 'commit', '-q', '-m', 'feat: mid commit'], check=True)"
            '"'
        )
        code_mv, out_mv, err_mv = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "135",
                "--gate-command",
                advance_cmd,
                "--json",
            ],
        )
        end_sha = git(self.repo, "rev-parse", "HEAD")
        self.assertEqual(code_mv, 1, err_mv or out_mv)
        mv_payload = json.loads(out_mv)
        self.assertFalse(mv_payload["passed"], mv_payload)
        self.assertTrue(mv_payload["head_moved"], mv_payload)
        self.assertTrue(mv_payload["retry_required"], mv_payload)
        self.assertFalse(mv_payload["receipt_recorded"], mv_payload)
        self.assertEqual(mv_payload["command_exit_code"], 0, mv_payload)
        self.assertIn(end_sha, str(mv_payload.get("receipt_warning") or ""))

        # Text mode also exits 1, prints FAIL, and tells operator to re-run on end_head_oid.
        advance_txt_cmd = (
            'python3 -c "'
            "import pathlib, subprocess; "
            "pathlib.Path('src/mid_txt.py').write_text('MID = 2\\n', encoding='utf-8'); "
            "subprocess.run(['git', 'add', 'src/mid_txt.py'], check=True); "
            "subprocess.run(['git', 'commit', '-q', '-m', 'feat: mid txt commit'], check=True)"
            '"'
        )
        code_txt, out_txt, _err_txt = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "135",
                "--gate-command",
                advance_txt_cmd,
            ],
        )
        new_end_sha = git(self.repo, "rev-parse", "HEAD")
        self.assertEqual(code_txt, 1)
        self.assertIn("FAIL", out_txt)
        self.assertIn(new_end_sha, out_txt)


if __name__ == "__main__":
    unittest.main()
