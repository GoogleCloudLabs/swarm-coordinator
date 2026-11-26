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

"""Where the CLI looks for the project: remote address parsing and the repository root."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from _support import (
    COORD_CLI_PATH,
    REPO_ROOT,
    commit_file,
    git,
    load_cli,
    make_repo,
    run_cli,
    write_config,
)

REMOTE_CASES = json.loads(
    (REPO_ROOT / "tests" / "fixtures" / "remote_urls.json").read_text(encoding="utf-8")
)["cases"]
SECRET = "not-a-real-secret"


class RemoteAddressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_every_listed_address_form_parses(self) -> None:
        self.assertGreaterEqual(len(REMOTE_CASES), 20)
        for case in REMOTE_CASES:
            with self.subTest(url=case["url"].strip().replace(SECRET, "***")):
                info = self.cli.parse_git_remote_url(case["url"])
                self.assertEqual(
                    (info.host, info.owner, info.name),
                    (case["host"], case["owner"], case["name"]),
                )

    def test_www_prefix_is_dropped_from_the_host(self) -> None:
        info = self.cli.parse_git_remote_url("https://www.github.com/acme-org/widget-api.git")
        self.assertEqual(info.host, "github.com")
        self.assertEqual(info.gh_repo_arg, "acme-org/widget-api")
        self.assertEqual(info.web_base_url, "https://github.com/acme-org/widget-api")

    def test_only_www_addresses_get_a_notice(self) -> None:
        for case in REMOTE_CASES:
            with self.subTest(url=case["url"].strip().replace(SECRET, "***")):
                notice = self.cli.remote_host_notice(case["url"])
                if case.get("www"):
                    self.assertIsNotNone(notice)
                    self.assertEqual(len(notice.splitlines()), 1)
                    self.assertIn(case["host"], notice)
                    self.assertNotIn(SECRET, notice)
                else:
                    self.assertIsNone(notice)

    def test_unsupported_address_error_never_shows_credentials(self) -> None:
        for bad in (
            f"https://someone:{SECRET}@github.com",
            f"https://{SECRET}@github.com/only-one-part",
        ):
            with self.subTest(bad=bad.replace(SECRET, "***")):
                with self.assertRaises(ValueError) as caught:
                    self.cli.parse_git_remote_url(bad)
                self.assertNotIn(SECRET, str(caught.exception))

    def test_redaction_covers_a_password_that_contains_an_at_sign(self) -> None:
        shown = self.cli.redact_remote_url("https://someone:pa@ss@git.example.com/only-one-part")
        self.assertEqual(shown, "https://***@git.example.com/only-one-part")

    def test_empty_address_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            self.cli.parse_git_remote_url("   ")

    def test_cli_prints_the_notice_once_and_without_credentials(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(
                Path(tmp) / "repo",
                remote_url=f"https://someone:{SECRET}@www.github.com/acme-org/widget-api.git",
            )
            self.cli._REMOTE_NOTICES_SHOWN.clear()
            code, out, err = run_cli(self.cli, ["--repo-dir", str(repo), "info", "--json"])
            self.assertEqual(code, 0, err)
            info = json.loads(out)
            self.assertEqual(info["host"], "github.com")
            self.assertEqual(err.count("www.github.com"), 1)
            self.assertEqual(len([ln for ln in err.splitlines() if ln.strip()]), 1)
            self.assertNotIn(SECRET, out + err)


class RepositoryRootTests(unittest.TestCase):
    """Runtime files live in the main checkout, wherever the command is run from."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.main = make_repo(self.tmp / "main-checkout")
        self.linked = self.tmp / "linked-worktree"
        git(self.main, "worktree", "add", "-q", "-b", "feat/7-change", str(self.linked), "main")
        self.head = commit_file(self.linked, "src/app.py", "print('hi')\n", "feat: app")

    def _run_from(self, cwd: Path, *argv: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(COORD_CLI_PATH), *argv],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            check=False,
        )

    def _runtime(self, root: Path, name: str) -> list[dict]:
        path = root / ".agents" / "coordinator" / "runtime" / name
        if not path.is_file():
            return []
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln]

    def test_root_of_a_linked_worktree_is_the_main_checkout(self) -> None:
        self.assertEqual(self.cli.discover_repo_root(self.linked), self.main)
        self.assertEqual(self.cli.discover_repo_root(self.linked / "src"), self.main)

    def test_root_of_the_main_checkout_is_itself(self) -> None:
        self.assertEqual(self.cli.discover_repo_root(self.main), self.main)

    def test_worktree_root_is_the_folder_the_command_stands_in(self) -> None:
        self.assertEqual(self.cli.discover_worktree_root(self.linked / "src"), self.linked)
        self.assertEqual(self.cli.discover_worktree_root(self.main), self.main)

    def test_a_folder_outside_git_is_its_own_root(self) -> None:
        plain = self.tmp / "plain"
        plain.mkdir()
        self.assertEqual(self.cli.discover_repo_root(plain), plain)

    def test_transition_run_from_a_linked_worktree_is_written_to_the_main_checkout(self) -> None:
        proc = self._run_from(
            self.linked,
            "transition",
            "--issue",
            "7",
            "--event",
            "PLAN_APPROVED",
            "--agent",
            "dev-7",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        events = [row["event"] for row in self._runtime(self.main, "transitions.jsonl")]
        self.assertEqual(events, ["PLAN_APPROVED"])
        self.assertFalse((self.linked / ".agents").exists())

    def test_gate_run_from_a_linked_worktree_tests_it_and_records_in_the_main_checkout(
        self,
    ) -> None:
        proc = self._run_from(
            self.linked,
            "verify-gate",
            "--issue",
            "7",
            "--gate-command",
            "test -f src/app.py",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(Path(payload["worktree"]), self.linked)
        self.assertTrue(payload["receipt_recorded"])
        receipts = self._runtime(self.main, "gate_receipts.jsonl")
        self.assertEqual([r["head_oid"] for r in receipts], [self.head])
        self.assertFalse((self.linked / ".agents").exists())

    def test_gate_reports_the_settings_file_it_used(self) -> None:
        write_config(self.main, gate_command="test -f src/app.py")
        settings = self.main / ".agents" / "coordinator" / "coordinator.json"
        as_json = self._run_from(self.linked, "verify-gate", "--issue", "7", "--json")
        self.assertEqual(as_json.returncode, 0, as_json.stdout + as_json.stderr)
        self.assertEqual(json.loads(as_json.stdout)["settings_files"], [str(settings)])
        as_text = self._run_from(self.linked, "verify-gate", "--issue", "7")
        self.assertIn(f"settings: {settings}", as_text.stdout)

    def test_gate_says_so_when_it_ran_on_built_in_defaults(self) -> None:
        as_json = self._run_from(
            self.linked, "verify-gate", "--issue", "7", "--gate-command", "true", "--json"
        )
        self.assertEqual(json.loads(as_json.stdout)["settings_files"], [])
        as_text = self._run_from(
            self.linked, "verify-gate", "--issue", "7", "--gate-command", "true"
        )
        self.assertIn("settings: built-in defaults", as_text.stdout)

    def test_prune_pointed_at_a_linked_worktree_never_treats_the_main_checkout_as_removable(
        self,
    ) -> None:
        code, out, err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.linked),
                "worktrees",
                "--skip-sizes",
                "--offline",
                "--prune-merged",
                "--min-age-minutes",
                "0",
                "--json",
            ],
        )
        self.assertEqual(code, 0, err)
        rows = {Path(r["path"]).resolve(): r for r in json.loads(out)}
        self.assertEqual(rows[self.main]["verdict"], "KEEP_MAIN")
        self.assertNotEqual(rows[self.linked]["verdict"], "KEEP_MAIN")
        self.assertTrue(self.main.is_dir())
        self.assertTrue((self.main / "README.md").is_file())


class InitTargetTests(unittest.TestCase):
    """`init` writes into the project it is pointed at, never into the current folder."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.project = make_repo(base / "project")
        self.other = make_repo(base / "other")
        self.elsewhere = base / "elsewhere"
        self.elsewhere.mkdir()

    def _init(self, *argv: str) -> subprocess.CompletedProcess[str]:
        """Run the CLI from a folder that is neither project."""
        return subprocess.run(
            [sys.executable, str(COORD_CLI_PATH), *argv],
            cwd=self.elsewhere,
            capture_output=True,
            text=True,
            check=False,
        )

    def _initialised(self, root: Path) -> bool:
        return (root / ".agents" / "coordinator" / "coordinator.json").is_file()

    def test_repo_dir_before_the_subcommand_is_honoured(self) -> None:
        res = self._init("--repo-dir", str(self.project), "init", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(json.loads(res.stdout)["repo_root"], str(self.project))
        self.assertTrue(self._initialised(self.project))
        for name in ("coordinator.json", "review-pitfalls.md", ".gitignore", "runtime"):
            self.assertTrue((self.project / ".agents" / "coordinator" / name).exists(), name)
        self.assertEqual(list(self.elsewhere.iterdir()), [], "the current folder was written to")

    def test_repo_dir_after_the_subcommand_is_honoured(self) -> None:
        res = self._init("init", "--repo-dir", str(self.project), "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(self._initialised(self.project))
        self.assertEqual(list(self.elsewhere.iterdir()), [])

    def test_repo_still_works_and_may_agree_with_repo_dir(self) -> None:
        res = self._init("init", "--repo", str(self.project), "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(self._initialised(self.project))
        both = self._init(
            "--repo-dir", str(self.other), "init", "--repo", str(self.other / "."), "--json"
        )
        self.assertEqual(both.returncode, 0, both.stderr)
        self.assertTrue(self._initialised(self.other))
        self.assertEqual(list(self.elsewhere.iterdir()), [])

    def test_repo_and_repo_dir_naming_different_folders_is_refused(self) -> None:
        for argv in (
            ("--repo-dir", str(self.project), "init", "--repo", str(self.other)),
            ("init", "--repo-dir", str(self.project), "--repo", str(self.other)),
        ):
            with self.subTest(argv=argv):
                res = self._init(*argv)
                self.assertEqual(res.returncode, 2)
                self.assertIn("--repo", res.stderr)
                self.assertIn("--repo-dir", res.stderr)
                self.assertIn("different folders", res.stderr)
                self.assertFalse(self._initialised(self.project))
                self.assertFalse(self._initialised(self.other))
                self.assertEqual(list(self.elsewhere.iterdir()), [])

    def test_an_empty_folder_name_is_refused_not_read_as_the_current_folder(self) -> None:
        for argv in (
            ("--repo-dir", "", "init"),
            ("init", "--repo-dir", ""),
            ("init", "--repo", ""),
            ("init", "--repo", "  "),
        ):
            with self.subTest(argv=argv):
                res = self._init(*argv)
                self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
                self.assertNotIn("Traceback", res.stderr)
                self.assertEqual(list(self.elsewhere.iterdir()), [])

    def test_a_file_in_place_of_a_folder_is_refused(self) -> None:
        a_file = self.project / "README.md"
        for argv in (("--repo-dir", str(a_file), "init"), ("init", "--repo", str(a_file))):
            with self.subTest(argv=argv):
                res = self._init(*argv)
                self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
                self.assertNotIn("Traceback", res.stderr)
                self.assertIn("not a folder", res.stderr)
                self.assertFalse(self._initialised(self.project))

    def test_with_neither_option_the_current_folder_is_the_project(self) -> None:
        res = subprocess.run(
            [sys.executable, str(COORD_CLI_PATH), "init", "--json"],
            cwd=self.project,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(self._initialised(self.project))


class BareRepositoryLayoutTests(unittest.TestCase):
    """A bare repository in `project/.git` with worktrees beside it has no main checkout."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_worktree_of_a_bare_dot_git_folder_is_its_own_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            seed = make_repo(base / "seed", remote_url="")
            project = base / "project"
            project.mkdir()
            subprocess.run(
                ["git", "clone", "-q", "--bare", str(seed), str(project / ".git")],
                check=True,
                capture_output=True,
            )
            worktree = project / "main"
            git(project / ".git", "worktree", "add", "-q", str(worktree), "main")
            self.assertEqual(self.cli.discover_repo_root(worktree), worktree)
            self.assertEqual(self.cli.discover_worktree_root(worktree), worktree)


class DeveloperRoleFileTests(unittest.TestCase):
    def test_gate_commands_in_the_developer_role_file_name_the_main_checkout(self) -> None:
        text = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-developer.md"
        ).read_text(encoding="utf-8")
        blocks = [b for b in text.split("```")[1::2] if "coord_cli.py verify-gate" in b]
        self.assertEqual(len(blocks), 2)
        for block in blocks:
            self.assertIn("--repo-dir <MAIN_REPO_DIR>", block)
        self.assertIn("`<MAIN_REPO_DIR>`", text.split("## Non-Negotiable Guardrails")[0])


class ReviewerRoleFileTests(unittest.TestCase):
    def test_the_reviewer_is_told_that_an_approval_must_name_the_commit_in_its_title(self) -> None:
        text = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-adversarial-reviewer.md"
        ).read_text(encoding="utf-8")
        rule = next(
            (ln for ln in text.splitlines() if "names no commit" in ln and "does not count" in ln),
            "",
        )
        self.assertTrue(
            rule, "the role file must say an approval that names no commit does not count"
        )
        self.assertIn("title", rule)
        self.assertIn("bounce", rule.lower())
        self.assertIn("delta", rule.lower())


if __name__ == "__main__":
    unittest.main()
