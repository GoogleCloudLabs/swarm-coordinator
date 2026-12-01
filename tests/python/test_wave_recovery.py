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

"""Offline multi-ticket interrupted-wave recovery test suite (Issue #83)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
    REPO_ROOT,
    check_run,
    load_cli,
    pr_node,
    review_comment,
    run_cli,
    write_config,
)

UTC = timezone.utc

_HOOK_ENV_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_OBJECT_DIRECTORY",
)


def _closed_git_env(global_config: Path) -> dict[str, str]:
    """Return an isolated offline environment with system/global git config closed."""
    env = {k: v for k, v in os.environ.items() if k not in _HOOK_ENV_VARS}
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = str(global_config)
    env["GIT_TEMPLATE_DIR"] = ""
    env["GIT_ALLOW_PROTOCOL"] = "file"
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _git(
    repo: Path,
    *args: str,
    env: dict[str, str],
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=False,
    )
    if check and proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc


def _commit(
    repo: Path,
    rel_path: str,
    content: str,
    message: str,
    *,
    env: dict[str, str],
) -> str:
    target = repo / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    _git(repo, "add", "--", rel_path, env=env)
    _git(repo, "commit", "-q", "-m", message, env=env)
    return _git(repo, "rev-parse", "HEAD", env=env).stdout.strip()


def _write_exec_hook(directory: Path, name: str, body: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    hook = directory / name
    hook.write_text(body, encoding="utf-8")
    hook.chmod(0o755)
    return hook


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


class WaveRecoveryTests(unittest.TestCase):
    """End-to-end interrupted two-ticket wave recovery and negative invariant checks."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="coord-wave83-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.global_cfg = self.root / "gitconfig_global"
        self.global_cfg.write_text("", encoding="utf-8")
        self.env = _closed_git_env(self.global_cfg)
        self.bare = self.root / "origin.git"
        self.repo = self.root / "widget"
        self.t0 = datetime(2026, 11, 1, 10, 0, 0, tzinfo=UTC)
        self.t1 = self.t0 + timedelta(hours=30)

        subprocess.run(
            ["git", "init", "-q", "--bare", "-b", "main", str(self.bare)],
            check=True,
            capture_output=True,
            env=self.env,
        )
        subprocess.run(
            ["git", "init", "-q", "-b", "main", str(self.repo)],
            check=True,
            capture_output=True,
            env=self.env,
        )
        _git(self.repo, "config", "user.email", "dev@example.com", env=self.env)
        _git(self.repo, "config", "user.name", "Dev User", env=self.env)
        _git(self.repo, "config", "commit.gpgsign", "false", env=self.env)
        _git(self.repo, "remote", "add", "origin", str(self.bare), env=self.env)
        _commit(
            self.repo,
            "src/alpha.py",
            "def alpha(items):\n    return sum(items)\n",
            "feat: initial alpha",
            env=self.env,
        )
        _commit(
            self.repo,
            "src/beta.py",
            "def beta(value):\n    return value * 2\n",
            "feat: initial beta",
            env=self.env,
        )
        _git(self.repo, "push", "-q", "-u", "origin", "main", env=self.env)
        write_config(
            self.repo,
            auto_merge=False,
            merged_retention_hours=24,
            gate_command="python3 -c 'pass'",
            settle_seconds=0,
            default_reviewers=[],
        )
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"

    def _run(self, *args: str) -> tuple[int, str, str]:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def _setup_human_worktree(self) -> dict[str, Any]:
        human_wt = self.root / "notes-wt"
        _git(self.repo, "worktree", "add", "-q", "-b", "notes/scratch", str(human_wt), env=self.env)
        custom_hooks = self.root / "human-custom-hooks"
        hook_log = self.root / "human-hook.log"
        _write_exec_hook(
            custom_hooks,
            "pre-commit",
            f'#!/usr/bin/env bash\necho "human-pre-commit" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            custom_hooks,
            "pre-push",
            f'#!/usr/bin/env bash\necho "human-pre-push" >> "{hook_log}"\n',
        )
        _git(self.repo, "config", "extensions.worktreeConfig", "true", env=self.env)
        _git(human_wt, "config", "--worktree", "core.hooksPath", str(custom_hooks), env=self.env)
        human_gd = Path(
            _git(
                human_wt,
                "rev-parse",
                "--path-format=absolute",
                "--git-dir",
                env=self.env,
            ).stdout.strip()
        )
        return {
            "path": human_wt,
            "custom_hooks": custom_hooks,
            "hook_log": hook_log,
            "git_dir": human_gd,
            "config_bytes": (human_gd / "config.worktree").read_bytes(),
        }

    def _setup_initial_wave(self) -> dict[str, Any]:
        human = self._setup_human_worktree()
        with mock.patch.object(self.cli, "_utc_now", return_value=self.t0):
            # Active ticket #101 worktree with two local commits ahead of main.
            code1, out1, err1 = self._run(
                "worktrees", "--create", "101", "alpha", "--offline", "--json"
            )
            self.assertEqual(code1, 0, err1)
            wt_101 = Path(json.loads(out1)["path"])
            self.assertTrue(wt_101.resolve().is_relative_to(self.root))
            c1 = _commit(
                wt_101,
                "src/alpha.py",
                "def alpha(items):\n    return sum(i for i in items if i)\n",
                "feat: filter falsy items",
                env=self.env,
            )
            alpha_prior_sha = _commit(
                wt_101,
                "src/alpha_helper.py",
                "def alpha_ok():\n    return True\n",
                "feat: add alpha helper",
                env=self.env,
            )
            code_vg1, out_vg1, err_vg1 = self._run(
                "verify-gate", "--issue", "101", "--worktree", str(wt_101), "--json"
            )
            self.assertEqual(code_vg1, 0, err_vg1)
            self.assertTrue(json.loads(out_vg1)["receipt_recorded"])

            for ev in ("PLAN_APPROVED", "DRAFT_PR_OPEN", "ADV_REVIEW_CLEAN"):
                extra = ["--pr", "101", "--head", alpha_prior_sha] if ev != "PLAN_APPROVED" else []
                code, _o, err = self._run(
                    "transition",
                    "--issue",
                    "101",
                    "--event",
                    ev,
                    *extra,
                    "--agent",
                    "coordinator" if ev == "PLAN_APPROVED" else "dev-101",
                    "--json",
                )
                self.assertEqual(code, 0, err)
            code, b101, err = self._run(
                "board",
                "--post",
                "--author",
                "adv-rev-101",
                "--issue",
                "101",
                "--message",
                f"[#101] ADV_REVIEW_CLEAN head={alpha_prior_sha[:7]}",
                "--json",
            )
            self.assertEqual(code, 0, err)

            # Active ticket #102 worktree with one local commit ahead of main.
            code2, out2, err2 = self._run(
                "worktrees", "--create", "102", "beta", "--offline", "--json"
            )
            self.assertEqual(code2, 0, err2)
            wt_102 = Path(json.loads(out2)["path"])
            self.assertTrue(wt_102.resolve().is_relative_to(self.root))
            beta_reviewed_sha = _commit(
                wt_102,
                "src/beta.py",
                "def beta(value):\n    return value * 3\n",
                "feat: triple value",
                env=self.env,
            )
            code_vg2, out_vg2, err_vg2 = self._run(
                "verify-gate", "--issue", "102", "--worktree", str(wt_102), "--json"
            )
            self.assertEqual(code_vg2, 0, err_vg2)
            self.assertTrue(json.loads(out_vg2)["receipt_recorded"])

            for ev in ("PLAN_APPROVED", "DRAFT_PR_OPEN", "ADV_REVIEW_CLEAN"):
                extra = (
                    ["--pr", "102", "--head", beta_reviewed_sha] if ev != "PLAN_APPROVED" else []
                )
                code, _o, err = self._run(
                    "transition",
                    "--issue",
                    "102",
                    "--event",
                    ev,
                    *extra,
                    "--agent",
                    "coordinator" if ev == "PLAN_APPROVED" else "dev-102",
                    "--json",
                )
                self.assertEqual(code, 0, err)
            code, b102, err = self._run(
                "board",
                "--post",
                "--author",
                "adv-rev-102",
                "--issue",
                "102",
                "--message",
                f"[#102] ADV_REVIEW_CLEAN head={beta_reviewed_sha[:7]}",
                "--json",
            )
            self.assertEqual(code, 0, err)

            # Merged ticket #100 posts AFTER #101/#102 so the archived rows hold the newest
            # seqs at compaction time and the worker's --since cursor sits on them.
            for idx in (1, 2):
                code, b100, err = self._run(
                    "board",
                    "--post",
                    "--author",
                    "dev-100",
                    "--issue",
                    "100",
                    "--message",
                    f"[#100] pre-merge handoff {idx}",
                    "--json",
                )
                self.assertEqual(code, 0, err)
            for ev in ("PLAN_APPROVED", "MERGED"):
                kwargs = ["--pr", "100"] if ev == "MERGED" else []
                code, _o, err = self._run(
                    "transition",
                    "--issue",
                    "100",
                    *kwargs,
                    "--event",
                    ev,
                    "--agent",
                    "pr-mgr" if ev == "MERGED" else "coordinator",
                    "--json",
                )
                self.assertEqual(code, 0, err)

        prior_seq = json.loads(b100)["seq"]
        self.assertGreater(prior_seq, json.loads(b102)["seq"])
        self.assertGreater(json.loads(b102)["seq"], json.loads(b101)["seq"])
        return {
            "human": human,
            "wt_101": wt_101,
            "wt_102": wt_102,
            "alpha_commits": [c1, alpha_prior_sha],
            "alpha_prior_sha": alpha_prior_sha,
            "beta_reviewed_sha": beta_reviewed_sha,
            "prior_seq": prior_seq,
        }

    def _run_prs(self, nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)
            ),
            mock.patch.object(self.cli, "_utc_now", return_value=self.t1),
        ):
            code, out, err = self._run(
                "prs",
                "--no-fetch",
                "--no-cache",
                "--no-auto-record-ci",
                "--settle-seconds",
                "0",
                "--json",
            )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def _assert_resumed_branch_intact(
        self,
        wt_101: Path,
        resume_payload: dict[str, Any],
        expected_prior_sha: str,
        expected_commits: list[str],
    ) -> None:
        self.assertTrue(wt_101.is_dir(), "resumed worktree directory missing")
        self.assertTrue(resume_payload.get("resumed"), f"expected resumed=true: {resume_payload}")
        actual_head = _git(wt_101, "rev-parse", "HEAD", env=self.env).stdout.strip()
        self.assertEqual(
            actual_head,
            expected_prior_sha,
            f"resumed worktree HEAD mismatch: {actual_head} != {expected_prior_sha}",
        )
        branch_head = _git(
            self.repo, "rev-parse", "refs/heads/feat/101-alpha", env=self.env
        ).stdout.strip()
        self.assertEqual(
            branch_head,
            expected_prior_sha,
            f"branch HEAD mismatch: {branch_head} != {expected_prior_sha}",
        )
        history = _git(wt_101, "rev-list", "origin/main..HEAD", env=self.env).stdout.splitlines()
        for sha in expected_commits:
            self.assertIn(sha, history, f"missing prior commit {sha} on resumed branch")

    def _assert_post_archival_since_messages(
        self,
        rows: list[dict[str, Any]],
        prior_seq: int,
        archived_max_seq: int,
        expected_messages: list[tuple[int, str]],
    ) -> None:
        self.assertEqual(
            len(rows),
            len(expected_messages),
            f"expected {len(expected_messages)} post-archival messages, got {len(rows)}",
        )
        seqs = [int(r["seq"]) for r in rows]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(len(set(seqs)), len(seqs))
        self.assertTrue(all(seq > prior_seq for seq in seqs), f"seq <= prior_seq: {seqs}")
        self.assertTrue(
            all(seq > archived_max_seq for seq in seqs),
            f"seq <= archived_max_seq ({archived_max_seq}): {seqs}",
        )
        observed = [(int(r["issue"]), str(r["text"])) for r in rows]
        self.assertEqual(observed, expected_messages)

    def _assert_unrelated_worktree_hooks_intact(
        self,
        human: dict[str, Any],
        *,
        step: str,
    ) -> None:
        human_wt = human["path"]
        repo_hooks = _git(
            self.repo, "config", "--local", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertNotEqual(
            repo_hooks.returncode, 0, f"repo core.hooksPath set: {repo_hooks.stdout}"
        )
        self.assertEqual(
            (human["git_dir"] / "config.worktree").read_bytes(),
            human["config_bytes"],
            "unrelated worktree config.worktree was modified",
        )
        actual_hooks = _git(
            human_wt, "config", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertEqual(actual_hooks.returncode, 0, actual_hooks.stderr)
        self.assertEqual(
            actual_hooks.stdout.strip(),
            str(human["custom_hooks"]),
            f"unrelated worktree core.hooksPath clobbered: {actual_hooks.stdout.strip()}",
        )
        log_path: Path = human["hook_log"]
        prev_lines = log_path.read_text(encoding="utf-8").splitlines() if log_path.is_file() else []
        _commit(
            human_wt,
            f"notes_{step}.md",
            f"# human notes ({step})\n",
            f"docs: human notes ({step})",
            env=self.env,
        )
        push_res = _git(human_wt, "push", "origin", "notes/scratch", env=self.env, check=False)
        self.assertEqual(push_res.returncode, 0, push_res.stderr)
        self.assertTrue(log_path.is_file(), "custom human hook log missing")
        new_lines = log_path.read_text(encoding="utf-8").splitlines()[len(prev_lines) :]
        self.assertEqual(
            new_lines,
            ["human-pre-commit", "human-pre-push"],
            f"expected custom hooks at step={step}, got {new_lines}",
        )

    def _assert_head_advance_carryover_verdicts(
        self,
        rows_by_pr: dict[int, dict[str, Any]],
    ) -> None:
        row_101 = rows_by_pr[101]
        self.assertTrue(
            row_101["pure_main_merge_since_adv_lgtm"],
            "expected PR #101 clean main merge to preserve carryover",
        )
        self.assertTrue(row_101["effective_adv_lgtm"])
        self.assertFalse(row_101["needs_adv_rereview"])
        self.assertTrue(row_101["verified_local_gate_on_head"])
        self.assertEqual(row_101["next_action"], "READY_FOR_MANUAL_MERGE")

        row_102 = rows_by_pr[102]
        self.assertFalse(
            row_102["pure_main_merge_since_adv_lgtm"],
            "expected PR #102 hand-edited commit to drop carryover",
        )
        self.assertFalse(row_102["effective_adv_lgtm"])
        self.assertTrue(row_102["needs_adv_rereview"])
        self.assertEqual(row_102["next_action"], "BOUNCE_FIX_NEEDS_ADV_REREVIEW")

    def test_ac1_ac2_ac3_interrupted_wave_recovery_end_to_end(self) -> None:
        """Full offline two-ticket interrupted-wave recovery across AC1, AC2, and AC3."""
        # AC2: Verify offline closed-Git env and snapshot checkout state before running the wave.
        self.assertEqual(self.env["GIT_ALLOW_PROTOCOL"], "file")
        self.assertEqual(self.env["GIT_TERMINAL_PROMPT"], "0")
        self.assertNotIn(REPO_ROOT, self.root.parents)
        gh_probe = subprocess.run(["gh", "--version"], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(gh_probe.returncode, 0)
        repo_runtime = REPO_ROOT / ".agents" / "coordinator" / "runtime"
        repo_runtime_existed = repo_runtime.is_dir()
        repo_status_before = _git(REPO_ROOT, "status", "--porcelain", env=self.env).stdout

        wave = self._setup_initial_wave()
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="baseline")
        wt_101: Path = wave["wt_101"]
        wt_102: Path = wave["wt_102"]
        prior_seq: int = wave["prior_seq"]

        # 1. Remove #101 worktree dir while feat/101-alpha keeps local commits ahead of main.
        shutil.rmtree(wt_101)
        _git(self.repo, "worktree", "prune", env=self.env)
        self.assertFalse(wt_101.exists())

        cfg_before_list = (self.repo / ".git" / "config").read_bytes()
        code_list, out_list, err_list = self._run(
            "worktrees", "--skip-sizes", "--offline", "--json"
        )
        self.assertEqual(code_list, 0, err_list)
        self.assertEqual((self.repo / ".git" / "config").read_bytes(), cfg_before_list)
        listed_branches = {row.get("branch") for row in json.loads(out_list)}
        self.assertIn("feat/102-beta", listed_branches)

        code_res, out_res, err_res = self._run(
            "worktrees", "--create", "101", "alpha", "--offline", "--json"
        )
        self.assertEqual(code_res, 0, err_res)
        resume_payload = json.loads(out_res)
        self.assertTrue(Path(resume_payload["path"]).resolve().is_relative_to(self.root))
        self._assert_resumed_branch_intact(
            wt_101,
            resume_payload,
            wave["alpha_prior_sha"],
            wave["alpha_commits"],
        )
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="after_resume")

        # 2. Age merged #100 past merged_retention_hours and trigger archival compaction via CLI.
        post_archival_messages = [
            (101, "[#101] resumed worktree; merging main"),
            (102, "[#102] hand-edit pushed; needs second adv pass"),
        ]
        with mock.patch.object(self.cli, "_utc_now", return_value=self.t1):
            code_m103, _om, err_m103 = self._run(
                "transition",
                "--issue",
                "103",
                "--pr",
                "103",
                "--event",
                "MERGED",
                "--agent",
                "pr-mgr",
                "--json",
            )
            self.assertEqual(code_m103, 0, err_m103)

            archived_rows = _read_jsonl(self.runtime / "archive.jsonl")
            archived_board = [r for r in archived_rows if r.get("archive_kind") == "board"]
            archived_tr = [r for r in archived_rows if r.get("archive_kind") == "transition"]
            self.assertEqual([r["seq"] for r in archived_board], [3, 4])
            self.assertEqual([r["issue"] for r in archived_tr], [100, 100])
            archived_max_seq = max(int(r["seq"]) for r in archived_board)
            self.assertEqual(archived_max_seq, prior_seq)
            archived_tr_seqs = {int(r["seq"]) for r in archived_tr}
            archived_tr_max_seq = max(archived_tr_seqs)

            for issue_num, msg in post_archival_messages:
                code_p, _op, err_p = self._run(
                    "board",
                    "--post",
                    "--author",
                    f"dev-{issue_num}",
                    "--issue",
                    str(issue_num),
                    "--message",
                    msg,
                    "--json",
                )
                self.assertEqual(code_p, 0, err_p)

            code_rd, out_rd, err_rd = self._run(
                "board", "--read", "--since", str(prior_seq), "--json"
            )
            self.assertEqual(code_rd, 0, err_rd)
            self._assert_post_archival_since_messages(
                json.loads(out_rd),
                prior_seq,
                archived_max_seq,
                post_archival_messages,
            )
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="after_archival")

        # 3. Advance main; cleanly merge main into #101 vs hand-edited commit on #102.
        _commit(self.repo, "docs/release.md", "# Release\n", "docs: release notes", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)
        _git(wt_101, "fetch", "-q", "origin", env=self.env)
        _git(wt_101, "merge", "-q", "--no-edit", "origin/main", env=self.env)
        alpha_merged_sha = _git(wt_101, "rev-parse", "HEAD", env=self.env).stdout.strip()

        code_vg1b, out_vg1b, err_vg1b = self._run(
            "verify-gate", "--issue", "101", "--worktree", str(wt_101), "--json"
        )
        self.assertEqual(code_vg1b, 0, err_vg1b)
        self.assertTrue(json.loads(out_vg1b)["receipt_recorded"])

        beta_edited_sha = _commit(
            wt_102,
            "src/beta.py",
            "def beta(value):\n    return value * 3 + 1\n",
            "feat: post-review hand edit",
            env=self.env,
        )

        lgtm_101 = (
            f"### Adversarial Review — Round 1 (`{wave['alpha_prior_sha'][:7]}`) — LGTM\n\n"
            "Verified clean."
        )
        lgtm_102_r1 = (
            f"### Adversarial Review — Round 1 (`{wave['beta_reviewed_sha'][:7]}`) — LGTM\n\n"
            "Verified clean."
        )
        nodes = [
            pr_node(
                101,
                alpha_merged_sha,
                is_draft=False,
                branch="feat/101-alpha",
                comments=[review_comment(lgtm_101, at="2026-11-01T10:30:00Z")],
                files=["src/alpha.py", "src/alpha_helper.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
            pr_node(
                102,
                beta_edited_sha,
                is_draft=False,
                branch="feat/102-beta",
                comments=[review_comment(lgtm_102_r1, at="2026-11-01T10:30:00Z")],
                files=["src/beta.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
        ]
        rows_by_pr = {r["number"]: r for r in self._run_prs(nodes)}
        self._assert_head_advance_carryover_verdicts(rows_by_pr)

        # Second-pass review + verify-gate brings #102 to READY_FOR_MANUAL_MERGE as well.
        with mock.patch.object(self.cli, "_utc_now", return_value=self.t1):
            code_vg2b, out_vg2b, err_vg2b = self._run(
                "verify-gate", "--issue", "102", "--worktree", str(wt_102), "--json"
            )
            self.assertEqual(code_vg2b, 0, err_vg2b)
            self.assertTrue(json.loads(out_vg2b)["receipt_recorded"])
            code_tr2, _ot2, err_tr2 = self._run(
                "transition",
                "--issue",
                "102",
                "--pr",
                "102",
                "--head",
                beta_edited_sha,
                "--event",
                "ADV_REVIEW_CLEAN",
                "--agent",
                "adv-rev-102",
                "--json",
            )
            self.assertEqual(code_tr2, 0, err_tr2)

        lgtm_102_r2 = (
            f"### Adversarial Review — Round 2 (`{beta_edited_sha[:7]}`) — LGTM\n\n"
            "Verified hand-edited commit."
        )
        nodes[1] = pr_node(
            102,
            beta_edited_sha,
            is_draft=False,
            branch="feat/102-beta",
            comments=[
                review_comment(lgtm_102_r1, at="2026-11-01T10:30:00Z"),
                review_comment(lgtm_102_r2, at="2026-11-02T16:05:00Z"),
            ],
            files=["src/beta.py"],
            contexts=[check_run()],
            committed_at="2026-11-02T16:00:00Z",
        )
        final_rows = {r["number"]: r for r in self._run_prs(nodes)}
        self.assertFalse(final_rows[102]["needs_adv_rereview"])
        self.assertTrue(final_rows[102]["verified_local_gate_on_head"])
        self.assertEqual(final_rows[102]["next_action"], "READY_FOR_MANUAL_MERGE")

        # Assert accurate transitions and passing check receipts for both tickets.
        active_tr = _read_jsonl(self.runtime / "transitions.jsonl")
        tr_seqs = [int(r["seq"]) for r in active_tr]
        self.assertEqual(tr_seqs, sorted(tr_seqs))
        self.assertEqual(len(set(tr_seqs)), len(tr_seqs))
        self.assertTrue(set(tr_seqs).isdisjoint(archived_tr_seqs))
        self.assertGreater(max(tr_seqs), archived_tr_max_seq)
        self.assertNotIn(100, {int(r["issue"]) for r in active_tr})
        tr_102_events = [r["event"] for r in active_tr if int(r["issue"]) == 102]
        self.assertEqual(
            tr_102_events,
            ["PLAN_APPROVED", "DRAFT_PR_OPEN", "ADV_REVIEW_CLEAN", "ADV_REVIEW_CLEAN"],
        )

        receipts = _read_jsonl(self.runtime / "gate_receipts.jsonl")
        passed_pairs = {(int(r["issue"]), r["head_oid"]) for r in receipts if r.get("passed")}
        self.assertIn((101, alpha_merged_sha), passed_pairs)
        self.assertIn((102, beta_edited_sha), passed_pairs)

        # AC3: Unrelated human worktree retained its custom core.hooksPath after head advances.
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="after_head_advance")

        # AC2: Confirm zero writes occurred outside the temp root.
        repo_status_after = _git(REPO_ROOT, "status", "--porcelain", env=self.env).stdout
        self.assertEqual(repo_status_after, repo_status_before)
        if not repo_runtime_existed:
            self.assertFalse(repo_runtime.exists())

    def test_ac4_resetting_resumed_branch_fails_recovery_check(self) -> None:
        """AC4: Resetting a resumed ticket branch fails the branch-preservation invariant."""
        wave = self._setup_initial_wave()
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="baseline")
        wt_101: Path = wave["wt_101"]
        shutil.rmtree(wt_101)
        _git(self.repo, "worktree", "prune", env=self.env)

        code_reset, out_reset, err_reset = self._run(
            "worktrees", "--create", "101", "alpha", "--reset", "--offline", "--json"
        )
        self.assertEqual(code_reset, 0, err_reset)
        reset_payload = json.loads(out_reset)
        self.assertFalse(reset_payload.get("resumed"))
        self.assertNotEqual(
            _git(wt_101, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            wave["alpha_prior_sha"],
        )
        history = _git(wt_101, "rev-list", "origin/main..HEAD", env=self.env).stdout.splitlines()
        for sha in wave["alpha_commits"]:
            self.assertNotIn(sha, history)
        with self.assertRaisesRegex(AssertionError, "expected resumed=true"):
            self._assert_resumed_branch_intact(
                wt_101,
                reset_payload,
                wave["alpha_prior_sha"],
                wave["alpha_commits"],
            )
        with self.assertRaisesRegex(AssertionError, "resumed worktree HEAD mismatch"):
            self._assert_resumed_branch_intact(
                wt_101,
                {**reset_payload, "resumed": True},
                wave["alpha_prior_sha"],
                wave["alpha_commits"],
            )

    def test_ac4_dropping_post_archival_since_message_fails_recovery_check(self) -> None:
        """AC4: Dropping or colliding a post-archival --since message fails cursor check."""
        wave = self._setup_initial_wave()
        prior_seq: int = wave["prior_seq"]
        expected = [
            (101, "[#101] resumed worktree; merging main"),
            (102, "[#102] hand-edit pushed; needs second adv pass"),
        ]

        with mock.patch.object(self.cli, "_utc_now", return_value=self.t1):
            code_m, _om, err_m = self._run(
                "transition",
                "--issue",
                "103",
                "--pr",
                "103",
                "--event",
                "MERGED",
                "--agent",
                "pr-mgr",
                "--json",
            )
            self.assertEqual(code_m, 0, err_m)

            # Inject a post-archival board row whose seq collides with prior_seq so
            # `board --read --since <prior_seq>` drops it (simulating a non-monotonic seq).
            board_path = self.runtime / "board.jsonl"
            pre_rows = _read_jsonl(board_path)
            colliding_row = {
                "seq": prior_seq,
                "ts": self.t1.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "agent": "dev-101",
                "issue": 101,
                "kind": "post",
                "channel": "main",
                "text": expected[0][1],
            }
            board_path.write_text(
                "".join(json.dumps(r) + "\n" for r in [*pre_rows, colliding_row]),
                encoding="utf-8",
            )
            code_p2, _o2, err_p2 = self._run(
                "board",
                "--post",
                "--author",
                "dev-102",
                "--issue",
                "102",
                "--message",
                expected[1][1],
                "--json",
            )
            self.assertEqual(code_p2, 0, err_p2)

            code_rd, out_rd, err_rd = self._run(
                "board", "--read", "--since", str(prior_seq), "--json"
            )
            self.assertEqual(code_rd, 0, err_rd)

        returned_rows = json.loads(out_rd)
        self.assertEqual(len(returned_rows), 1)
        with self.assertRaisesRegex(AssertionError, "expected 2 post-archival messages, got 1"):
            self._assert_post_archival_since_messages(
                returned_rows,
                prior_seq,
                archived_max_seq=prior_seq,
                expected_messages=expected,
            )

    def test_ac4_clobbering_unrelated_worktree_hooks_fails_recovery_check(self) -> None:
        """AC4: Clobbering an unrelated worktree's core.hooksPath fails hook preservation check."""
        wave = self._setup_initial_wave()
        human = wave["human"]
        _git(
            human["path"],
            "config",
            "--worktree",
            "core.hooksPath",
            str(self.root / "clobbered-hooks"),
            env=self.env,
        )
        with self.assertRaisesRegex(AssertionError, "unrelated worktree config.worktree"):
            self._assert_unrelated_worktree_hooks_intact(human, step="clobbered")

    def test_ac4_misclassifying_head_advance_direction_a_fails_recovery_check(self) -> None:
        """AC4 (Direction A): Hand-edited merge on #101 drops carryover and fails check."""
        wave = self._setup_initial_wave()
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="baseline")
        wt_101: Path = wave["wt_101"]
        wt_102: Path = wave["wt_102"]

        _commit(self.repo, "docs/release.md", "# Release\n", "docs: release notes", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)
        _git(wt_101, "fetch", "-q", "origin", env=self.env)
        _git(wt_101, "merge", "-q", "--no-commit", "--no-ff", "origin/main", env=self.env)
        (wt_101 / "src" / "alpha_helper.py").write_text(
            "def alpha_ok():\n    return False\n", encoding="utf-8"
        )
        _git(wt_101, "add", "src/alpha_helper.py", env=self.env)
        _git(wt_101, "commit", "-q", "--no-edit", env=self.env)
        alpha_dirty_merge_sha = _git(wt_101, "rev-parse", "HEAD", env=self.env).stdout.strip()
        code_vg1, _o1, err_vg1 = self._run(
            "verify-gate", "--issue", "101", "--worktree", str(wt_101), "--json"
        )
        self.assertEqual(code_vg1, 0, err_vg1)

        beta_edited_sha = _commit(
            wt_102,
            "src/beta.py",
            "def beta(value):\n    return value * 4\n",
            "feat: unreviewed edit",
            env=self.env,
        )
        lgtm_101 = f"### Adversarial Review — Round 1 (`{wave['alpha_prior_sha'][:7]}`) — LGTM"
        lgtm_102 = f"### Adversarial Review — Round 1 (`{wave['beta_reviewed_sha'][:7]}`) — LGTM"
        nodes_dir_a = [
            pr_node(
                101,
                alpha_dirty_merge_sha,
                is_draft=False,
                branch="feat/101-alpha",
                comments=[review_comment(lgtm_101, at="2026-11-01T10:30:00Z")],
                files=["src/alpha.py", "src/alpha_helper.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
            pr_node(
                102,
                beta_edited_sha,
                is_draft=False,
                branch="feat/102-beta",
                comments=[review_comment(lgtm_102, at="2026-11-01T10:30:00Z")],
                files=["src/beta.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
        ]
        rows_dir_a = {r["number"]: r for r in self._run_prs(nodes_dir_a)}
        self.assertFalse(rows_dir_a[101]["pure_main_merge_since_adv_lgtm"])
        self.assertTrue(rows_dir_a[101]["needs_adv_rereview"])
        with self.assertRaisesRegex(AssertionError, "PR #101 clean main merge"):
            self._assert_head_advance_carryover_verdicts(rows_dir_a)

    def test_ac4_misclassifying_head_advance_direction_b_fails_recovery_check(self) -> None:
        """AC4 (Direction B): Clean main merge on #102 keeps carryover and fails hand-edit check."""
        wave = self._setup_initial_wave()
        self._assert_unrelated_worktree_hooks_intact(wave["human"], step="baseline")
        wt_101: Path = wave["wt_101"]
        wt_102: Path = wave["wt_102"]

        _commit(self.repo, "docs/changelog.md", "# Changelog\n", "docs: changelog", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)
        for wt in (wt_101, wt_102):
            _git(wt, "fetch", "-q", "origin", env=self.env)
            _git(wt, "merge", "-q", "--no-edit", "origin/main", env=self.env)
        alpha_clean = _git(wt_101, "rev-parse", "HEAD", env=self.env).stdout.strip()
        beta_clean = _git(wt_102, "rev-parse", "HEAD", env=self.env).stdout.strip()
        code_vg1, _o1, err_vg1 = self._run(
            "verify-gate", "--issue", "101", "--worktree", str(wt_101), "--json"
        )
        self.assertEqual(code_vg1, 0, err_vg1)

        lgtm_101 = f"### Adversarial Review — Round 1 (`{wave['alpha_prior_sha'][:7]}`) — LGTM"
        lgtm_102 = f"### Adversarial Review — Round 1 (`{wave['beta_reviewed_sha'][:7]}`) — LGTM"
        nodes_dir_b = [
            pr_node(
                101,
                alpha_clean,
                is_draft=False,
                branch="feat/101-alpha",
                comments=[review_comment(lgtm_101, at="2026-11-01T10:30:00Z")],
                files=["src/alpha.py", "src/alpha_helper.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
            pr_node(
                102,
                beta_clean,
                is_draft=False,
                branch="feat/102-beta",
                comments=[review_comment(lgtm_102, at="2026-11-01T10:30:00Z")],
                files=["src/beta.py"],
                contexts=[check_run()],
                committed_at="2026-11-02T16:00:00Z",
            ),
        ]
        rows_dir_b = {r["number"]: r for r in self._run_prs(nodes_dir_b)}
        self.assertTrue(rows_dir_b[102]["pure_main_merge_since_adv_lgtm"])
        self.assertFalse(rows_dir_b[102]["needs_adv_rereview"])
        with self.assertRaisesRegex(AssertionError, "PR #102 hand-edited commit"):
            self._assert_head_advance_carryover_verdicts(rows_dir_b)

    @staticmethod
    def _extract_gate_a_step1_bash_blocks(role_doc: str) -> list[str]:
        # Anchors on step 2 ("2. Read:") so step-1 fenced blocks stay bounded.
        match = re.search(
            r"## Gate A[^\n]*\n(.*?)(?=\n2\.\s+Read:)",
            role_doc,
            flags=re.DOTALL,
        )
        if not match:
            raise AssertionError("Could not locate Gate A step 1 in role-developer.md")
        return re.findall(r"```bash\n(.*?)```", match.group(1), flags=re.DOTALL)

    def _run_gate_a_step1_blocks(
        self, wt_path: Path, *, issue: int, slug: str, base_branch: str = "main"
    ) -> None:
        role_doc = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-developer.md"
        ).read_text(encoding="utf-8")
        bash_blocks = self._extract_gate_a_step1_bash_blocks(role_doc)
        self.assertGreaterEqual(len(bash_blocks), 1, "expected bash block(s) in Gate A step 1")
        skill_dir = REPO_ROOT / "skills" / "coordinator"
        for raw_block in bash_blocks:
            script = (
                raw_block.replace("<N>", str(issue))
                .replace("<short-slug>", slug)
                .replace("<base_branch>", base_branch)
                .replace("<SKILL_DIR>", str(skill_dir))
                .replace("<MAIN_REPO_DIR>", str(self.repo))
            )
            leftover = re.findall(r"<[\w-]+>", script)
            self.assertEqual(leftover, [], f"Unexpanded placeholder(s) in Gate A block: {leftover}")
            proc = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", script],
                cwd=str(wt_path),
                env=self.env,
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"Gate A step 1 failed: {proc.stderr}")

    def test_ac3_resumed_branch_and_worker_commit_preserve_commits_and_main_hooks(self) -> None:
        """AC3: Resumed branch + Gate A startup + worker commit keeps commits and main hooks."""
        custom_hooks = self.repo / ".team-hooks"
        team_log = self.root / "team-hooks.log"
        _write_exec_hook(
            custom_hooks,
            "pre-commit",
            f'#!/usr/bin/env bash\necho "team-pre-commit" >> "{team_log}"\n',
        )
        _git(self.repo, "config", "core.hooksPath", ".team-hooks", env=self.env)

        githooks_log = self.root / "githooks.log"
        _commit(
            self.repo,
            ".githooks/pre-commit",
            f'#!/usr/bin/env bash\necho "githooks-pre-commit" >> "{githooks_log}"\n',
            "chore: add repo .githooks",
            env=self.env,
        )
        (self.repo / ".githooks" / "pre-commit").chmod(0o755)
        _git(self.repo, "add", ".githooks/pre-commit", env=self.env)
        _git(self.repo, "commit", "-q", "--amend", "--no-edit", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)
        # Clear logs written during setup commits.
        team_log.unlink(missing_ok=True)
        githooks_log.unlink(missing_ok=True)

        # Create ticket #118 worktree with two prior commits, then simulate worktree loss.
        code_c, out_c, err_c = self._run(
            "worktrees", "--create", "118", "cli-setup", "--offline", "--json"
        )
        self.assertEqual(code_c, 0, err_c)
        wt_118 = Path(json.loads(out_c)["path"])
        c1 = _commit(wt_118, "src/one.py", "ONE = 1\n", "feat: prior commit one", env=self.env)
        c2 = _commit(wt_118, "src/two.py", "TWO = 2\n", "feat: prior commit two", env=self.env)

        shutil.rmtree(wt_118)
        _git(self.repo, "worktree", "prune", env=self.env)
        self.assertFalse(wt_118.exists())

        # Resume ticket branch via CLI; prior commits and main core.hooksPath stay intact.
        code_r, out_r, err_r = self._run(
            "worktrees", "--create", "118", "cli-setup", "--offline", "--json"
        )
        self.assertEqual(code_r, 0, err_r)
        resume_payload = json.loads(out_r)
        self.assertTrue(resume_payload.get("resumed"), f"expected resumed=true: {resume_payload}")
        self.assertEqual(
            _git(
                self.repo, "config", "--local", "--get", "core.hooksPath", env=self.env
            ).stdout.strip(),
            ".team-hooks",
        )

        # Execute Gate A step 1 commands from role-developer.md inside the resumed worktree.
        self._run_gate_a_step1_blocks(wt_118, issue=118, slug="cli-setup")

        # Verify worker commit on the resumed branch preserves c1, c2, and worktree hooks.
        c3 = _commit(
            wt_118, "src/three.py", "THREE = 3\n", "feat: worker commit three", env=self.env
        )
        history = _git(wt_118, "rev-list", "origin/main..HEAD", env=self.env).stdout.splitlines()
        for sha in (c1, c2, c3):
            self.assertIn(
                sha, history, f"missing commit {sha} on resumed branch; history={history}"
            )

        self.assertEqual(
            _git(wt_118, "branch", "--show-current", env=self.env).stdout.strip(),
            "feat/118-cli-setup",
        )
        wt_hooks = _git(
            wt_118, "config", "--worktree", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertEqual(wt_hooks.returncode, 0, wt_hooks.stderr)
        self.assertEqual(Path(wt_hooks.stdout.strip()).name, "coord-hooks")

        # Main checkout's custom .team-hooks must be untouched and still active on main commits.
        self.assertEqual(
            _git(
                self.repo, "config", "--local", "--get", "core.hooksPath", env=self.env
            ).stdout.strip(),
            ".team-hooks",
        )
        # Reset logs right before main commit because coord-hooks forwarded c1..c3 to both dirs.
        team_log.unlink(missing_ok=True)
        githooks_log.unlink(missing_ok=True)
        _commit(self.repo, "docs/main_note.md", "# note\n", "docs: main note", env=self.env)
        self.assertTrue(
            team_log.is_file(), "main checkout custom .team-hooks pre-commit did not run"
        )
        self.assertEqual(team_log.read_text(encoding="utf-8").splitlines(), ["team-pre-commit"])
        self.assertFalse(githooks_log.exists(), ".githooks should not replace main .team-hooks")

    def test_ac2_fallback_worktree_resumes_existing_branch_and_installs_worktree_hooks(
        self,
    ) -> None:
        """AC2/AC3: Raw linked worktree resumes existing feat branch at tip & keeps main hooks."""
        custom_hooks = self.repo / ".team-hooks"
        _write_exec_hook(custom_hooks, "pre-commit", "#!/usr/bin/env bash\nexit 0\n")
        _git(self.repo, "config", "core.hooksPath", ".team-hooks", env=self.env)
        _commit(
            self.repo,
            ".githooks/pre-commit",
            "#!/usr/bin/env bash\nexit 0\n",
            "chore: hooks",
            env=self.env,
        )
        (self.repo / ".githooks" / "pre-commit").chmod(0o755)
        _git(self.repo, "add", ".githooks/pre-commit", env=self.env)
        _git(self.repo, "commit", "-q", "--amend", "--no-edit", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)

        # Create prior commits on feat/119-fallback in a temporary worktree, then remove worktree.
        seed_wt = self.root / "seed-wt"
        _git(
            self.repo,
            "worktree",
            "add",
            "-q",
            "-b",
            "feat/119-fallback",
            str(seed_wt),
            "origin/main",
            env=self.env,
        )
        c1 = _commit(seed_wt, "src/fb1.py", "FB1 = 1\n", "feat: fallback commit one", env=self.env)
        c2 = _commit(seed_wt, "src/fb2.py", "FB2 = 2\n", "feat: fallback commit two", env=self.env)
        _git(self.repo, "worktree", "remove", str(seed_wt), env=self.env)

        # Simulate a raw swarm worktree starting on swarm-dev-119 (not via `worktrees --create`).
        raw_wt = self.root / "swarm-dev-119"
        _git(
            self.repo,
            "worktree",
            "add",
            "-q",
            "-b",
            "swarm-dev-119",
            str(raw_wt),
            "origin/main",
            env=self.env,
        )

        self._run_gate_a_step1_blocks(raw_wt, issue=119, slug="fallback")

        c3 = _commit(raw_wt, "src/fb3.py", "FB3 = 3\n", "feat: worker commit three", env=self.env)
        history = _git(raw_wt, "rev-list", "origin/main..HEAD", env=self.env).stdout.splitlines()
        for sha in (c1, c2, c3):
            self.assertIn(
                sha, history, f"missing commit {sha} on fallback branch; history={history}"
            )
        self.assertEqual(
            _git(raw_wt, "branch", "--show-current", env=self.env).stdout.strip(),
            "feat/119-fallback",
        )
        wt_hooks = _git(
            raw_wt, "config", "--worktree", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertEqual(wt_hooks.returncode, 0, wt_hooks.stderr)
        self.assertEqual(Path(wt_hooks.stdout.strip()).name, "coord-hooks")
        self.assertEqual(
            _git(
                self.repo, "config", "--local", "--get", "core.hooksPath", env=self.env
            ).stdout.strip(),
            ".team-hooks",
        )


class RoleDeveloperWorktreeSetupTests(unittest.TestCase):
    """Guard tests ensuring role-developer.md and coordinator docs align with CLI worktree setup."""

    _CHECKOUT_UPPER_B_RE = re.compile(r"\bgit\s+checkout\b[^\n]*\s-B\b|\bcheckout\s+-B\b")
    _REPO_WIDE_HOOKS_RE = re.compile(
        r"\bgit(?:\s+-C\s+\S+)?\s+config(?![^\n]*--worktree\b)[^\n]*\bcore\.hooksPath\b"
    )

    @classmethod
    def _scan_forbidden_commands(cls, text: str) -> list[str]:
        findings: list[str] = []
        if cls._CHECKOUT_UPPER_B_RE.search(text):
            findings.append("forbidden `git checkout -B`")
        if cls._REPO_WIDE_HOOKS_RE.search(text):
            findings.append("forbidden non-worktree `git config core.hooksPath`")
        return findings

    def test_ac1_ac2_ac4_docs_delegate_worktree_setup_and_forbid_reset_or_repo_hooks(self) -> None:
        """AC1, AC2, AC4: Docs delegate setup and forbid checkout -B / repo core.hooksPath."""
        # First verify the guard regex catches synthetic violations and permits --worktree.
        self.assertEqual(
            self._scan_forbidden_commands(
                "git fetch origin && git checkout -B feat/1-x origin/main"
            ),
            ["forbidden `git checkout -B`"],
        )
        self.assertEqual(
            self._scan_forbidden_commands("git config core.hooksPath .githooks"),
            ["forbidden non-worktree `git config core.hooksPath`"],
        )
        self.assertEqual(
            self._scan_forbidden_commands("git config --local core.hooksPath .team-hooks"),
            ["forbidden non-worktree `git config core.hooksPath`"],
        )
        self.assertEqual(
            self._scan_forbidden_commands("git config --worktree core.hooksPath /tmp/coord-hooks"),
            [],
        )

        role_path = REPO_ROOT / "skills" / "coordinator" / "references" / "role-developer.md"
        gates_path = REPO_ROOT / "skills" / "coordinator" / "references" / "gates-1-to-4.md"
        skill_path = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"

        role_text = role_path.read_text(encoding="utf-8")
        gates_text = gates_path.read_text(encoding="utf-8")
        skill_text = skill_path.read_text(encoding="utf-8")

        for doc_path, doc_text in (
            (role_path, role_text),
            (gates_path, gates_text),
            (skill_path, skill_text),
        ):
            findings = self._scan_forbidden_commands(doc_text)
            self.assertEqual(findings, [], f"{doc_path.name} has {findings}")

        self.assertIn("worktrees --create", role_text)
        self.assertIn("git branch --show-current", role_text)
        self.assertIn("git status -sb", role_text)
        self.assertIn("git checkout -b", role_text)
        self.assertIn("worktrees --install-hooks", role_text)

        self.assertIn("coord_cli.py worktrees --create", gates_text)
        gate1_step2 = next(
            (ln for ln in gates_text.splitlines() if "coord_cli.py worktrees --create" in ln), ""
        )
        self.assertIn("worktree-scoped", gate1_step2)
        self.assertIn("core.hooksPath", gates_text)


if __name__ == "__main__":
    unittest.main()
