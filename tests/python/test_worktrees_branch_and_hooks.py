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

"""Behavioral tests for Issue #79 (worktrees --create branch preservation) and Issue #81
(read-only worktrees listing and custom core.hooksPath chaining).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from _support import load_cli, run_cli, write_config

_HOOK_ENV_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
)


def _isolated_git_env(global_config: Path | None = None) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in _HOOK_ENV_VARS}
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = str(global_config) if global_config is not None else os.devnull
    env["GIT_TEMPLATE_DIR"] = ""
    env["GIT_ALLOW_PROTOCOL"] = "file"
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _git(
    repo: Path,
    *args: str,
    env: dict[str, str] | None = None,
    check: bool = True,
    timeout: int = 60,
) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=env if env is not None else _isolated_git_env(),
        timeout=timeout,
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
    env: dict[str, str] | None = None,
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


class WorktreesBranchPreservationTests(unittest.TestCase):
    """Issue #79: worktrees --create preserves existing ticket branches unless --reset."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="coord-wt79-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.env = _isolated_git_env()
        self.bare = self.root / "origin.git"
        self.repo = self.root / "widget"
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
        self.main_sha = _commit(self.repo, "app.py", "X = 1\n", "initial", env=self.env)
        _git(self.repo, "push", "-q", "-u", "origin", "main", env=self.env)
        write_config(self.repo, gate_command="python3 -c 'pass'")

    def _run(self, *args: str) -> tuple[int, str, str]:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def test_ac1_create_new_branch_from_base_ref(self) -> None:
        code, out, err = self._run(
            "worktrees", "--create", "79", "new-slice", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        wt_path = Path(payload["path"])
        self.assertTrue(wt_path.is_dir())
        self.assertEqual(payload["branch"], "feat/79-new-slice")
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            self.main_sha,
        )

    def test_ac2_resume_existing_branch_preserves_commits_when_dir_missing(self) -> None:
        code1, out1, err1 = self._run(
            "worktrees", "--create", "79", "resume-me", "--offline", "--json"
        )
        self.assertEqual(code1, 0, err1)
        wt_path = Path(json.loads(out1)["path"])
        prior_sha = _commit(wt_path, "work.py", "W = 2\n", "feat: worker commit", env=self.env)

        # Simulate removed / pruned worktree directory while local branch remains.
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)

        code2, out2, err2 = self._run(
            "worktrees", "--create", "79", "resume-me", "--offline", "--json"
        )
        self.assertEqual(code2, 0, err2)
        payload2 = json.loads(out2)
        self.assertTrue(wt_path.is_dir())
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            prior_sha,
        )
        branch_head = _git(
            self.repo, "rev-parse", "refs/heads/feat/79-resume-me", env=self.env
        ).stdout.strip()
        self.assertEqual(branch_head, prior_sha)

        # Explicit --base matching the branch's merge-base also resumes without resetting.
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)
        code_mb, out_mb, err_mb = self._run(
            "worktrees", "--create", "79", "resume-me", "--base", "main", "--offline", "--json"
        )
        self.assertEqual(code_mb, 0, err_mb)
        self.assertTrue(json.loads(out_mb).get("resumed"))
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            prior_sha,
        )
        self.assertTrue(payload2.get("resumed"), payload2)

        # Human-readable output also reports that an existing branch was resumed.
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)
        code3, out3, err3 = self._run("worktrees", "--create", "79", "resume-me", "--offline")
        self.assertEqual(code3, 0, err3)
        self.assertIn("resum", out3.lower())
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            prior_sha,
        )

    def test_ac3_conflicting_explicit_base_refused_and_prints_both_shas(self) -> None:
        code1, out1, err1 = self._run(
            "worktrees", "--create", "79", "conflict-base", "--offline", "--json"
        )
        self.assertEqual(code1, 0, err1)
        wt_path = Path(json.loads(out1)["path"])
        branch_sha = _commit(wt_path, "work.py", "W = 3\n", "feat: keep me", env=self.env)
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)

        # Advance another branch so --base other-base conflicts with feat/79-conflict-base.
        _git(self.repo, "checkout", "-b", "other-base", "main", env=self.env)
        other_sha = _commit(self.repo, "other.py", "O = 9\n", "other base commit", env=self.env)
        _git(self.repo, "checkout", "main", env=self.env)

        code2, out2, err2 = self._run(
            "worktrees",
            "--create",
            "79",
            "conflict-base",
            "--base",
            "other-base",
            "--offline",
        )
        self.assertNotEqual(code2, 0)
        self.assertFalse(wt_path.exists())
        self.assertEqual(
            _git(
                self.repo, "rev-parse", "refs/heads/feat/79-conflict-base", env=self.env
            ).stdout.strip(),
            branch_sha,
        )
        combined = out2 + "\n" + err2
        self.assertIn(branch_sha[:7], combined)
        self.assertIn(other_sha[:7], combined)

    def test_ac4_explicit_reset_resets_branch_to_base_ref(self) -> None:
        code1, out1, err1 = self._run(
            "worktrees", "--create", "79", "reset-me", "--offline", "--json"
        )
        self.assertEqual(code1, 0, err1)
        wt_path = Path(json.loads(out1)["path"])
        _commit(wt_path, "work.py", "W = 4\n", "feat: old commit", env=self.env)
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)

        _git(self.repo, "checkout", "-b", "reset-target", "main", env=self.env)
        target_sha = _commit(self.repo, "target.py", "T = 1\n", "new base", env=self.env)
        _git(self.repo, "checkout", "main", env=self.env)

        code2, out2, err2 = self._run(
            "worktrees",
            "--create",
            "79",
            "reset-me",
            "--base",
            "reset-target",
            "--reset",
            "--offline",
            "--json",
        )
        self.assertEqual(code2, 0, err2)
        self.assertTrue(wt_path.is_dir())
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            target_sha,
        )
        self.assertEqual(
            _git(wt_path, "rev-parse", "--abbrev-ref", "HEAD", env=self.env).stdout.strip(),
            "feat/79-reset-me",
        )
        self.assertEqual(
            _git(
                self.repo, "rev-parse", "refs/heads/feat/79-reset-me", env=self.env
            ).stdout.strip(),
            target_sha,
        )
        self.assertEqual(json.loads(out2)["head"], target_sha[:7])

        # Also verify --create --reset with no --base resets commits ahead back to default base_ref.
        _commit(wt_path, "ahead.py", "A = 1\n", "feat: ahead of main", env=self.env)
        shutil.rmtree(wt_path)
        _git(self.repo, "worktree", "prune", env=self.env)
        code3, out3, err3 = self._run(
            "worktrees", "--create", "79", "reset-me", "--reset", "--offline", "--json"
        )
        self.assertEqual(code3, 0, err3)
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            self.main_sha,
        )
        self.assertEqual(
            _git(wt_path, "rev-parse", "--abbrev-ref", "HEAD", env=self.env).stdout.strip(),
            "feat/79-reset-me",
        )
        self.assertEqual(
            _git(
                self.repo, "rev-parse", "refs/heads/feat/79-reset-me", env=self.env
            ).stdout.strip(),
            self.main_sha,
        )
        self.assertEqual(json.loads(out3)["head"], self.main_sha[:7])

    def test_ac5_repeated_create_when_path_exists_is_idempotent(self) -> None:
        code1, out1, err1 = self._run(
            "worktrees", "--create", "79", "idem-wt", "--offline", "--json"
        )
        self.assertEqual(code1, 0, err1)
        wt_path = Path(json.loads(out1)["path"])
        tip_sha = _commit(wt_path, "committed.py", "C = 1\n", "feat: committed", env=self.env)
        (wt_path / "dirty.txt").write_text("uncommitted work\n", encoding="utf-8")

        code2, out2, err2 = self._run(
            "worktrees", "--create", "79", "idem-wt", "--offline", "--json"
        )
        self.assertEqual(code2, 0, err2)
        payload2 = json.loads(out2)
        self.assertEqual(payload2["head"], tip_sha[:7])
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            tip_sha,
        )
        self.assertEqual((wt_path / "dirty.txt").read_text(encoding="utf-8"), "uncommitted work\n")


class WorktreesReadOnlyListingAndHookChainingTests(unittest.TestCase):
    """Issue #81: listing is read-only and managed hooks chain prior custom core.hooksPath."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="coord-wt81-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.global_cfg = self.root / "gitconfig_global"
        self.global_cfg.write_text("", encoding="utf-8")
        self.env = _isolated_git_env(self.global_cfg)
        self.bare = self.root / "origin.git"
        self.repo = self.root / "widget"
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
        _commit(self.repo, "app.py", "X = 1\n", "initial", env=self.env)
        _git(self.repo, "push", "-q", "-u", "origin", "main", env=self.env)
        write_config(self.repo, gate_command="python3 -c 'pass'")

    def _run(self, *args: str) -> tuple[int, str, str]:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def test_ac7_ac8_listing_is_readonly_and_preserves_unrelated_worktree_hooks(self) -> None:
        # Unrelated human worktree with its own custom core.hooksPath.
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

        repo_cfg_before = (self.repo / ".git" / "config").read_bytes()
        human_gd = Path(
            _git(
                human_wt, "rev-parse", "--path-format=absolute", "--git-dir", env=self.env
            ).stdout.strip()
        )
        human_cfg_before = (human_gd / "config.worktree").read_bytes()

        # Run listing both offline and online (and JSON / plain).
        for argv in (
            ("worktrees", "--skip-sizes", "--offline"),
            ("worktrees", "--skip-sizes", "--offline", "--json"),
            ("worktrees", "--skip-sizes", "--json"),
        ):
            code, _out, err = self._run(*argv)
            self.assertEqual(code, 0, err)

        self.assertEqual(list((self.repo / ".git").rglob("coord-hooks")), [])
        self.assertEqual((self.repo / ".git" / "config").read_bytes(), repo_cfg_before)
        self.assertEqual((human_gd / "config.worktree").read_bytes(), human_cfg_before)
        self.assertEqual(
            _git(human_wt, "config", "--get", "core.hooksPath", env=self.env).stdout.strip(),
            str(custom_hooks),
        )

        # Unrelated worktree still executes its custom hooks untouched (including ungated push).
        _commit(human_wt, "notes.md", "# notes\n", "add notes", env=self.env)
        push_res = _git(human_wt, "push", "origin", "notes/scratch", env=self.env, check=False)
        self.assertEqual(push_res.returncode, 0, push_res.stderr)
        self.assertEqual(
            hook_log.read_text(encoding="utf-8").splitlines(),
            ["human-pre-commit", "human-pre-push"],
        )

    def test_ac7_listing_without_worktree_config_writes_no_extensions_setting(self) -> None:
        side_wt = self.root / "plain-side"
        _git(self.repo, "worktree", "add", "-q", "-b", "side/branch", str(side_wt), env=self.env)
        cfg_before = (self.repo / ".git" / "config").read_bytes()

        code, out, err = self._run("worktrees", "--skip-sizes", "--offline", "--json")
        self.assertEqual(code, 0, err)
        self.assertTrue(json.loads(out))
        self.assertEqual((self.repo / ".git" / "config").read_bytes(), cfg_before)
        self.assertEqual(list((self.repo / ".git").rglob("coord-hooks")), [])

    def test_ac9_create_and_opt_in_install_hooks_target_only_managed_worktree(self) -> None:
        unrelated_wt = self.root / "unrelated-wt"
        _git(
            self.repo, "worktree", "add", "-q", "-b", "notes/other", str(unrelated_wt), env=self.env
        )

        code, out, err = self._run("worktrees", "--create", "81", "managed", "--offline", "--json")
        self.assertEqual(code, 0, err)
        managed_wt = Path(json.loads(out)["path"])

        managed_hooks = _git(
            managed_wt, "config", "--worktree", "--get", "core.hooksPath", env=self.env
        ).stdout.strip()
        self.assertTrue(managed_hooks.endswith("coord-hooks"), managed_hooks)
        unrelated_hooks = _git(
            unrelated_wt, "config", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertNotEqual(unrelated_hooks.returncode, 0)

        # Manual worker worktree can opt in explicitly via --install-hooks <path>.
        worker_wt = self.root / "worker-manual"
        _git(
            self.repo, "worktree", "add", "-q", "-b", "feat/81-manual", str(worker_wt), env=self.env
        )
        code_ins, _out_ins, err_ins = self._run("worktrees", "--install-hooks", str(worker_wt))
        self.assertEqual(code_ins, 0, err_ins)
        worker_hooks = _git(
            worker_wt, "config", "--worktree", "--get", "core.hooksPath", env=self.env
        ).stdout.strip()
        self.assertTrue(worker_hooks.endswith("coord-hooks"), worker_hooks)
        unrelated_after = _git(
            unrelated_wt, "config", "--get", "core.hooksPath", env=self.env, check=False
        )
        self.assertNotEqual(unrelated_after.returncode, 0)

        # Refuses main repo checkout and missing path without writing config or coord-hooks.
        main_cfg_before = (self.repo / ".git" / "config").read_bytes()
        code_main, _o1, _e1 = self._run("worktrees", "--install-hooks", str(self.repo))
        self.assertNotEqual(code_main, 0)
        code_miss, _o2, _e2 = self._run("worktrees", "--install-hooks", str(self.root / "nope"))
        self.assertNotEqual(code_miss, 0)
        self.assertEqual((self.repo / ".git" / "config").read_bytes(), main_cfg_before)
        self.assertFalse((self.repo / ".git" / "coord-hooks").exists())

    def test_175_create_worktree_excludes_dependency_symlinks_idempotently(self) -> None:
        # Trailing-slash .gitignore entries ignore directories, not symlinks.
        _commit(
            self.repo,
            ".gitignore",
            ".venv/\nvenv/\nnode_modules/\n",
            "add trailing-slash gitignore",
            env=self.env,
        )
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)

        shared_venv = self.repo / ".venv"
        shared_venv.mkdir()
        shared_nm = self.repo / "frontend" / "node_modules"
        shared_nm.mkdir(parents=True)

        code, out, err = self._run(
            "worktrees", "--create", "175", "symlink-one", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt1 = Path(json.loads(out)["path"])

        # Symlink shared environments into the linked worktree (root + nested).
        (wt1 / ".venv").symlink_to(shared_venv)
        (wt1 / "frontend").mkdir(exist_ok=True)
        (wt1 / "frontend" / "node_modules").symlink_to(shared_nm)

        status = _git(wt1, "status", "--porcelain", env=self.env).stdout.strip()
        self.assertEqual(status, "", f"Dependency symlinks leaked into git status: {status!r}")

        # Creating a second worktree must be idempotent (no duplicate exclude entries).
        code2, _out2, err2 = self._run(
            "worktrees", "--create", "176", "symlink-two", "--offline", "--json"
        )
        self.assertEqual(code2, 0, err2)
        exclude_path = self.repo / ".git" / "info" / "exclude"
        lines = [ln.strip() for ln in exclude_path.read_text(encoding="utf-8").splitlines()]
        for entry in (".venv", "venv", "node_modules"):
            self.assertEqual(lines.count(entry), 1, f"Expected exactly 1 {entry!r} in {lines}")

    def test_ac10_chains_repo_custom_hooks_and_reinstall_does_not_loop(self) -> None:
        custom_hooks = self.root / "team-hooks"
        hook_log = self.root / "team-hooks.log"
        for hook_name in ("prepare-commit-msg", "commit-msg", "pre-commit", "pre-push"):
            _write_exec_hook(
                custom_hooks,
                hook_name,
                f'#!/usr/bin/env bash\necho "{hook_name}" >> "{hook_log}"\n',
            )
        _git(self.repo, "config", "core.hooksPath", str(custom_hooks), env=self.env)

        code, out, err = self._run(
            "worktrees", "--create", "81", "chain-repo", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])

        # Re-installing hooks on the same worktree must remain idempotent and not self-loop.
        code_re, _o_re, err_re = self._run("worktrees", "--install-hooks", str(wt_path))
        self.assertEqual(code_re, 0, err_re)

        _commit(wt_path, "feature.py", "F = 1\n", "feat: custom hooks", env=self.env)

        # Ungated push is blocked by push guard.
        push_blocked = _git(
            wt_path, "push", "origin", "feat/81-chain-repo", env=self.env, check=False
        )
        self.assertNotEqual(push_blocked.returncode, 0)

        code_vg, _ovg, evg = self._run("verify-gate", "--issue", "81", "--worktree", str(wt_path))
        self.assertEqual(code_vg, 0, evg)

        push_ok = _git(wt_path, "push", "origin", "feat/81-chain-repo", env=self.env, check=False)
        self.assertEqual(push_ok.returncode, 0, push_ok.stderr)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events, ["pre-commit", "prepare-commit-msg", "commit-msg", "pre-push"])

    def test_ac10_chains_global_custom_hooks_without_self_loop(self) -> None:
        global_hooks = self.root / "global-hooks"
        hook_log = self.root / "global-hooks.log"
        _write_exec_hook(
            global_hooks,
            "pre-commit",
            f'#!/usr/bin/env bash\necho "global-pre-commit" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            global_hooks,
            "pre-push",
            f'#!/usr/bin/env bash\necho "global-pre-push" >> "{hook_log}"\n',
        )
        self.global_cfg.write_text(f"[core]\n\thooksPath = {global_hooks}\n", encoding="utf-8")

        code, out, err = self._run(
            "worktrees", "--create", "81", "chain-global", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])

        # Re-install must preserve global hook path and not self-loop.
        code_re, _o_re, err_re = self._run("worktrees", "--install-hooks", str(wt_path))
        self.assertEqual(code_re, 0, err_re)

        _commit(wt_path, "global_feat.py", "G = 1\n", "feat: global hooks", env=self.env)
        code_vg, _ovg, evg = self._run("verify-gate", "--issue", "81", "--worktree", str(wt_path))
        self.assertEqual(code_vg, 0, evg)

        push_ok = _git(wt_path, "push", "origin", "feat/81-chain-global", env=self.env, check=False)
        self.assertEqual(push_ok.returncode, 0, push_ok.stderr)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events, ["global-pre-commit", "global-pre-push"])

    def test_ac10_chains_worktree_custom_hooks_without_self_loop(self) -> None:
        worker_wt = self.root / "worker-custom-wt"
        _git(
            self.repo,
            "worktree",
            "add",
            "-q",
            "-b",
            "feat/81-wt-hooks",
            str(worker_wt),
            env=self.env,
        )
        wt_hooks = self.root / "wt-custom-hooks"
        hook_log = self.root / "wt-hooks.log"
        _write_exec_hook(
            wt_hooks,
            "pre-commit",
            f'#!/usr/bin/env bash\necho "wt-pre-commit" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            wt_hooks,
            "pre-push",
            f'#!/usr/bin/env bash\necho "wt-pre-push" >> "{hook_log}"\n',
        )
        _git(self.repo, "config", "extensions.worktreeConfig", "true", env=self.env)
        _git(worker_wt, "config", "--worktree", "core.hooksPath", str(wt_hooks), env=self.env)

        code_ins, _o1, err_ins = self._run("worktrees", "--install-hooks", str(worker_wt))
        self.assertEqual(code_ins, 0, err_ins)
        # Re-install must keep the original wt_hooks chain rather than overwriting with coord-hooks.
        code_re, _o2, err_re = self._run("worktrees", "--install-hooks", str(worker_wt))
        self.assertEqual(code_re, 0, err_re)

        _commit(worker_wt, "wt_feat.py", "WT = 1\n", "feat: wt hooks", env=self.env)
        code_vg, _ovg, evg = self._run("verify-gate", "--issue", "81", "--worktree", str(worker_wt))
        self.assertEqual(code_vg, 0, evg)

        push_ok = _git(worker_wt, "push", "origin", "feat/81-wt-hooks", env=self.env, check=False)
        self.assertEqual(push_ok.returncode, 0, push_ok.stderr)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events, ["wt-pre-commit", "wt-pre-push"])


class WorktreesForwardAllTeamHooksTests(unittest.TestCase):
    """Issue #105: forward all executable team hooks safely from prior hook dirs."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="coord-wt105-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.global_cfg = self.root / "gitconfig_global"
        self.global_cfg.write_text("", encoding="utf-8")
        self.env = _isolated_git_env(self.global_cfg)
        self.bare = self.root / "origin.git"
        self.repo = self.root / "widget"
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
        _commit(self.repo, "app.py", "X = 1\n", "initial", env=self.env)
        _git(self.repo, "push", "-q", "-u", "origin", "main", env=self.env)
        write_config(self.repo, gate_command="python3 -c 'pass'")

    def _run(self, *args: str) -> tuple[int, str, str]:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def test_ac1_forwards_post_commit_and_post_checkout_from_custom_hooks_path(self) -> None:
        custom_hooks = self.root / "team-hooks"
        hook_log = self.root / "team-hooks.log"
        for hook_name in (
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
            "pre-push",
        ):
            _write_exec_hook(
                custom_hooks,
                hook_name,
                f'#!/usr/bin/env bash\necho "{hook_name}" >> "{hook_log}"\n',
            )
        _write_exec_hook(
            custom_hooks,
            "post-checkout",
            f'#!/usr/bin/env bash\necho "post-checkout:$3" >> "{hook_log}"\n',
        )
        _git(self.repo, "config", "core.hooksPath", str(custom_hooks), env=self.env)

        code, out, err = self._run(
            "worktrees", "--create", "105", "forward-custom", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])
        # Reset log after worktree creation so assertions prove coord-hooks runs inside wt_path.
        hook_log.write_text("", encoding="utf-8")

        # Checkout triggers post-checkout with branch-switch flag 1.
        _git(wt_path, "checkout", "-q", "-b", "feat/105-side", env=self.env)
        # Commit triggers pre-commit, prepare-commit-msg, commit-msg, post-commit.
        _commit(wt_path, "feature.py", "F = 1\n", "feat: team hooks", env=self.env)

        # Ungated push is blocked by push-receipt check BEFORE team pre-push runs.
        push_blocked = _git(wt_path, "push", "origin", "feat/105-side", env=self.env, check=False)
        self.assertNotEqual(push_blocked.returncode, 0)
        self.assertNotIn("pre-push", hook_log.read_text(encoding="utf-8"))

        code_vg, _ovg, evg = self._run("verify-gate", "--issue", "105", "--worktree", str(wt_path))
        self.assertEqual(code_vg, 0, evg)
        push_ok = _git(wt_path, "push", "origin", "feat/105-side", env=self.env, check=False)
        self.assertEqual(push_ok.returncode, 0, push_ok.stderr)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            events,
            [
                "post-checkout:1",
                "pre-commit",
                "prepare-commit-msg",
                "commit-msg",
                "post-commit",
                "pre-push",
            ],
        )

    def test_ac1_discovers_hooks_from_githooks_and_common_hooks_dir(self) -> None:
        hook_log = self.root / "fallback-hooks.log"
        _write_exec_hook(
            self.repo / ".githooks",
            "post-commit",
            f'#!/usr/bin/env bash\necho "githooks-post-commit" >> "{hook_log}"\n',
        )
        _git(self.repo, "add", ".githooks/post-commit", env=self.env)
        _git(self.repo, "commit", "-q", "-m", "chore: add .githooks/post-commit", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)

        common_hooks = self.repo / ".git" / "hooks"
        _write_exec_hook(
            common_hooks,
            "post-checkout",
            f'#!/usr/bin/env bash\necho "common-post-checkout" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            common_hooks,
            "post-merge.sample",
            f'#!/usr/bin/env bash\necho "sample-should-not-run" >> "{hook_log}"\n',
        )

        code, out, err = self._run(
            "worktrees", "--create", "105", "githooks-common", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])
        self.assertTrue((wt_path / ".githooks" / "post-commit").is_file())
        hook_log.write_text("", encoding="utf-8")

        _git(wt_path, "checkout", "-q", "-b", "feat/105-check", env=self.env)
        _commit(wt_path, "a.py", "A = 1\n", "feat: commit", env=self.env)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events, ["common-post-checkout", "githooks-post-commit"])

    def test_ac2_reinstall_no_self_recursion_and_preserves_args_stdin_exit_code(self) -> None:
        custom_hooks = self.root / "team-hooks"
        hook_log = self.root / "reinstall.log"
        _write_exec_hook(
            custom_hooks,
            "post-commit",
            f'#!/usr/bin/env bash\necho "post-commit" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            custom_hooks,
            "post-checkout",
            f'#!/usr/bin/env bash\necho "post-checkout:$1:$2:$3" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            custom_hooks,
            "post-rewrite",
            (
                "#!/usr/bin/env bash\n"
                'stdin_data="$(cat)"\n'
                f'echo "post-rewrite:$1:$stdin_data" >> "{hook_log}"\n'
            ),
        )
        _write_exec_hook(
            custom_hooks,
            "pre-commit",
            (
                "#!/usr/bin/env bash\n"
                'if [ "${FAIL_PRE_COMMIT:-0}" = "1" ]; then exit 42; fi\n'
                f'echo "pre-commit" >> "{hook_log}"\n'
            ),
        )
        _write_exec_hook(
            custom_hooks,
            "pre-rebase",
            (
                "#!/usr/bin/env bash\n"
                'if [ "${FAIL_PRE_REBASE:-0}" = "1" ]; then exit 7; fi\n'
                f'echo "pre-rebase:$1" >> "{hook_log}"\n'
            ),
        )
        _git(self.repo, "config", "core.hooksPath", str(custom_hooks), env=self.env)

        code, out, err = self._run(
            "worktrees", "--create", "105", "reinstall-loop", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])

        # Re-install twice when core.hooksPath already points at coord-hooks.
        for _ in range(2):
            code_re, _o_re, err_re = self._run("worktrees", "--install-hooks", str(wt_path))
            self.assertEqual(code_re, 0, err_re)
        hook_log.write_text("", encoding="utf-8")

        start_sha = _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip()
        _git(wt_path, "checkout", "-q", "-b", "feat/105-re", env=self.env)
        first_sha = _commit(wt_path, "b.py", "B = 1\n", "feat: one", env=self.env)
        _git(wt_path, "commit", "--amend", "--no-edit", "-q", env=self.env)
        amended_sha = _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip()

        wt_gd = Path(
            _git(
                wt_path, "rev-parse", "--path-format=absolute", "--git-dir", env=self.env
            ).stdout.strip()
        )
        rw_hook = wt_gd / "coord-hooks" / "post-rewrite"
        self.assertTrue(rw_hook.is_file(), "missing post-rewrite wrapper in coord-hooks")

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            events,
            [
                f"post-checkout:{start_sha}:{start_sha}:1",
                "pre-commit",
                "post-commit",
                "pre-commit",
                "post-commit",
                f"post-rewrite:amend:{first_sha} {amended_sha}",
            ],
        )

        # Non-zero exit code from a newly forwarded hook (pre-rebase -> 7) stops git rebase
        # and propagates exit code 7 verbatim from the wrapper.
        _git(wt_path, "checkout", "-q", "-b", "feat/105-rebase-base", start_sha, env=self.env)
        _commit(wt_path, "base_x.py", "BX = 1\n", "feat: rebase target", env=self.env)
        _git(wt_path, "checkout", "-q", "feat/105-re", env=self.env)
        rebase_fail_env = {**self.env, "FAIL_PRE_REBASE": "1"}
        rebase_fail = _git(
            wt_path,
            "rebase",
            "-q",
            "feat/105-rebase-base",
            env=rebase_fail_env,
            check=False,
        )
        self.assertNotEqual(rebase_fail.returncode, 0)
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            amended_sha,
        )
        rebase_wrapper_proc = subprocess.run(
            [str(wt_gd / "coord-hooks" / "pre-rebase"), "feat/105-rebase-base"],
            capture_output=True,
            text=True,
            cwd=wt_path,
            env=rebase_fail_env,
            check=False,
        )
        self.assertEqual(rebase_wrapper_proc.returncode, 7)

        # Non-zero exit code from standard pre-commit hook is also preserved verbatim.
        fail_env = {**self.env, "FAIL_PRE_COMMIT": "1"}
        (wt_path / "c.py").write_text("C = 1\n", encoding="utf-8")
        _git(wt_path, "add", "c.py", env=fail_env)
        fail_commit = _git(wt_path, "commit", "-q", "-m", "should fail", env=fail_env, check=False)
        self.assertNotEqual(fail_commit.returncode, 0)
        wrapper_proc = subprocess.run(
            [str(wt_gd / "coord-hooks" / "pre-commit")],
            capture_output=True,
            text=True,
            cwd=wt_path,
            env=fail_env,
            check=False,
        )
        self.assertEqual(wrapper_proc.returncode, 42)

    def test_ac3_ignores_hidden_nonexec_dirs_sample_bad_symlinks_and_hostile_names(self) -> None:
        custom_hooks = self.root / "team-hooks"
        hook_log = self.root / "filter.log"
        pwn_dir = self.root / "pwn"
        pwn_dir.mkdir(parents=True, exist_ok=True)
        outside_target = self.root / "outside-post-merge.sh"
        outside_target.write_text(
            f'#!/usr/bin/env bash\necho "post-merge-symlink" >> "{hook_log}"\n',
            encoding="utf-8",
        )
        outside_target.chmod(0o755)

        _write_exec_hook(
            custom_hooks,
            "post-commit",
            f'#!/usr/bin/env bash\necho "post-commit" >> "{hook_log}"\n',
        )
        # Valid symlink to executable regular file -> forwarded.
        (custom_hooks / "post-merge").symlink_to(outside_target)
        # Broken symlink and symlink to directory -> ignored.
        (custom_hooks / "broken-hook").symlink_to(self.root / "does-not-exist")
        (custom_hooks / "dir-symlink").symlink_to(pwn_dir)
        # Hidden executable -> ignored.
        _write_exec_hook(custom_hooks, ".hidden-hook", "#!/usr/bin/env bash\nexit 0\n")
        # Subdirectory -> ignored.
        (custom_hooks / "subdir-hook").mkdir()
        (custom_hooks / "subdir-hook").chmod(0o755)
        # Non-executable file -> ignored.
        nonexec = custom_hooks / "post-update"
        nonexec.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        nonexec.chmod(0o644)
        # Sample file -> ignored.
        _write_exec_hook(custom_hooks, "post-checkout.sample", "#!/usr/bin/env bash\nexit 0\n")
        # Hostile executable filenames -> ignored, never injected into generated scripts.
        for hostile in (
            "bad hook",
            "bad;touch pwn1",
            "bad$(touch pwn2)",
        ):
            _write_exec_hook(custom_hooks, hostile, "#!/usr/bin/env bash\nexit 0\n")

        _git(self.repo, "config", "core.hooksPath", str(custom_hooks), env=self.env)
        code, out, err = self._run(
            "worktrees", "--create", "105", "filter-hooks", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])
        hook_log.write_text("", encoding="utf-8")

        wt_gd = Path(
            _git(
                wt_path, "rev-parse", "--path-format=absolute", "--git-dir", env=self.env
            ).stdout.strip()
        )
        coord_hooks = wt_gd / "coord-hooks"
        installed_names = {p.name for p in coord_hooks.iterdir()}
        self.assertTrue({"post-commit", "post-merge", "pre-commit", "pre-push"} <= installed_names)
        for ignored in (
            ".hidden-hook",
            "subdir-hook",
            "post-update",
            "post-checkout.sample",
            "broken-hook",
            "dir-symlink",
            "bad hook",
        ):
            self.assertNotIn(ignored, installed_names)
        self.assertFalse(any("bad" in name for name in installed_names), installed_names)

        _commit(wt_path, "ok.py", "OK = 1\n", "feat: filter check", env=self.env)
        # Trigger post-merge via fast-forward merge from another branch.
        _git(wt_path, "checkout", "-q", "-b", "feat/105-merge-src", env=self.env)
        _commit(wt_path, "m.py", "M = 1\n", "feat: merge src", env=self.env)
        _git(wt_path, "checkout", "-q", "feat/105-filter-hooks", env=self.env)
        _git(wt_path, "merge", "-q", "feat/105-merge-src", env=self.env)

        self.assertEqual(list(pwn_dir.iterdir()), [])
        for marker in ("pwn1", "pwn2"):
            self.assertFalse((self.repo / marker).exists())
            self.assertFalse((wt_path / marker).exists())
            self.assertFalse((self.root / marker).exists())
        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events, ["post-commit", "post-commit", "post-merge-symlink"])

    def test_ac4_multi_dir_precedence_and_dedup_is_deterministic(self) -> None:
        hook_log = self.root / "multi.log"
        # Global core.hooksPath + repo .githooks + .git/hooks all present.
        global_hooks = self.root / "global-hooks"
        _write_exec_hook(
            global_hooks,
            "post-commit",
            f'#!/usr/bin/env bash\necho "global-post-commit" >> "{hook_log}"\n',
        )
        self.global_cfg.write_text(f"[core]\n\thooksPath = {global_hooks}\n", encoding="utf-8")

        _write_exec_hook(
            self.repo / ".githooks",
            "post-commit",
            f'#!/usr/bin/env bash\necho "githooks-post-commit" >> "{hook_log}"\n',
        )
        _git(self.repo, "add", ".githooks/post-commit", env=self.env)
        _git(self.repo, "commit", "-q", "-m", "chore: add .githooks", env=self.env)
        _git(self.repo, "push", "-q", "origin", "main", env=self.env)

        common_hooks = self.repo / ".git" / "hooks"
        _write_exec_hook(
            common_hooks,
            "post-commit",
            f'#!/usr/bin/env bash\necho "common-post-commit-shadowed" >> "{hook_log}"\n',
        )
        _write_exec_hook(
            common_hooks,
            "post-checkout",
            f'#!/usr/bin/env bash\necho "common-post-checkout" >> "{hook_log}"\n',
        )

        # Clear log after setup commit in main repo.
        hook_log.write_text("", encoding="utf-8")

        code, out, err = self._run(
            "worktrees", "--create", "105", "multi-dir", "--offline", "--json"
        )
        self.assertEqual(code, 0, err)
        wt_path = Path(json.loads(out)["path"])
        self.assertTrue((wt_path / ".githooks" / "post-commit").is_file())
        hook_log.write_text("", encoding="utf-8")

        _git(wt_path, "checkout", "-q", "-b", "feat/105-multi", env=self.env)
        _commit(wt_path, "multi.py", "X = 2\n", "feat: multi", env=self.env)

        events = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            events,
            ["common-post-checkout", "global-post-commit", "githooks-post-commit"],
        )

        # When local core.hooksPath == .githooks (relative), .githooks/post-commit runs once.
        hook_log.write_text("", encoding="utf-8")
        _git(self.repo, "config", "core.hooksPath", ".githooks", env=self.env)
        code2, out2, err2 = self._run(
            "worktrees", "--create", "105", "rel-githooks", "--offline", "--json"
        )
        self.assertEqual(code2, 0, err2)
        wt2 = Path(json.loads(out2)["path"])
        self.assertTrue((wt2 / ".githooks" / "post-commit").is_file())
        hook_log.write_text("", encoding="utf-8")
        _git(wt2, "checkout", "-q", "-b", "feat/105-rel", env=self.env)
        _commit(wt2, "rel.py", "R = 1\n", "feat: rel", env=self.env)
        events2 = hook_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(events2, ["common-post-checkout", "githooks-post-commit"])

    def test_b1_reserved_installer_filenames_ignored_across_reinstall(self) -> None:
        wt_path = self.root / "worker-reserved"
        _git(
            self.repo,
            "worktree",
            "add",
            "-q",
            "-b",
            "feat/105-reserved",
            str(wt_path),
            env=self.env,
        )
        team_hooks = self.root / "team-reserved-hooks"
        hook_log = self.root / "reserved.log"
        _write_exec_hook(
            team_hooks,
            "post-commit",
            f'#!/usr/bin/env bash\necho "reserved-post-commit" >> "{hook_log}"\n',
        )
        # Executable files matching coord-hooks metadata/marker names must not overwrite state.
        for reserved in ("prior_hooks_path.json", ".installed_v2", ".installed_v1"):
            _write_exec_hook(team_hooks, reserved, "#!/usr/bin/env bash\nexit 0\n")

        _git(self.repo, "config", "extensions.worktreeConfig", "true", env=self.env)
        _git(wt_path, "config", "--worktree", "core.hooksPath", str(team_hooks), env=self.env)

        for _ in range(2):
            code_ins, _out_ins, err_ins = self._run("worktrees", "--install-hooks", str(wt_path))
            self.assertEqual(code_ins, 0, err_ins)

        wt_gd = Path(
            _git(
                wt_path, "rev-parse", "--path-format=absolute", "--git-dir", env=self.env
            ).stdout.strip()
        )
        coord_hooks = wt_gd / "coord-hooks"
        prior_meta = json.loads((coord_hooks / "prior_hooks_path.json").read_text(encoding="utf-8"))
        self.assertEqual(prior_meta["scope"], "worktree")
        self.assertEqual(Path(prior_meta["path"]).resolve(), team_hooks.resolve())
        self.assertEqual((coord_hooks / ".installed_v2").read_text(encoding="utf-8"), "2\n")
        self.assertFalse((coord_hooks / ".installed_v1").exists())

        _commit(wt_path, "res.py", "Z = 1\n", "feat: reserved names safe", env=self.env)
        self.assertEqual(
            hook_log.read_text(encoding="utf-8").splitlines(),
            ["reserved-post-commit"],
        )


class WorktreesRemoteBranchResumeTests(unittest.TestCase):
    """Issue #134: worktrees --create resumes origin/<ticket-branch> when local branch is absent."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="coord-wt134-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.env = _isolated_git_env()
        self.bare = self.root / "origin.git"
        self.seed = self.root / "seed"
        subprocess.run(
            ["git", "init", "-q", "--bare", "-b", "main", str(self.bare)],
            check=True,
            capture_output=True,
            env=self.env,
        )
        subprocess.run(
            ["git", "init", "-q", "-b", "main", str(self.seed)],
            check=True,
            capture_output=True,
            env=self.env,
        )
        _git(self.seed, "config", "user.email", "dev@example.com", env=self.env)
        _git(self.seed, "config", "user.name", "Dev User", env=self.env)
        _git(self.seed, "config", "commit.gpgsign", "false", env=self.env)
        _git(self.seed, "remote", "add", "origin", str(self.bare), env=self.env)
        _commit(self.seed, "app.py", "X = 1\n", "initial", env=self.env)
        write_config(self.seed, gate_command="python3 -c 'pass'")
        _git(self.seed, "add", "--", ".agents/coordinator/coordinator.json", env=self.env)
        _git(self.seed, "commit", "-q", "-m", "chore: config", env=self.env)
        self.main_sha = _git(self.seed, "rev-parse", "HEAD", env=self.env).stdout.strip()
        _git(self.seed, "push", "-q", "-u", "origin", "main", env=self.env)

    def _fresh_clone(self, name: str) -> Path:
        clone = self.root / name
        subprocess.run(
            ["git", "clone", "-q", str(self.bare), str(clone)],
            check=True,
            capture_output=True,
            env=self.env,
        )
        _git(clone, "config", "user.email", "dev@example.com", env=self.env)
        _git(clone, "config", "user.name", "Dev User", env=self.env)
        _git(clone, "config", "commit.gpgsign", "false", env=self.env)
        return clone

    def _run_on(self, repo: Path, *args: str) -> tuple[int, str, str]:
        with mock.patch.dict(os.environ, self.env, clear=True):
            return run_cli(self.cli, ["--repo-dir", str(repo), *args])

    def test_134_ac1_resumes_origin_ticket_branch_on_fresh_clone_without_local_branch(self) -> None:
        _git(self.seed, "checkout", "-q", "-b", "feat/134-remote-resume", "main", env=self.env)
        remote_sha = _commit(
            self.seed, "remote_work.py", "R = 1\n", "feat: remote work", env=self.env
        )
        _git(self.seed, "push", "-q", "-u", "origin", "feat/134-remote-resume", env=self.env)
        _git(self.seed, "checkout", "-q", "main", env=self.env)

        # Fresh clone has only main locally; delete cached remote branch ref too so fetch brings it.
        clone = self._fresh_clone("clone-json")
        _git(clone, "config", "branch.autoSetupMerge", "false", env=self.env)
        _git(
            clone,
            "branch",
            "-r",
            "-D",
            "origin/feat/134-remote-resume",
            env=self.env,
        )
        local_check = _git(
            clone,
            "show-ref",
            "--verify",
            "refs/heads/feat/134-remote-resume",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(local_check.returncode, 0)

        code, out, err = self._run_on(
            clone, "worktrees", "--create", "134", "remote-resume", "--json"
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        wt_path = Path(payload["path"])
        self.assertTrue(wt_path.is_dir())
        self.assertTrue(payload["resumed"], payload)
        self.assertEqual(payload["resumed_from"], "origin/feat/134-remote-resume", payload)
        self.assertEqual(payload["head_oid"], remote_sha, payload)
        self.assertEqual(payload["head"], remote_sha[:7], payload)
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            remote_sha,
        )
        self.assertEqual(
            _git(
                clone, "rev-parse", "refs/heads/feat/134-remote-resume", env=self.env
            ).stdout.strip(),
            remote_sha,
        )
        self.assertEqual(
            _git(wt_path, "rev-parse", "--abbrev-ref", "@{u}", env=self.env).stdout.strip(),
            "origin/feat/134-remote-resume",
        )

        # Text output also reports remote ref plus full and short SHAs.
        clone_txt = self._fresh_clone("clone-txt")
        code_t, out_t, err_t = self._run_on(
            clone_txt, "worktrees", "--create", "134", "remote-resume"
        )
        self.assertEqual(code_t, 0, err_t or out_t)
        self.assertIn("resum", out_t.lower())
        self.assertIn("origin/feat/134-remote-resume", out_t)
        self.assertIn(remote_sha, out_t)
        self.assertIn(remote_sha[:7], out_t)

    def test_134_ac2_conflicting_explicit_base_refused_when_only_origin_branch_exists(
        self,
    ) -> None:
        _git(self.seed, "checkout", "-q", "-b", "feat/134-conflict", "main", env=self.env)
        remote_sha = _commit(
            self.seed, "remote_keep.py", "K = 1\n", "feat: remote keep", env=self.env
        )
        _git(self.seed, "push", "-q", "-u", "origin", "feat/134-conflict", env=self.env)
        _git(self.seed, "checkout", "-q", "main", env=self.env)

        clone = self._fresh_clone("clone-conflict")
        _git(clone, "checkout", "-q", "-b", "other-base", "main", env=self.env)
        other_sha = _commit(clone, "other.py", "O = 1\n", "other base commit", env=self.env)
        _git(clone, "checkout", "-q", "main", env=self.env)

        code, out, err = self._run_on(
            clone,
            "worktrees",
            "--create",
            "134",
            "conflict",
            "--base",
            "other-base",
        )
        self.assertNotEqual(code, 0)
        combined = out + "\n" + err
        self.assertIn(remote_sha[:7], combined)
        self.assertIn(other_sha[:7], combined)
        expected_wt = (clone.parent / ".coord-worktrees") / f"{clone.name}-134-conflict"
        self.assertFalse(expected_wt.exists())
        local_check = _git(
            clone,
            "show-ref",
            "--verify",
            "refs/heads/feat/134-conflict",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(local_check.returncode, 0)

    def test_134_ac3_offline_without_local_or_cached_remote_creates_from_base_ref(self) -> None:
        _git(self.seed, "checkout", "-q", "-b", "feat/134-offline-new", "main", env=self.env)
        _commit(self.seed, "unfetched.py", "U = 1\n", "feat: unfetched", env=self.env)
        _git(self.seed, "push", "-q", "-u", "origin", "feat/134-offline-new", env=self.env)
        _git(self.seed, "checkout", "-q", "main", env=self.env)

        clone = self._fresh_clone("clone-offline")
        _git(clone, "branch", "-r", "-D", "origin/feat/134-offline-new", env=self.env)

        code, out, err = self._run_on(
            clone, "worktrees", "--create", "134", "offline-new", "--offline", "--json"
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertFalse(payload["resumed"], payload)
        self.assertIsNone(payload.get("resumed_from"), payload)
        self.assertEqual(payload["head_oid"], self.main_sha, payload)
        self.assertEqual(payload["head"], self.main_sha[:7], payload)
        wt_path = Path(payload["path"])
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            self.main_sha,
        )

    def test_134_ac3b_offline_with_cached_remote_branch_resumes_from_origin(self) -> None:
        _git(self.seed, "checkout", "-q", "-b", "feat/134-offline-cached", "main", env=self.env)
        cached_sha = _commit(
            self.seed, "cached.py", "C = 1\n", "feat: cached remote commit", env=self.env
        )
        _git(self.seed, "push", "-q", "-u", "origin", "feat/134-offline-cached", env=self.env)
        _git(self.seed, "checkout", "-q", "main", env=self.env)

        clone = self._fresh_clone("clone-offline-cached")
        code, out, err = self._run_on(
            clone, "worktrees", "--create", "134", "offline-cached", "--offline", "--json"
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertTrue(payload["resumed"], payload)
        self.assertEqual(payload["resumed_from"], "origin/feat/134-offline-cached", payload)
        self.assertEqual(payload["head_oid"], cached_sha, payload)
        self.assertEqual(payload["head"], cached_sha[:7], payload)
        wt_path = Path(payload["path"])
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            cached_sha,
        )

    def test_134_ac4_explicit_reset_overrides_origin_branch_and_starts_at_base_ref(self) -> None:
        _git(self.seed, "checkout", "-q", "-b", "feat/134-reset-remote", "main", env=self.env)
        _commit(self.seed, "remote_old.py", "OLD = 1\n", "feat: remote old", env=self.env)
        _git(self.seed, "push", "-q", "-u", "origin", "feat/134-reset-remote", env=self.env)
        _git(self.seed, "checkout", "-q", "main", env=self.env)

        clone = self._fresh_clone("clone-reset")
        code, out, err = self._run_on(
            clone, "worktrees", "--create", "134", "reset-remote", "--reset", "--json"
        )
        self.assertEqual(code, 0, err or out)
        payload = json.loads(out)
        self.assertFalse(payload["resumed"], payload)
        self.assertIsNone(payload.get("resumed_from"), payload)
        self.assertEqual(payload["head_oid"], self.main_sha, payload)
        self.assertEqual(payload["head"], self.main_sha[:7], payload)
        wt_path = Path(payload["path"])
        self.assertEqual(
            _git(wt_path, "rev-parse", "HEAD", env=self.env).stdout.strip(),
            self.main_sha,
        )


if __name__ == "__main__":
    unittest.main()
