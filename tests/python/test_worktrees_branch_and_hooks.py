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


if __name__ == "__main__":
    unittest.main()
