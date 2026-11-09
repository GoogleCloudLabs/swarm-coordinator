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

"""Unit tests for skills/coordinator/scripts/coord_cli.py."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
COORD_CLI_PATH = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_cli.py"


def load_coord_cli():
    if not COORD_CLI_PATH.is_file():
        raise FileNotFoundError(f"Missing CLI script at {COORD_CLI_PATH}")
    spec = importlib.util.spec_from_file_location("coord_cli", COORD_CLI_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["coord_cli"] = module
    spec.loader.exec_module(module)
    return module


def init_git_repo(
    root: Path, remote_url: str = "https://github.com/acme-org/widget-api.git"
) -> None:
    subprocess.run(["git", "init", "-b", "main", str(root)], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", str(root), "config", "user.email", "dev@example.com"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "-C", str(root), "config", "user.name", "Dev User"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "-C", str(root), "config", "commit.gpgsign", "false"],
        check=True,
        capture_output=True,
    )
    if remote_url:
        subprocess.run(
            ["git", "-C", str(root), "remote", "add", "origin", remote_url],
            check=True,
            capture_output=True,
        )


class RepoDiscoveryAndInitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_coord_cli()

    def test_parse_git_remote_urls(self) -> None:
        https_gh = self.cli.parse_git_remote_url(
            "https://github.com/GoogleCloudLabs/sample-app.git"
        )
        self.assertEqual(https_gh.host, "github.com")
        self.assertEqual(https_gh.owner, "GoogleCloudLabs")
        self.assertEqual(https_gh.name, "sample-app")
        self.assertEqual(https_gh.repo_slug, "GoogleCloudLabs/sample-app")
        self.assertEqual(https_gh.web_base_url, "https://github.com/GoogleCloudLabs/sample-app")
        self.assertEqual(https_gh.gh_repo_arg, "GoogleCloudLabs/sample-app")

        scp_ghe = self.cli.parse_git_remote_url(
            "git@git.enterprise.example:platform/core-service.git"
        )
        self.assertEqual(scp_ghe.host, "git.enterprise.example")
        self.assertEqual(scp_ghe.owner, "platform")
        self.assertEqual(scp_ghe.name, "core-service")
        self.assertEqual(scp_ghe.repo_slug, "platform/core-service")
        self.assertEqual(
            scp_ghe.web_base_url, "https://git.enterprise.example/platform/core-service"
        )
        self.assertEqual(scp_ghe.gh_repo_arg, "git.enterprise.example/platform/core-service")

        ssh_port = self.cli.parse_git_remote_url(
            "ssh://git@scm.example.org:2222/data-team/pipeline/"
        )
        self.assertEqual(ssh_port.host, "scm.example.org")
        self.assertEqual(ssh_port.repo_slug, "data-team/pipeline")
        self.assertEqual(ssh_port.web_base_url, "https://scm.example.org/data-team/pipeline")

    def test_resolve_gh_cli_precedence(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("COORDINATOR_GH_CLI", None)
            self.assertEqual(self.cli.resolve_gh_cli(None, {}), "gh")
            self.assertEqual(self.cli.resolve_gh_cli(None, {"gh_cli": "custom-gh"}), "custom-gh")
            os.environ["COORDINATOR_GH_CLI"] = "env-gh"
            self.assertEqual(self.cli.resolve_gh_cli(None, {"gh_cli": "custom-gh"}), "env-gh")
            self.assertEqual(self.cli.resolve_gh_cli("flag-gh", {"gh_cli": "custom-gh"}), "flag-gh")

    def test_detect_default_gate_command(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pyproject.toml").write_text("[tool.pytest.ini_options]\n", encoding="utf-8")
            self.assertEqual(self.cli.detect_default_gate_command(root), "python3 -m pytest")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pyproject.toml").write_text("[project]\nname = 'pkg'\n", encoding="utf-8")
            self.assertEqual(
                self.cli.detect_default_gate_command(root),
                "python3 -m unittest discover",
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "package.json").write_text(
                json.dumps({"scripts": {"test": "node --test"}}), encoding="utf-8"
            )
            self.assertEqual(self.cli.detect_default_gate_command(root), "npm test")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Cargo.toml").write_text("[package]\nname = 'demo'\n", encoding="utf-8")
            self.assertEqual(self.cli.detect_default_gate_command(root), "cargo test")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "go.mod").write_text("module example.com/demo\n", encoding="utf-8")
            self.assertEqual(self.cli.detect_default_gate_command(root), "go test ./...")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Makefile").write_text("test:\n\techo ok\n", encoding="utf-8")
            self.assertEqual(self.cli.detect_default_gate_command(root), "make test")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts_dir = root / "scripts"
            scripts_dir.mkdir()
            (scripts_dir / "check.sh").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
            self.assertEqual(self.cli.detect_default_gate_command(root), "./scripts/check.sh")

    def test_init_scaffolds_config_and_pitfalls_idempotently(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            (root / "go.mod").write_text(
                "module github.com/acme-org/widget-api\n", encoding="utf-8"
            )

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main(["init", "--repo", str(root), "--json"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())

            cfg_path = root / ".agents" / "coordinator" / "coordinator.json"
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"
            runtime_gitignore = root / ".agents" / "coordinator" / "runtime" / ".gitignore"
            self.assertTrue(cfg_path.is_file())
            self.assertTrue(pitfalls_path.is_file())
            self.assertTrue(runtime_gitignore.is_file())
            self.assertIn("coordinator.json", " ".join(payload["created"]))

            cfg_data = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(cfg_data["gate_command"], "go test ./...")
            self.assertEqual(cfg_data["gh_cli"], "gh")
            self.assertEqual(cfg_data["base_branch"], "main")

            # Customizing files should not be clobbered on a repeat init without --force
            pitfalls_path.write_text("# Custom Pitfall\n- Keep custom note\n", encoding="utf-8")
            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                rc2 = self.cli.main(["init", "--repo", str(root), "--json"])
            self.assertEqual(rc2, 0)
            self.assertIn("Keep custom note", pitfalls_path.read_text(encoding="utf-8"))

            # Passing --force overwrites with fresh starter files
            buf3 = io.StringIO()
            with redirect_stdout(buf3):
                rc3 = self.cli.main(["init", "--repo", str(root), "--force", "--json"])
            self.assertEqual(rc3, 0)
            self.assertNotIn("Keep custom note", pitfalls_path.read_text(encoding="utf-8"))

            # Verify `info --json` discovers repo + config cleanly
            info_buf = io.StringIO()
            with redirect_stdout(info_buf):
                rc_info = self.cli.main(["--repo-dir", str(root), "info", "--json"])
            self.assertEqual(rc_info, 0)
            info = json.loads(info_buf.getvalue())
            self.assertEqual(info["repo_slug"], "acme-org/widget-api")
            self.assertEqual(info["web_base_url"], "https://github.com/acme-org/widget-api")
            self.assertEqual(info["gate_command"], "go test ./...")

    def test_config_file_flag_and_env_fallbacks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo_root = base / "isolated-clone"
            repo_root.mkdir()
            init_git_repo(repo_root, "https://github.com/acme-org/widget-api.git")

            staged_dir = base / "staged-config"
            staged_dir.mkdir()
            env_cfg_path = staged_dir / "env-coordinator.json"
            flag_cfg_path = staged_dir / "flag-coordinator.json"
            staged_pitfalls = staged_dir / "review-pitfalls.md"

            env_cfg_path.write_text(
                json.dumps(
                    {
                        "gh_cli": "env-gh-cli",
                        "owner_login": "env-owner",
                        "default_reviewers": ["rev-a", "rev-b"],
                        "gate_command": "pytest -q tests/env",
                    }
                ),
                encoding="utf-8",
            )
            flag_cfg_path.write_text(
                json.dumps(
                    {
                        "gh_cli": "flag-gh-cli",
                        "owner_login": "flag-owner",
                        "default_reviewers": ["rev-flag"],
                        "gate_command": "pytest -q tests/flag",
                    }
                ),
                encoding="utf-8",
            )
            staged_pitfalls.write_text("# Staged Pitfalls\n- Rule 1\n", encoding="utf-8")

            # 1. Env fallback works when repo has no committed .agents/coordinator/ directory
            with mock.patch.dict(
                os.environ,
                {
                    "COORDINATOR_CONFIG_PATH": str(env_cfg_path),
                    "COORDINATOR_PITFALLS_PATH": str(staged_pitfalls),
                },
                clear=False,
            ):
                os.environ.pop("COORDINATOR_GH_CLI", None)
                buf_env = io.StringIO()
                with redirect_stdout(buf_env):
                    rc_env = self.cli.main(["--repo-dir", str(repo_root), "info", "--json"])
                self.assertEqual(rc_env, 0)
                info_env = json.loads(buf_env.getvalue())
                self.assertEqual(info_env["gh_cli"], "env-gh-cli")
                self.assertEqual(info_env["owner_login"], "env-owner")
                self.assertEqual(info_env["default_reviewers"], ["rev-a", "rev-b"])
                self.assertEqual(info_env["gate_command"], "pytest -q tests/env")
                self.assertEqual(info_env["config_path"], str(env_cfg_path.resolve()))
                self.assertEqual(info_env["pitfalls_path"], str(staged_pitfalls.resolve()))

                # 2. Explicit --config-file overrides COORDINATOR_CONFIG_PATH
                buf_flag = io.StringIO()
                with redirect_stdout(buf_flag):
                    rc_flag = self.cli.main(
                        [
                            "--repo-dir",
                            str(repo_root),
                            "--config-file",
                            str(flag_cfg_path),
                            "info",
                            "--json",
                        ]
                    )
                self.assertEqual(rc_flag, 0)
                info_flag = json.loads(buf_flag.getvalue())
                self.assertEqual(info_flag["gh_cli"], "flag-gh-cli")
                self.assertEqual(info_flag["owner_login"], "flag-owner")
                self.assertEqual(info_flag["default_reviewers"], ["rev-flag"])
                self.assertEqual(info_flag["gate_command"], "pytest -q tests/flag")
                self.assertEqual(info_flag["config_path"], str(flag_cfg_path.resolve()))

            # 3. Missing explicit --config-file fails loudly
            with self.assertRaises(SystemExit):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(repo_root),
                        "--config-file",
                        str(staged_dir / "does-not-exist.json"),
                        "info",
                        "--json",
                    ]
                )


class BacklogAndPrEnrichmentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_coord_cli()

    def test_backlog_classifies_issues_and_locks_without_project_board(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            cfg_dir = root / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "owner_login": "leaddev",
                        "teammate_logins": ["alice"],
                        "nit_collector_issues": {"1": 99},
                    }
                ),
                encoding="utf-8",
            )

            fake_prs = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 50,
                                    "title": "feat: add auth middleware (#10)",
                                    "body": "Closes #10",
                                    "headRefName": "feat/10-auth",
                                    "isDraft": True,
                                    "files": {
                                        "nodes": [
                                            {"path": "src/auth.py"},
                                            {"path": "src/router.py"},
                                        ]
                                    },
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
                        }
                    }
                }
            }
            fake_issues = {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [
                                {
                                    "id": "I_10",
                                    "number": 10,
                                    "title": "Add auth middleware",
                                    "body": "",
                                    "milestone": {"title": "M1"},
                                    "assignees": {"nodes": [{"login": "leaddev"}]},
                                    "labels": {"nodes": [{"name": "area:auth"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_11",
                                    "number": 11,
                                    "title": "Add rate limiter",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": []},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_12",
                                    "number": 12,
                                    "title": "Ready slice with no blockers",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "area:api"}]},
                                    "parent": {"number": 99, "title": "Epic 1"},
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_13",
                                    "number": 13,
                                    "title": "Soft ready stacked on #10",
                                    "body": "## Blocked by\n- #10\n",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": []},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_14",
                                    "number": 14,
                                    "title": "Hard blocked on #12",
                                    "body": "Blocked by: #12",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": []},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_15",
                                    "number": 15,
                                    "title": "Manual IAM provisioning",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "ready-for-human"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_16",
                                    "number": 16,
                                    "title": "Teammate slice",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": [{"login": "alice"}]},
                                    "labels": {"nodes": []},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_99",
                                    "number": 99,
                                    "title": "Epic 1 Nit Collector",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "epic"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                            ],
                        }
                    }
                }
            }

            def fake_gql(query: str, **kwargs):
                if "pullRequests(" in query:
                    return fake_prs
                if "issues(" in query:
                    return fake_issues
                raise AssertionError(f"Unexpected GraphQL query without project_id: {query}")

            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())

            self.assertEqual([r["number"] for r in out["dispatchable_ready"]], [12])
            self.assertEqual([r["number"] for r in out["soft_ready"]], [13])
            self.assertEqual([r["number"] for r in out["in_flight_pr"]], [10, 11])
            self.assertEqual([r["number"] for r in out["blocked"]], [14])
            self.assertEqual([r["number"] for r in out["human_only"]], [15])
            self.assertEqual([r["number"] for r in out["teammate_lane"]], [16])
            self.assertEqual([r["number"] for r in out["epics_and_trackers"]], [99])
            self.assertEqual(out["in_flight_files"]["src/router.py"], [50, 51])
            self.assertEqual(out["in_flight_files"]["src/auth.py"], [50])

    def test_prs_enrichment_settle_bounce_origin_and_human_escape(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            cfg_dir = root / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "ignored_check_names": ["org/policy-gate"],
                        "shared_contract_patterns": ["pyproject.toml", "schema/**"],
                    }
                ),
                encoding="utf-8",
            )

            # PR 101: Ready PR with CI settled > 5m, APPROVED, CLEAN -> READY_TO_MERGE
            # PR 102: Ready PR with Adversarial LGTM on abc1234, then bob requested changes
            # PR 103: Ready PR with CI green only 60s ago -> WAITING_5M_BOT_SETTLE
            oid_101 = "1111111" + ("a" * 33)
            oid_102 = "abc1234" + ("b" * 33)
            oid_103 = "3333333" + ("c" * 33)
            chk_ok = {
                "__typename": "CheckRun",
                "name": "unit-tests",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-11-07T12:01:00Z",
                "completedAt": "2026-11-07T12:02:00Z",
            }
            chk_recent = {
                "__typename": "CheckRun",
                "name": "unit-tests",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-11-07T12:28:30Z",
                "completedAt": "2026-11-07T12:29:00Z",
            }
            ctx_ignored = {
                "__typename": "StatusContext",
                "context": "org/policy-gate",
                "state": "PENDING",
                "createdAt": "2026-11-07T12:02:00Z",
            }
            fake_prs_resp = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 101,
                                    "title": "feat: leaf endpoint (#21)",
                                    "body": "Closes #21",
                                    "url": "https://github.com/acme-org/widget-api/pull/101",
                                    "isDraft": False,
                                    "reviewDecision": "APPROVED",
                                    "mergeStateStatus": "CLEAN",
                                    "baseRefName": "main",
                                    "headRefName": "feat/21-leaf",
                                    "headRefOid": oid_101,
                                    "author": {"login": "leaddev"},
                                    "assignees": {"nodes": [{"login": "leaddev"}]},
                                    "reviewRequests": {"nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": oid_101,
                                                    "committedDate": "2026-11-07T12:00:00Z",
                                                    "statusCheckRollup": {
                                                        "state": "SUCCESS",
                                                        "contexts": {
                                                            "nodes": [chk_ok, ctx_ignored]
                                                        },
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewThreads": {"nodes": []},
                                    "reviews": {
                                        "nodes": [
                                            {
                                                "id": "R_1",
                                                "databaseId": 1,
                                                "state": "APPROVED",
                                                "submittedAt": "2026-11-07T12:10:00Z",
                                                "author": {"login": "alice"},
                                                "commit": {"oid": oid_101},
                                                "body": "LGTM",
                                            }
                                        ]
                                    },
                                    "comments": {
                                        "nodes": [
                                            {
                                                "databaseId": 10,
                                                "author": {"login": "leaddev"},
                                                "createdAt": "2026-11-07T12:05:00Z",
                                                "body": (
                                                    "### Adversarial Review — Round 1"
                                                    " (`1111111`) — LGTM\n\nVerified all checks."
                                                ),
                                            }
                                        ]
                                    },
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "src/leaf.py"}],
                                    },
                                },
                                {
                                    "number": 102,
                                    "title": "feat: schema migration (#22)",
                                    "body": "Closes #22",
                                    "url": "https://github.com/acme-org/widget-api/pull/102",
                                    "isDraft": False,
                                    "reviewDecision": "CHANGES_REQUESTED",
                                    "mergeStateStatus": "BLOCKED",
                                    "baseRefName": "main",
                                    "headRefName": "feat/22-schema",
                                    "headRefOid": oid_102,
                                    "author": {"login": "leaddev"},
                                    "assignees": {"nodes": [{"login": "leaddev"}]},
                                    "reviewRequests": {"nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": oid_102,
                                                    "committedDate": "2026-11-07T12:00:00Z",
                                                    "statusCheckRollup": {
                                                        "state": "SUCCESS",
                                                        "contexts": {"nodes": [chk_ok]},
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewThreads": {"nodes": []},
                                    "reviews": {
                                        "nodes": [
                                            {
                                                "id": "R_2",
                                                "databaseId": 2,
                                                "state": "CHANGES_REQUESTED",
                                                "submittedAt": "2026-11-07T12:20:00Z",
                                                "author": {"login": "bob"},
                                                "commit": {"oid": oid_102},
                                                "body": "Nullable column order breaks reader.",
                                            }
                                        ]
                                    },
                                    "comments": {
                                        "nodes": [
                                            {
                                                "databaseId": 20,
                                                "author": {"login": "leaddev"},
                                                "createdAt": "2026-11-07T11:50:00Z",
                                                "body": (
                                                    "### Adversarial Review — Round 1"
                                                    " (`9999999`) — Changes Needed\n"
                                                    "ORIGIN: WEAK_TESTS\n"
                                                    "**Blocking Issues**\n- B1: add edge test\n"
                                                ),
                                            },
                                            {
                                                "databaseId": 21,
                                                "author": {"login": "leaddev"},
                                                "createdAt": "2026-11-07T12:05:00Z",
                                                "body": (
                                                    "### Adversarial Review — Round 2"
                                                    " (`abc1234`) — LGTM\nAll fixed."
                                                ),
                                            },
                                        ]
                                    },
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [
                                            {"path": "schema/users.sql"},
                                            {"path": "src/shared.py"},
                                        ],
                                    },
                                },
                                {
                                    "number": 103,
                                    "title": "feat: settling PR (#23)",
                                    "body": "Closes #23",
                                    "url": "https://github.com/acme-org/widget-api/pull/103",
                                    "isDraft": False,
                                    "reviewDecision": "APPROVED",
                                    "mergeStateStatus": "CLEAN",
                                    "baseRefName": "main",
                                    "headRefName": "feat/23-settle",
                                    "headRefOid": oid_103,
                                    "author": {"login": "leaddev"},
                                    "assignees": {"nodes": []},
                                    "reviewRequests": {"nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": oid_103,
                                                    "committedDate": "2026-11-07T12:28:00Z",
                                                    "statusCheckRollup": {
                                                        "state": "SUCCESS",
                                                        "contexts": {"nodes": [chk_recent]},
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewThreads": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "src/shared.py"}],
                                    },
                                },
                            ]
                        }
                    }
                }
            }

            fixed_now = self.cli.parse_iso_timestamp("2026-11-07T12:30:00Z")
            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", return_value=fake_prs_resp),
                mock.patch.object(self.cli, "_utc_now", return_value=fixed_now),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(["--repo-dir", str(root), "prs", "--no-fetch", "--json"])
            self.assertEqual(rc, 0)
            prs = {p["number"]: p for p in json.loads(buf.getvalue())}

            self.assertEqual(prs[101]["next_action"], "READY_TO_MERGE")
            self.assertTrue(prs[101]["ci_settled_5m"])
            self.assertTrue(prs[101]["adv_lgtm_on_head"])
            self.assertFalse(prs[101]["touches_shared_contract"])
            self.assertFalse(prs[101]["human_escape"])

            self.assertEqual(prs[102]["next_action"], "CHANGES_REQUESTED_NEEDS_FIX")
            self.assertTrue(prs[102]["touches_shared_contract"])
            self.assertTrue(prs[102]["human_escape"])
            self.assertEqual(prs[102]["human_escape_reviewers"], ["bob"])
            self.assertEqual(prs[102]["adv_bounce_origins"], ["WEAK_TESTS"])
            self.assertEqual(
                prs[102]["overlapping_open_prs"],
                [{"pr": 103, "files": ["src/shared.py"]}],
            )

            self.assertIn("WAITING_5M_BOT_SETTLE", prs[103]["next_action"])
            self.assertEqual(prs[103]["settle_seconds_remaining"], 240)
            self.assertFalse(prs[103]["ci_settled_5m"])

    def test_pure_main_merge_exemption_and_trial_merge_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bare = Path(tmp) / "origin.git"
            work = Path(tmp) / "repo"
            subprocess.run(
                ["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True
            )
            init_git_repo(work, str(bare))

            (work / "a.py").write_text("A = 1\n", encoding="utf-8")
            (work / "b.py").write_text("B = 1\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "-u", "origin", "main"],
                check=True,
                capture_output=True,
            )

            # Create feature branch touching only a.py
            subprocess.run(
                ["git", "-C", str(work), "checkout", "-b", "feat/1-a"],
                check=True,
                capture_output=True,
            )
            (work / "a.py").write_text("A = 2\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "commit", "-am", "feat a"], check=True, capture_output=True
            )
            adv_oid = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            # Advance main on disjoint file b.py
            subprocess.run(
                ["git", "-C", str(work), "checkout", "main"], check=True, capture_output=True
            )
            (work / "b.py").write_text("B = 2\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "commit", "-am", "main b"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "origin", "main"], check=True, capture_output=True
            )

            # Disjoint advancement on main -> needs_trial_merge_gate should be False!
            rel_before = self.cli.inspect_main_relation(
                work,
                adv_oid,
                ["a.py"],
                False,
                base_branch="main",
                shared_patterns=["pyproject.toml"],
            )
            self.assertFalse(rel_before["contains_origin_main"])
            self.assertFalse(rel_before["needs_trial_merge_gate"])

            # Merge origin/main cleanly into feat/1-a -> pure_main_merge_since_adv_lgtm is True
            subprocess.run(
                ["git", "-C", str(work), "checkout", "feat/1-a"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(work), "merge", "--no-edit", "origin/main"],
                check=True,
                capture_output=True,
            )
            merged_head = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            self.assertTrue(
                self.cli.is_pure_main_merge_since_adv_lgtm(
                    work,
                    adv_oid[:7],
                    merged_head,
                    ["a.py"],
                    base_branch="main",
                )
            )


class WorktreeVerifyNitAndBoardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_coord_cli()

    def test_worktrees_create_zdiff3_rerere_and_prune_merged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bare = Path(tmp) / "origin.git"
            work = Path(tmp) / "widget-api"
            subprocess.run(
                ["git", "init", "--bare", "-b", "main", str(bare)],
                check=True,
                capture_output=True,
            )
            init_git_repo(work, str(bare))
            (work / "app.py").write_text("X = 1\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "add", "."],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "initial"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "-u", "origin", "main"],
                check=True,
                capture_output=True,
            )

            # Create worktree for issue #42
            create_buf = io.StringIO()
            with redirect_stdout(create_buf):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "worktrees",
                        "--create",
                        "42",
                        "auth-guard",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            created = json.loads(create_buf.getvalue())
            wt_path = Path(created["path"])
            self.assertTrue(wt_path.is_dir())
            self.assertEqual(created["branch"], "feat/42-auth-guard")

            # Verify zdiff3 and rerere git settings were configured automatically
            zdiff = subprocess.run(
                ["git", "-C", str(wt_path), "config", "--get", "merge.conflictStyle"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            rerere = subprocess.run(
                ["git", "-C", str(wt_path), "config", "--get", "rerere.enabled"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            self.assertEqual(zdiff, "zdiff3")
            self.assertEqual(rerere, "true")

            # Create a second worktree #43 with an unmerged commit -> should be HOLD_UNMERGED
            buf_43 = io.StringIO()
            with redirect_stdout(buf_43):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "worktrees",
                        "--create",
                        "43",
                        "unmerged",
                        "--json",
                    ]
                )
            wt_43 = Path(json.loads(buf_43.getvalue())["path"])
            (wt_43 / "unmerged.py").write_text("U = 1\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(wt_43), "add", "."],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(wt_43), "commit", "-m", "wip"],
                check=True,
                capture_output=True,
            )

            # wt_path (#42) is at origin/main -> SAFE_TO_REMOVE; wt_43 -> HOLD_UNMERGED
            prune_buf = io.StringIO()
            with redirect_stdout(prune_buf):
                rc_prune = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "worktrees",
                        "--skip-sizes",
                        "--offline",
                        "--prune-merged",
                        "--json",
                    ]
                )
            self.assertEqual(rc_prune, 0)
            audit = json.loads(prune_buf.getvalue())
            by_branch = {item["branch"]: item for item in audit}
            self.assertEqual(by_branch["feat/42-auth-guard"]["verdict"], "SAFE_TO_REMOVE")
            self.assertEqual(by_branch["feat/42-auth-guard"]["classification"], "SAFE_TO_REMOVE")
            self.assertEqual(by_branch["feat/43-unmerged"]["verdict"], "HOLD_UNMERGED")
            self.assertFalse(wt_path.exists())
            self.assertTrue(wt_43.exists())

    def test_verify_gate_catches_drift_locks_test_deletion_and_fast_track(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "")
            (work / "src").mkdir()
            (work / "tests").mkdir()
            (work / "docs").mkdir()
            (work / "src" / "allowed.py").write_text("X = 1\n", encoding="utf-8")
            (work / "src" / "other.py").write_text("Y = 1\n", encoding="utf-8")
            (work / "src" / "locked.py").write_text("L = 1\n", encoding="utf-8")
            (work / "tests" / "test_allowed.py").write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_ok(self):\n"
                "        self.assertEqual(1, 1)\n",
                encoding="utf-8",
            )
            (work / "docs" / "guide.md").write_text("# Guide\n", encoding="utf-8")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -m unittest discover -s tests"}),
                encoding="utf-8",
            )
            subprocess.run(
                ["git", "-C", str(work), "add", "."],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "baseline"],
                check=True,
                capture_output=True,
            )

            # 1. Docs-only branch -> fast_track_eligible=True and gate passes
            subprocess.run(
                ["git", "-C", str(work), "checkout", "-b", "docs/50-guide"],
                check=True,
                capture_output=True,
            )
            (work / "docs" / "guide.md").write_text("# Updated Guide\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "commit", "-am", "docs update"],
                check=True,
                capture_output=True,
            )
            buf1 = io.StringIO()
            with redirect_stdout(buf1):
                rc1 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "50",
                        "--base",
                        "main",
                        "--json",
                    ]
                )
            self.assertEqual(rc1, 0)
            res1 = json.loads(buf1.getvalue())
            self.assertTrue(res1["passed"])
            self.assertTrue(res1["fast_track_eligible"])

            # 2. Branch with unassigned edit, locked edit, and deleted baseline test -> fails
            subprocess.run(
                ["git", "-C", str(work), "checkout", "-b", "feat/51-drift", "main"],
                check=True,
                capture_output=True,
            )
            (work / "src" / "allowed.py").write_text("X = 2\n", encoding="utf-8")
            (work / "src" / "other.py").write_text("Y = 2\n", encoding="utf-8")
            (work / "src" / "locked.py").write_text("L = 2\n", encoding="utf-8")
            (work / "tests" / "test_allowed.py").unlink()
            subprocess.run(
                ["git", "-C", str(work), "add", "-A"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "bad changes"],
                check=True,
                capture_output=True,
            )

            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                rc2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "51",
                        "--base",
                        "main",
                        "--assigned-files",
                        "src/allowed.py",
                        "--locked-files",
                        "src/locked.py",
                        "--skip-command",
                        "--json",
                    ]
                )
            self.assertEqual(rc2, 1)
            res2 = json.loads(buf2.getvalue())
            self.assertFalse(res2["passed"])
            self.assertIn("src/other.py", res2["assigned_file_drift"])
            self.assertIn("src/locked.py", res2["locked_file_collisions"])
            self.assertEqual(res2["deleted_test_files"], ["tests/test_allowed.py"])

    def test_append_nits_local_fallback_and_github_collector(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")

            # Without collector issue -> writes idempotently to .agents/coordinator/nit-backlog.md
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "append-nits",
                        "--issue",
                        "12",
                        "--pr",
                        "88",
                        "--nit",
                        "src/api.py: extract timeout constant",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            local_file = work / ".agents" / "coordinator" / "nit-backlog.md"
            self.assertTrue(local_file.is_file())
            self.assertIn(
                "- [ ] PR #88 (Issue #12): src/api.py: extract timeout constant",
                local_file.read_text(encoding="utf-8"),
            )

            # Duplicate nit is skipped cleanly
            buf_dup = io.StringIO()
            with redirect_stdout(buf_dup):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "append-nits",
                        "--issue",
                        "12",
                        "--pr",
                        "88",
                        "--nit",
                        "src/api.py: extract timeout constant",
                        "--json",
                    ]
                )
            self.assertEqual(json.loads(buf_dup.getvalue())["added"], [])

            # Configured GitHub collector issue branch uses gh issue view/edit
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True, exist_ok=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"nit_collector_issues": {"e4": 132, "default": 98}}),
                encoding="utf-8",
            )
            gh_calls: list[list[str]] = []

            def fake_run_gh_cli(gh_cli: str, args_list: list[str], *, check: bool = True) -> str:
                gh_calls.append([gh_cli, *args_list])
                if args_list[:2] == ["issue", "view"]:
                    return json.dumps({"body": "# Epic 4 Nits\n- [ ] existing nit"})
                return ""

            buf_gh = io.StringIO()
            with (
                mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_run_gh_cli),
                redirect_stdout(buf_gh),
            ):
                rc_gh = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "append-nits",
                        "--epic",
                        "e4",
                        "--issue",
                        "12",
                        "--pr",
                        "88",
                        "--nit",
                        "src/auth.py: tighten docstring",
                        "--json",
                    ]
                )
            self.assertEqual(rc_gh, 0)
            res_gh = json.loads(buf_gh.getvalue())
            self.assertEqual(res_gh["target"], "issue:#132")
            self.assertEqual(
                res_gh["added"], ["- [ ] PR #88 (Issue #12): src/auth.py: tighten docstring"]
            )
            self.assertEqual(len(gh_calls), 2)
            self.assertEqual(gh_calls[0][1:4], ["issue", "view", "132"])
            self.assertEqual(gh_calls[1][1:4], ["issue", "edit", "132"])

    def test_sync_board_set_status_and_resolve_thread(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True, exist_ok=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"project_id": "PVT_proj1"}),
                encoding="utf-8",
            )

            board_map = (
                "PVTF_status",
                {
                    "Ready": "OPT_ready",
                    "In progress": "OPT_ip",
                    "In review": "OPT_ir",
                    "Blocked": "OPT_blk",
                    "Done": "OPT_done",
                },
                {
                    10: {
                        "item_id": "PVTI_10",
                        "status": "In progress",
                        "content": {
                            "number": 10,
                            "title": "Feat 10",
                            "state": "OPEN",
                            "body": "",
                            "blockedBy": {"nodes": []},
                            "closedByPullRequestsReferences": {"nodes": []},
                        },
                    }
                },
            )
            gql_calls: list[str] = []

            def fake_gql(query: str, **kwargs):
                gql_calls.append(query)
                if "pullRequests(" in query:
                    return {
                        "data": {
                            "repository": {
                                "pullRequests": {
                                    "nodes": [
                                        {
                                            "number": 90,
                                            "title": "feat: close 10",
                                            "body": "Closes #10",
                                            "headRefName": "feat/10-ready",
                                            "isDraft": False,
                                        }
                                    ]
                                }
                            }
                        }
                    }
                if "updateProjectV2ItemFieldValue" in query:
                    return {
                        "data": {
                            "updateProjectV2ItemFieldValue": {"projectV2Item": {"id": "PVTI_10"}}
                        }
                    }
                if "resolveReviewThread" in query:
                    return {
                        "data": {
                            "resolveReviewThread": {
                                "thread": {"id": kwargs["t"], "isResolved": True}
                            }
                        }
                    }
                raise AssertionError(f"Unexpected gql: {query}")

            sync_buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "fetch_board_map", return_value=board_map),
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                redirect_stdout(sync_buf),
            ):
                rc_sync = self.cli.main(["--repo-dir", str(work), "sync-board", "--apply"])
                rc_set = self.cli.main(["--repo-dir", str(work), "set-status", "10", "Done"])
                rc_res = self.cli.main(["--repo-dir", str(work), "resolve-thread", "PRRT_abc123"])

            self.assertEqual((rc_sync, rc_set, rc_res), (0, 0, 0))
            self.assertIn("#10", sync_buf.getvalue())
            self.assertIn("In review", sync_buf.getvalue())
            self.assertIn("Thread PRRT_abc123 isResolved=True", sync_buf.getvalue())

    def test_local_board_fallback_post_and_read_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            init_git_repo(work, "")

            b1 = io.StringIO()
            with redirect_stdout(b1):
                rc1 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "board",
                        "--post",
                        "--author",
                        "coordinator",
                        "--issue",
                        "19",
                        "--message",
                        "@dev-19 PLAN_APPROVED for AC1..AC3",
                        "--json",
                    ]
                )
            self.assertEqual(rc1, 0)
            msg1 = json.loads(b1.getvalue())
            self.assertEqual(msg1["seq"], 1)
            self.assertEqual(msg1["mentions"], ["dev-19"])
            self.assertIn("[#19]", msg1["text"])

            b2 = io.StringIO()
            with redirect_stdout(b2):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "board",
                        "--post",
                        "--author",
                        "dev-20",
                        "--issue",
                        "20",
                        "--message",
                        "@coordinator RED_TESTS_READY",
                        "--json",
                    ]
                )

            read_buf = io.StringIO()
            with redirect_stdout(read_buf):
                rc_read = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "board",
                        "--read",
                        "--since",
                        "1",
                        "--mentions",
                        "coordinator",
                        "--json",
                    ]
                )
            self.assertEqual(rc_read, 0)
            rows = json.loads(read_buf.getvalue())
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["seq"], 2)
            self.assertEqual(rows[0]["agent"], "dev-20")

    def test_transition_command_validates_schema_increments_seq_and_supports_dual_post(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            init_git_repo(work, "")

            expected_events = {
                "PLAN_APPROVED",
                "FAST_TRACK_APPROVED",
                "RED_TESTS_READY",
                "TESTS_CHANGES_NEEDED",
                "TESTS_APPROVED",
                "DRAFT_PR_OPEN",
                "ADV_CHANGES_NEEDED",
                "ADV_REVIEW_CLEAN",
                "TAKEOVER",
                "BOUNCE",
                "REREVIEW_NEEDED",
                "BOUNCE_FIXED",
                "LOOP_CAP_REACHED",
                "REVIEW_CONFLICT",
                "LOOP_RESOLVED",
                "MERGED",
            }
            self.assertEqual(set(self.cli.TRANSITION_EVENTS), expected_events)

            # 1. Direct `transition` writes schema-validated JSONL record with monotonic seq
            out1 = io.StringIO()
            with redirect_stdout(out1):
                rc1 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "transition",
                        "--issue",
                        "207",
                        "--pr",
                        "270",
                        "--event",
                        "TAKEOVER",
                        "--head",
                        "547f126",
                        "--agent",
                        "coordinator",
                        "--reason",
                        "Ready for 5m bot settle",
                        "--json",
                    ]
                )
            self.assertEqual(rc1, 0)
            rec1 = json.loads(out1.getvalue())
            self.assertEqual(rec1["seq"], 1)
            self.assertEqual(rec1["issue"], 207)
            self.assertEqual(rec1["pr"], 270)
            self.assertEqual(rec1["event"], "TAKEOVER")
            self.assertEqual(rec1["head_oid"], "547f126")
            self.assertEqual(rec1["agent"], "coordinator")
            self.assertEqual(rec1["reason"], "Ready for 5m bot settle")
            self.assertTrue(rec1["ts"].endswith("Z"))

            # 2. `transition --post` writes both transitions.jsonl and board.jsonl atomically
            out2 = io.StringIO()
            with redirect_stdout(out2):
                rc2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "transition",
                        "--issue",
                        "207",
                        "--pr",
                        "270",
                        "--event",
                        "BOUNCE",
                        "--head",
                        "547f126",
                        "--agent",
                        "pr-mgr",
                        "--origin",
                        "WEAK_TESTS",
                        "--reason",
                        "Missing replay assertion",
                        "--post",
                        "--json",
                    ]
                )
            self.assertEqual(rc2, 0)
            rec2 = json.loads(out2.getvalue())
            self.assertEqual(rec2["seq"], 2)
            self.assertEqual(rec2["event"], "BOUNCE")
            self.assertEqual(rec2["origin"], "WEAK_TESTS")

            # 3. `board post --event` (and `board --post --event`) also records typed transition
            out3 = io.StringIO()
            with redirect_stdout(out3):
                rc3 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "board",
                        "post",
                        "--author",
                        "pr-mgr",
                        "--issue",
                        "207",
                        "--pr",
                        "270",
                        "--event",
                        "MERGED",
                        "--head",
                        "9988776",
                        "--message",
                        "@coordinator MERGED PR #270 (#207)",
                        "--json",
                    ]
                )
            self.assertEqual(rc3, 0)
            msg3 = json.loads(out3.getvalue())
            self.assertEqual(msg3["seq"], 2)
            self.assertEqual(msg3["transition"]["seq"], 3)
            self.assertEqual(msg3["transition"]["event"], "MERGED")
            self.assertEqual(msg3["transition"]["pr"], 270)

            transitions_path = work / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
            tr_rows = [
                json.loads(ln)
                for ln in transitions_path.read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertEqual([r["seq"] for r in tr_rows], [1, 2, 3])
            self.assertEqual([r["event"] for r in tr_rows], ["TAKEOVER", "BOUNCE", "MERGED"])

            # 4. Invalid event name is rejected cleanly
            with self.assertRaises(SystemExit):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "transition",
                        "--issue",
                        "207",
                        "--event",
                        "NOT_A_REAL_EVENT",
                    ]
                )


class Phase36FlywheelAndUpNextTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_coord_cli()

    def test_record_escape_noop_and_deduplicated_capture_plus_mark_distilled(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "widget-api"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            (work / "src").mkdir(parents=True)
            (work / "src" / "webhook.py").write_text("V = 1\n", encoding="utf-8")
            (work / "src" / "untouched.py").write_text("U = 1\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "add", "."],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "adv lgtm commit"],
                check=True,
                capture_output=True,
            )
            adv_oid = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            (work / "src" / "webhook.py").write_text("V = 2\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(work), "commit", "-am", "fix human review escape"],
                check=True,
                capture_output=True,
            )
            merged_oid = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            # Case 1: Clean PR with no human escape -> idempotent no-op exit 0, no JSONL created
            clean_pr_node = {
                "number": 101,
                "title": "feat: clean slice (#41)",
                "body": "Closes #41",
                "state": "MERGED",
                "merged": True,
                "headRefName": "feat/41-clean",
                "headRefOid": adv_oid,
                "author": {"login": "leaddev"},
                "comments": {
                    "nodes": [
                        {
                            "author": {"login": "leaddev"},
                            "body": (
                                "### Adversarial Review (adv-rev-41)\n"
                                f"Commit: `{adv_oid[:7]}`\nLGTM"
                            ),
                            "createdAt": "2026-11-07T10:00:00Z",
                        }
                    ]
                },
                "reviews": {
                    "nodes": [
                        {
                            "author": {"login": "reviewer-a"},
                            "state": "APPROVED",
                            "body": "Looks good!",
                            "submittedAt": "2026-11-07T10:15:00Z",
                            "commit": {"oid": adv_oid},
                        }
                    ]
                },
                "reviewThreads": {"nodes": []},
                "files": {"nodes": [{"path": "src/webhook.py"}]},
            }

            def fake_gql_clean(query: str, **kwargs):
                return {"data": {"repository": {"pullRequest": clean_pr_node}}}

            buf_noop = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_clean),
                redirect_stdout(buf_noop),
            ):
                rc_noop = self.cli.main(
                    ["--repo-dir", str(work), "record-escape", "--pr", "101", "--json"]
                )
            self.assertEqual(rc_noop, 0)
            res_noop = json.loads(buf_noop.getvalue())
            self.assertFalse(res_noop["recorded"])
            self.assertEqual(res_noop["reason"], "no_human_escape")
            escapes_path = work / ".agents" / "coordinator" / "runtime" / "human_escapes.jsonl"
            self.assertFalse(escapes_path.exists())

            # Case 2: Human review escape after Adversarial LGTM -> captured & deduplicated
            escape_pr_node = {
                "number": 102,
                "title": "feat: webhook replay guard (#42)",
                "body": "Closes #42",
                "state": "MERGED",
                "merged": True,
                "headRefName": "feat/42-replay",
                "headRefOid": merged_oid,
                "author": {"login": "leaddev"},
                "comments": {
                    "nodes": [
                        {
                            "author": {"login": "leaddev"},
                            "body": (
                                "### Adversarial Review (adv-rev-42)\n"
                                f"Commit: `{adv_oid[:7]}`\nLGTM"
                            ),
                            "createdAt": "2026-11-07T11:00:00Z",
                        },
                        {
                            "author": {"login": "leaddev"},
                            "body": (
                                "### Adversarial Review (adv-rev-42)\n"
                                f"Commit: `{merged_oid[:7]}`\nLGTM"
                            ),
                            "createdAt": "2026-11-07T11:45:00Z",
                        },
                    ]
                },
                "reviews": {
                    "nodes": [
                        {
                            "author": {"login": "alice"},
                            "state": "CHANGES_REQUESTED",
                            "body": "Replay window check skips negative clock-skew timestamps.",
                            "submittedAt": "2026-11-07T11:20:00Z",
                            "commit": {"oid": adv_oid},
                        },
                        {
                            "author": {"login": "alice"},
                            "state": "APPROVED",
                            "body": "Thanks for fixing!",
                            "submittedAt": "2026-11-07T11:55:00Z",
                            "commit": {"oid": merged_oid},
                        },
                    ]
                },
                "reviewThreads": {
                    "nodes": [
                        {
                            "id": "PRRT_1",
                            "isResolved": True,
                            "isOutdated": False,
                            "comments": {
                                "nodes": [
                                    {
                                        "author": {"login": "alice"},
                                        "body": "Reject `now - ts < -30` as future skew here.",
                                        "path": "src/webhook.py",
                                        "line": 48,
                                        "createdAt": "2026-11-07T11:19:30Z",
                                    }
                                ]
                            },
                        }
                    ]
                },
                "files": {
                    "nodes": [
                        {"path": "src/webhook.py"},
                        {"path": "src/untouched.py"},
                    ]
                },
            }

            def fake_gql_escape(query: str, **kwargs):
                if "pullRequest(" in query:
                    return {"data": {"repository": {"pullRequest": escape_pr_node}}}
                if "issue(" in query:
                    return {
                        "data": {
                            "repository": {
                                "issue": {
                                    "number": 42,
                                    "labels": {"nodes": [{"name": "area:webhooks"}]},
                                }
                            }
                        }
                    }
                raise AssertionError(f"Unexpected GraphQL query: {query}")

            buf_rec1 = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_escape),
                redirect_stdout(buf_rec1),
            ):
                rc_rec1 = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "record-escape",
                        "--pr",
                        "102",
                        "--dev-model",
                        "claude-sonnet-4-6",
                        "--adv-model",
                        "gemini-2.5-pro",
                        "--json",
                    ]
                )
            self.assertEqual(rc_rec1, 0)
            res_rec1 = json.loads(buf_rec1.getvalue())
            self.assertTrue(res_rec1["recorded"])
            rec = res_rec1["escape"]
            self.assertEqual(rec["repo_slug"], "acme-org/widget-api")
            self.assertEqual(rec["pr"], 102)
            self.assertEqual(rec["issue"], 42)
            self.assertEqual(rec["area"], "area:webhooks")
            self.assertEqual(rec["dev_model"], "claude-sonnet-4-6")
            self.assertEqual(rec["adv_model"], "gemini-2.5-pro")
            self.assertEqual(rec["human_reviewers"], ["alice"])
            self.assertEqual(rec["adv_lgtm_oid"], adv_oid[:7])
            self.assertEqual(rec["merged_head_oid"], merged_oid)
            self.assertEqual(rec["fix_files"], ["src/webhook.py"])
            self.assertFalse(rec["distilled"])
            self.assertTrue(
                any(c.get("path") == "src/webhook.py" for c in rec["reviewer_comments"])
            )

            # Re-running record-escape on the same (repo_slug, pr) deduplicates in-place
            buf_rec2 = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_escape),
                redirect_stdout(buf_rec2),
            ):
                rc_rec2 = self.cli.main(
                    ["--repo-dir", str(work), "record-escape", "--pr", "102", "--json"]
                )
            self.assertEqual(rc_rec2, 0)
            lines = [
                json.loads(ln)
                for ln in escapes_path.read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertEqual(len(lines), 1)
            # Preserves earlier non-empty dev_model / adv_model when omitted on retry
            self.assertEqual(lines[0]["dev_model"], "claude-sonnet-4-6")

            # List --undistilled and then --mark-distilled 102
            buf_list = io.StringIO()
            with redirect_stdout(buf_list):
                rc_list = self.cli.main(
                    ["--repo-dir", str(work), "escapes", "--undistilled", "--json"]
                )
            self.assertEqual(rc_list, 0)
            undistilled = json.loads(buf_list.getvalue())
            self.assertEqual(len(undistilled), 1)
            self.assertEqual(undistilled[0]["pr"], 102)

            buf_mark = io.StringIO()
            with redirect_stdout(buf_mark):
                rc_mark = self.cli.main(
                    ["--repo-dir", str(work), "escapes", "--mark-distilled", "102", "--json"]
                )
            self.assertEqual(rc_mark, 0)
            marked = json.loads(buf_mark.getvalue())
            self.assertTrue(marked["updated"])
            self.assertTrue(marked["escape"]["distilled"])

            buf_after = io.StringIO()
            with redirect_stdout(buf_after):
                self.cli.main(["--repo-dir", str(work), "escapes", "--undistilled", "--json"])
            self.assertEqual(json.loads(buf_after.getvalue()), [])

    def test_pitfalls_filters_by_area_tags_headings_and_issue_labels(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "widget-api"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            sample_md = (
                "# Review Pitfalls\n\n"
                "## Secrets, Scrubbing & `gitleaks` [area:global]\n"
                "- Never place high-entropy hex strings in unit tests.\n\n"
                "## Warehouse DDL & Views [area:warehouse]\n"
                "- Append nullable columns at the end of DDL files.\n\n"
                "## Control Plane & CLI Args\n"
                "- Validate retry flags before enqueueing tasks.\n\n"
                "## area:webhooks\n"
                "- Reject expired replay timestamps.\n\n"
                "## Worktrees, Venvs & Cleanup [area:global]\n"
                "- Prune merged worktrees promptly.\n"
                "- [area:dashboard] Run Vitest inside `dashboard/frontend/`.\n"
                "- [area:infra] Set `notification_channels` conditionally.\n"
            )
            (cfg_dir / "review-pitfalls.md").write_text(sample_md, encoding="utf-8")

            # 1. Explicit --area area:warehouse includes global sections + warehouse section,
            #    and excludes control-plane, webhooks, and dashboard/infra bullet overrides!
            buf_wh = io.StringIO()
            with redirect_stdout(buf_wh):
                rc_wh = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "pitfalls",
                        "--area",
                        "area:warehouse",
                        "--json",
                    ]
                )
            self.assertEqual(rc_wh, 0)
            res_wh = json.loads(buf_wh.getvalue())
            md_wh = res_wh["markdown"]
            self.assertIn("Secrets, Scrubbing", md_wh)
            self.assertIn("Warehouse DDL & Views", md_wh)
            self.assertIn("Prune merged worktrees promptly.", md_wh)
            self.assertNotIn("Control Plane & CLI Args", md_wh)
            self.assertNotIn("Reject expired replay timestamps.", md_wh)
            self.assertNotIn("Run Vitest inside", md_wh)
            self.assertNotIn("notification_channels", md_wh)

            # 2. Heading slug token match without explicit tag (`area:control-plane` -> heading)
            buf_cp = io.StringIO()
            with redirect_stdout(buf_cp):
                self.cli.main(
                    ["--repo-dir", str(work), "pitfalls", "--area", "area:control-plane", "--json"]
                )
            md_cp = json.loads(buf_cp.getvalue())["markdown"]
            self.assertIn("Control Plane & CLI Args", md_cp)
            self.assertNotIn("Warehouse DDL & Views", md_cp)

            # 3. Auto-fetch issue labels via --issue 77 (`area:dashboard` + `area:webhooks`)
            def fake_gql_issue(query: str, **kwargs):
                return {
                    "data": {
                        "repository": {
                            "issue": {
                                "number": 77,
                                "labels": {
                                    "nodes": [
                                        {"name": "area:dashboard"},
                                        {"name": "area:webhooks"},
                                        {"name": "p1"},
                                    ]
                                },
                            }
                        }
                    }
                }

            buf_iss = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_issue),
                redirect_stdout(buf_iss),
            ):
                rc_iss = self.cli.main(
                    ["--repo-dir", str(work), "pitfalls", "--issue", "77", "--json"]
                )
            self.assertEqual(rc_iss, 0)
            res_iss = json.loads(buf_iss.getvalue())
            self.assertEqual(sorted(res_iss["areas"]), ["area:dashboard", "area:webhooks"])
            self.assertIn("Reject expired replay timestamps.", res_iss["markdown"])
            self.assertIn("Run Vitest inside", res_iss["markdown"])
            self.assertNotIn("notification_channels", res_iss["markdown"])

            # 4. Offline / error fallback on --issue returns full markdown safely
            buf_off = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=RuntimeError("network offline")),
                redirect_stdout(buf_off),
            ):
                rc_off = self.cli.main(
                    ["--repo-dir", str(work), "pitfalls", "--issue", "77", "--json"]
                )
            self.assertEqual(rc_off, 0)
            res_off = json.loads(buf_off.getvalue())
            self.assertIn("Warehouse DDL & Views", res_off["markdown"])
            self.assertIn("notification_channels", res_off["markdown"])

    def test_backlog_enriches_mentioned_locked_files_and_blocker_open_prs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")

            fake_prs = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 60,
                                    "title": "feat: add auth middleware (#10)",
                                    "body": "Closes #10",
                                    "headRefName": "feat/10-auth",
                                    "isDraft": False,
                                    "files": {
                                        "nodes": [
                                            {"path": "src/auth/middleware.py"},
                                            {"path": "src/router.py"},
                                        ]
                                    },
                                }
                            ]
                        }
                    }
                }
            }
            fake_issues = {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [
                                {
                                    "id": "I_10",
                                    "number": 10,
                                    "title": "Add auth middleware",
                                    "body": "",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "area:auth"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_21",
                                    "number": 21,
                                    "title": "Disjoint leaf validator",
                                    "body": (
                                        "Touch `src/validators/iso_currency.py` "
                                        "and `tests/test_iso.py`."
                                    ),
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "area:billing"}]},
                                    "parent": {"number": 100, "title": "Epic Billing"},
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_22",
                                    "number": 22,
                                    "title": "Add correlation header in router",
                                    "body": (
                                        "Update `src/router.py` and `auth/middleware.py` "
                                        "to propagate request ID."
                                    ),
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "area:api"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                                {
                                    "id": "I_23",
                                    "number": 23,
                                    "title": "Follow-up audit log stacked on #10",
                                    "body": "Blocked by #10\nExtends `src/auth/middleware.py`.",
                                    "milestone": None,
                                    "assignees": {"nodes": []},
                                    "labels": {"nodes": [{"name": "area:auth"}]},
                                    "parent": None,
                                    "blockedBy": {"nodes": []},
                                },
                            ],
                        }
                    }
                }
            }

            def fake_gql(query: str, **kwargs):
                if "pullRequests(" in query:
                    return fake_prs
                return fake_issues

            buf = io.StringIO()
            with mock.patch.object(self.cli, "gql", side_effect=fake_gql), redirect_stdout(buf):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())

            ready_by_num = {item["number"]: item for item in out["dispatchable_ready"]}
            self.assertEqual(ready_by_num[21]["mentioned_locked_files"], [])
            self.assertEqual(ready_by_num[21]["blocker_open_prs"], [])
            self.assertEqual(
                ready_by_num[22]["mentioned_locked_files"],
                [
                    {"path": "src/auth/middleware.py", "prs": [60]},
                    {"path": "src/router.py", "prs": [60]},
                ],
            )

            soft_by_num = {item["number"]: item for item in out["soft_ready"]}
            self.assertEqual(soft_by_num[23]["blocker_open_prs"], [60])
            self.assertEqual(
                soft_by_num[23]["mentioned_locked_files"],
                [{"path": "src/auth/middleware.py", "prs": [60]}],
            )


class PortabilityAndBacklogAdapterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_coord_cli()

    def test_local_config_override_gitignored_and_zero_settle_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("COORDINATOR_GH_CLI", None)
            os.environ.pop("COORDINATOR_CONFIG_PATH", None)
            os.environ.pop("COORDINATOR_LOCAL_CONFIG_PATH", None)
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root, "https://git.enterprise.example/team/service.git")
            (root / "README.md").write_text("# service\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-m", "init"], check=True)

            rc = self.cli.main(["init", "--repo", str(root)])
            self.assertEqual(rc, 0)

            coord_dir = root / ".agents" / "coordinator"
            # Committed coordinator.json stays portable
            (coord_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "gh_cli": "gh",
                        "default_reviewers": ["alice", "bob"],
                        "settle_seconds": 300,
                    }
                ),
                encoding="utf-8",
            )
            # Machine-local coordinator.local.json overrides gh_cli, reviewers, settle, dry_run
            local_cfg = coord_dir / "coordinator.local.json"
            local_cfg.write_text(
                json.dumps(
                    {
                        "gh_cli": "enterprise-gh",
                        "default_reviewers": [],
                        "settle_seconds": 0,
                        "dry_run": True,
                        "auto_merge": False,
                    }
                ),
                encoding="utf-8",
            )

            # coordinator.local.json MUST be gitignored, while coordinator.json stays trackable
            ig_local = subprocess.run(
                ["git", "-C", str(root), "check-ignore", "-q", str(local_cfg)],
                check=False,
            )
            ig_tracked = subprocess.run(
                ["git", "-C", str(root), "check-ignore", "-q", str(coord_dir / "coordinator.json")],
                check=False,
            )
            self.assertEqual(ig_local.returncode, 0)
            self.assertNotEqual(ig_tracked.returncode, 0)

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(self.cli.main(["--repo-dir", str(root), "info", "--json"]), 0)
            info = json.loads(buf.getvalue())
            self.assertEqual(info["gh_cli"], "enterprise-gh")
            self.assertEqual(info["default_reviewers"], [])
            self.assertEqual(info["settle_seconds"], 0)
            self.assertTrue(info["dry_run"])
            self.assertFalse(info["auto_merge"])
            self.assertEqual(info["local_config_path"], str(local_cfg.resolve()))

            # Verify settle_seconds=0 settles immediately and dry_run holds READY_TO_MERGE
            now_iso = "2026-11-09T02:59:55Z"
            head_oid = subprocess.run(
                ["git", "-C", str(root), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            fake_prs = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [
                                {
                                    "number": 11,
                                    "title": "Add endpoint (#1)",
                                    "body": "Closes #1",
                                    "url": "https://git.enterprise.example/team/service/pull/11",
                                    "isDraft": False,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": "APPROVED",
                                    "baseRefName": "main",
                                    "headRefName": "feat/1-endpoint",
                                    "headRefOid": head_oid,
                                    "author": {"login": "dev"},
                                    "reviewRequests": {"nodes": []},
                                    "files": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_oid,
                                                    "committedDate": now_iso,
                                                    "statusCheckRollup": {
                                                        "contexts": {
                                                            "nodes": [
                                                                {
                                                                    "__typename": "CheckRun",
                                                                    "name": "ci",
                                                                    "status": "COMPLETED",
                                                                    "conclusion": "SUCCESS",
                                                                    "completedAt": now_iso,
                                                                }
                                                            ]
                                                        }
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviews": {
                                        "nodes": [
                                            {
                                                "author": {"login": "alice"},
                                                "state": "APPROVED",
                                                "submittedAt": now_iso,
                                                "body": "LGTM",
                                                "commit": {"oid": head_oid},
                                            }
                                        ]
                                    },
                                    "reviewThreads": {"nodes": []},
                                    "comments": {
                                        "nodes": [
                                            {
                                                "author": {"login": "adv"},
                                                "createdAt": now_iso,
                                                "body": (
                                                    "### Adversarial Review — Round 1 "
                                                    f"(`{head_oid[:7]}`) — LGTM"
                                                ),
                                            }
                                        ]
                                    },
                                }
                            ],
                        }
                    }
                }
            }
            prs_buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", return_value=fake_prs),
                redirect_stdout(prs_buf),
            ):
                self.assertEqual(self.cli.main(["--repo-dir", str(root), "prs", "--json"]), 0)
            prs_out = json.loads(prs_buf.getvalue())
            self.assertTrue(prs_out[0]["ci_settled_5m"])
            self.assertEqual(prs_out[0]["settle_seconds_remaining"], 0)
            self.assertEqual(prs_out[0]["next_action"], "DRY_RUN_HOLD")

    def test_backlog_falls_back_gracefully_when_project_scope_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root)
            self.cli.main(["init", "--repo", str(root)])
            (root / ".agents" / "coordinator" / "coordinator.json").write_text(
                json.dumps({"project_id": "PVT_kwDOAA1"}),
                encoding="utf-8",
            )

            def fake_gql(query: str, **kwargs):
                if "ProjectV2" in query:
                    raise RuntimeError(
                        'GraphQL failed: [{"type":"INSUFFICIENT_SCOPES","message":"read:project"}]'
                    )
                if "pullRequests(" in query:
                    return {"data": {"repository": {"pullRequests": {"nodes": []}}}}
                return {
                    "data": {
                        "repository": {
                            "issues": {
                                "pageInfo": {"hasNextPage": False, "endCursor": None},
                                "nodes": [
                                    {
                                        "id": "I_1",
                                        "number": 1,
                                        "title": "Add healthcheck",
                                        "body": "Simple slice.",
                                        "milestone": None,
                                        "assignees": {"nodes": []},
                                        "labels": {"nodes": []},
                                        "parent": None,
                                        "blockedBy": {"nodes": []},
                                    }
                                ],
                            }
                        }
                    }
                }

            buf = io.StringIO()
            with mock.patch.object(self.cli, "gql", side_effect=fake_gql), redirect_stdout(buf):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertEqual([i["number"] for i in out["dispatchable_ready"]], [1])
            self.assertIn("INSUFFICIENT_SCOPES", out.get("board_warning") or "")

    def test_local_markdown_tickets_backlog_and_ticket_subcommand_offline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root)
            (root / "src").mkdir()
            (root / "src" / "schema.py").write_text("v = 1\n", encoding="utf-8")
            (root / ".agents" / "coordinator").mkdir(parents=True)
            (root / ".agents" / "coordinator" / "review-pitfalls.md").write_text(
                "## General\n- Keep deterministic.\n\n"
                "## Area Rules\n- [area:api] Validate payloads.\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-m", "init"], check=True)
            self.cli.main(["init", "--repo", str(root)])

            tickets_dir = root / ".agents" / "coordinator" / "tickets"
            tickets_dir.mkdir(parents=True)
            (tickets_dir / "01-schema.md").write_text(
                "# 01: Create schema table\n\n"
                "**Status:** in-progress\n"
                "**Labels:** area:db\n"
                "**Blocked by:** None (can start immediately)\n\n"
                "- [ ] AC1: Create table\n",
                encoding="utf-8",
            )
            (tickets_dir / "02-api-route.md").write_text(
                "# 02: Expose API route\n\n"
                "**Status:** ready-for-agent\n"
                "**Labels:** area:api\n"
                "**Blocked by:** #1\n\n"
                "Reads `src/schema.py` and adds handler.\n"
                "- [ ] AC1: Return 200 JSON\n",
                encoding="utf-8",
            )
            (tickets_dir / "03-done-slice.md").write_text(
                "# 03: Bootstrap config\n\n**Status:** done\n",
                encoding="utf-8",
            )
            (tickets_dir / "04-unblocked-leaf.md").write_text(
                "# 04: Add CLI flag\n\n"
                "**Status:** ready-for-agent\n"
                "**Blocked by:** #3\n\n"
                "- [ ] AC1: Parse `--verbose`\n",
                encoding="utf-8",
            )

            # Active worktree for #1 editing src/schema.py locks that path offline
            wt_dir = Path(tmp) / "wt-1"
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(root),
                    "worktree",
                    "add",
                    "-b",
                    "feat/1-schema",
                    str(wt_dir),
                    "main",
                ],
                check=True,
                capture_output=True,
            )
            (wt_dir / "src" / "schema.py").write_text("v = 2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(wt_dir), "add", "."], check=True)
            subprocess.run(["git", "-C", str(wt_dir), "commit", "-m", "edit schema"], check=True)

            # Fails if any GitHub CLI call is attempted
            with mock.patch.object(
                self.cli,
                "run_gh_cli",
                side_effect=AssertionError("offline local backlog must not call gh"),
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
                self.assertEqual(rc, 0)
                out = json.loads(buf.getvalue())
                self.assertEqual(out["backlog_source"], "local")
                self.assertEqual([i["number"] for i in out["in_flight_pr"]], [1])
                self.assertEqual([i["number"] for i in out["dispatchable_ready"]], [4])
                self.assertEqual([i["number"] for i in out["soft_ready"]], [2])
                self.assertEqual(
                    out["soft_ready"][0]["mentioned_locked_files"],
                    [{"path": "src/schema.py", "prs": [1]}],
                )

                # Read single ticket + area pitfalls offline, then mark ticket done
                t_buf = io.StringIO()
                with redirect_stdout(t_buf):
                    self.assertEqual(
                        self.cli.main(["--repo-dir", str(root), "ticket", "2", "--json"]), 0
                    )
                t2 = json.loads(t_buf.getvalue())
                self.assertEqual(t2["number"], 2)
                self.assertEqual(t2["title"], "Expose API route")
                self.assertIn("area:api", t2["labels"])

                p_buf = io.StringIO()
                with redirect_stdout(p_buf):
                    self.assertEqual(
                        self.cli.main(
                            ["--repo-dir", str(root), "pitfalls", "--issue", "2", "--json"]
                        ),
                        0,
                    )
                pit = json.loads(p_buf.getvalue())
                self.assertIn("Validate payloads", pit["markdown"])

                done_buf = io.StringIO()
                with redirect_stdout(done_buf):
                    self.assertEqual(
                        self.cli.main(
                            [
                                "--repo-dir",
                                str(root),
                                "ticket",
                                "4",
                                "--set-state",
                                "done",
                                "--json",
                            ]
                        ),
                        0,
                    )
                t4_done = json.loads(done_buf.getvalue())
                self.assertEqual(t4_done["state"], "CLOSED")

                # N1: YAML-frontmatter-only ticket updates frontmatter status without breaking ---
                fm_ticket = tickets_dir / "05-frontmatter-only.md"
                fm_ticket.write_text(
                    "---\n"
                    "number: 5\n"
                    "title: Frontmatter only slice\n"
                    "status: ready-for-agent\n"
                    "---\n\n"
                    "- [ ] AC1: Preserve YAML frontmatter\n",
                    encoding="utf-8",
                )
                fm_buf = io.StringIO()
                with redirect_stdout(fm_buf):
                    self.assertEqual(
                        self.cli.main(
                            [
                                "--repo-dir",
                                str(root),
                                "ticket",
                                "5",
                                "--set-state",
                                "done",
                                "--json",
                            ]
                        ),
                        0,
                    )
                t5_done = json.loads(fm_buf.getvalue())
                self.assertEqual(t5_done["state"], "CLOSED")
                updated_fm_text = fm_ticket.read_text(encoding="utf-8")
                self.assertTrue(updated_fm_text.startswith("---\n"))
                self.assertIn("status: done\n", updated_fm_text)
                self.assertNotIn("**Status:**", updated_fm_text)

    def test_command_backlog_adapter_parses_external_tracker_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root)
            self.cli.main(["init", "--repo", str(root)])

            stub_script = Path(tmp) / "tracker_export.py"
            stub_script.write_text(
                "import json\n"
                "print(json.dumps([\n"
                '  {"number": 101, "title": "Auth token refresh", "body": "Implement refresh.", '
                '"status": "open", "blocked_by": [], "labels": ["area:auth"], '
                '"url": "https://tracker.example.com/browse/ENG-101"},\n'
                '  {"number": 102, "title": "Session revocation", "body": "Revoke tokens.", '
                '"status": "open", "blocked_by": [101], "labels": ["area:auth"], '
                '"url": "https://tracker.example.com/browse/ENG-102"}\n'
                "]))\n",
                encoding="utf-8",
            )
            (root / ".agents" / "coordinator" / "coordinator.json").write_text(
                json.dumps(
                    {
                        "backlog_source": "command",
                        "backlog_command": [sys.executable, str(stub_script)],
                        "delivery_mode": "local_branch",
                    }
                ),
                encoding="utf-8",
            )

            with mock.patch.object(
                self.cli,
                "run_gh_cli",
                side_effect=AssertionError("command backlog must not call gh"),
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    self.assertEqual(
                        self.cli.main(["--repo-dir", str(root), "backlog", "--json"]), 0
                    )
                out = json.loads(buf.getvalue())
                self.assertEqual(out["backlog_source"], "command")
                self.assertEqual([i["number"] for i in out["dispatchable_ready"]], [101])
                self.assertEqual(
                    out["dispatchable_ready"][0]["url"],
                    "https://tracker.example.com/browse/ENG-101",
                )
                self.assertEqual([i["number"] for i in out["blocked"]], [102])

                t_buf = io.StringIO()
                with redirect_stdout(t_buf):
                    self.assertEqual(
                        self.cli.main(["--repo-dir", str(root), "ticket", "101", "--json"]), 0
                    )
                t101 = json.loads(t_buf.getvalue())
                self.assertEqual(t101["url"], "https://tracker.example.com/browse/ENG-101")

    def test_solo_repo_pr_with_empty_default_reviewers_reaches_ready_to_merge(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root)
            (root / "README.md").write_text("# Demo\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "README.md"], check=True)
            subprocess.run(
                ["git", "-C", str(root), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            head_oid = subprocess.run(
                ["git", "-C", str(root), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.cli.main(["init", "--repo", str(root)])
            (root / ".agents" / "coordinator" / "coordinator.json").write_text(
                json.dumps(
                    {
                        "default_reviewers": [],
                        "settle_seconds": 0,
                        "dry_run": False,
                        "auto_merge": True,
                    }
                ),
                encoding="utf-8",
            )

            chk_ok = {
                "__typename": "CheckRun",
                "name": "unit-tests",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-11-09T01:00:00Z",
                "completedAt": "2026-11-09T01:01:00Z",
            }

            def make_pr_node(
                num: int, with_adv_lgtm: bool, review_decision: str | None = None
            ) -> dict:
                comments = (
                    [
                        {
                            "databaseId": 500 + num,
                            "author": {"login": "solo-owner"},
                            "createdAt": "2026-11-09T01:02:00Z",
                            "body": (
                                f"### Adversarial Review — Round 1 (`{head_oid[:7]}`) — LGTM\n\n"
                                "All acceptance criteria verified."
                            ),
                        }
                    ]
                    if with_adv_lgtm
                    else []
                )
                return {
                    "number": num,
                    "title": f"feat: slice #{num}",
                    "body": f"Closes #{num}",
                    "url": f"https://github.com/solo-owner/demo-repo/pull/{num}",
                    "isDraft": False,
                    "reviewDecision": review_decision,
                    "mergeStateStatus": "CLEAN",
                    "baseRefName": "main",
                    "headRefName": f"feat/{num}-slice",
                    "headRefOid": head_oid,
                    "author": {"login": "solo-owner"},
                    "assignees": {"nodes": []},
                    "reviewRequests": {"nodes": []},
                    "commits": {
                        "nodes": [
                            {
                                "commit": {
                                    "oid": head_oid,
                                    "committedDate": "2026-11-09T01:00:00Z",
                                    "statusCheckRollup": {
                                        "state": "SUCCESS",
                                        "contexts": {"nodes": [chk_ok]},
                                    },
                                }
                            }
                        ]
                    },
                    "reviewThreads": {"nodes": []},
                    "reviews": {"nodes": []},
                    "comments": {"nodes": comments},
                    "files": {"pageInfo": {"hasNextPage": False}, "nodes": [{"path": "README.md"}]},
                }

            gql_payload = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                make_pr_node(32, with_adv_lgtm=True, review_decision=None),
                                make_pr_node(33, with_adv_lgtm=False, review_decision=None),
                                make_pr_node(
                                    34, with_adv_lgtm=True, review_decision="REVIEW_REQUIRED"
                                ),
                            ]
                        }
                    }
                }
            }

            with mock.patch.object(self.cli, "gql", return_value=gql_payload):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    self.assertEqual(
                        self.cli.main(["--repo-dir", str(root), "prs", "--no-fetch", "--json"]),
                        0,
                    )
                prs = {p["number"]: p for p in json.loads(buf.getvalue())}
                self.assertEqual(prs[32]["next_action"], "READY_TO_MERGE")
                # Without Gate 4 Adv LGTM, never auto-merge and never ask to assign 0 reviewers
                self.assertEqual(prs[33]["next_action"], "WAITING_HUMAN_REVIEW")
                # Branch protection requiring external approval stays in WAITING_HUMAN_REVIEW
                self.assertEqual(prs[34]["next_action"], "WAITING_HUMAN_REVIEW")

                # Verify team repo with non-empty default_reviewers still requests reviewers
                (root / ".agents" / "coordinator" / "coordinator.json").write_text(
                    json.dumps(
                        {
                            "default_reviewers": ["teammate"],
                            "settle_seconds": 0,
                            "dry_run": False,
                            "auto_merge": True,
                        }
                    ),
                    encoding="utf-8",
                )
                team_buf = io.StringIO()
                with redirect_stdout(team_buf):
                    self.assertEqual(
                        self.cli.main(["--repo-dir", str(root), "prs", "--no-fetch", "--json"]),
                        0,
                    )
                team_prs = {p["number"]: p for p in json.loads(team_buf.getvalue())}
                self.assertEqual(team_prs[32]["next_action"], "NEEDS_REVIEWER_REQUEST")

    def test_nit_backlog_gitignored_in_init_append_nits_and_verify_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root)

            # Simulate an older .gitignore missing nit-backlog.md, then upgrade via init
            coord_dir = root / ".agents" / "coordinator"
            coord_dir.mkdir(parents=True, exist_ok=True)
            coord_gitignore = coord_dir / ".gitignore"
            coord_gitignore.write_text("coordinator.local.json\nruntime/\n", encoding="utf-8")

            self.cli.main(["init", "--repo", str(root)])
            self.assertIn("nit-backlog.md", coord_gitignore.read_text(encoding="utf-8"))

            # Reset .gitignore to legacy content to verify append-nits also self-heals .gitignore
            coord_gitignore.write_text("coordinator.local.json\nruntime/\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(
                ["git", "-C", str(root), "commit", "-m", "chore: add coordinator config"],
                check=True,
                capture_output=True,
            )

            nit_buf = io.StringIO()
            with redirect_stdout(nit_buf):
                self.assertEqual(
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(root),
                            "append-nits",
                            "--issue",
                            "28",
                            "--nit",
                            "Extract helper constant",
                            "--json",
                        ]
                    ),
                    0,
                )
            self.assertTrue((coord_dir / "nit-backlog.md").is_file())
            self.assertIn("nit-backlog.md", coord_gitignore.read_text(encoding="utf-8"))

            # Verify verify-gate ignores untracked nit-backlog.md even when not gitignored
            coord_gitignore.write_text("coordinator.local.json\nruntime/\n", encoding="utf-8")
            (coord_dir / "nit-backlog.md").write_text(
                "# Nits\n- [ ] #28: polish\n", encoding="utf-8"
            )
            (root / "src.py").write_text("x = 1\n", encoding="utf-8")
            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                self.assertEqual(
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(root),
                            "verify-gate",
                            "--issue",
                            "28",
                            "--base",
                            "HEAD",
                            "--assigned-files",
                            "src.py",
                            "--skip-command",
                            "--json",
                        ]
                    ),
                    0,
                )
            vg = json.loads(vg_buf.getvalue())
            self.assertTrue(vg["passed"])
            self.assertEqual(vg["assigned_file_drift"], [])

    def test_models_and_spawn_reviewer_cross_family_and_operator_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            self.cli.main(["init", "--repo", str(root)])

            avail_payload = {
                "response": {
                    "models": {
                        "claude-sonnet-high": {
                            "model": "MODEL_PLACEHOLDER_M101",
                            "disabled": False,
                        },
                        "claude-opus-max": {
                            "model": "MODEL_PLACEHOLDER_M102",
                            "disabled": False,
                        },
                        "gemini-pro-high": {
                            "model": "MODEL_PLACEHOLDER_M201",
                            "disabled": False,
                        },
                        "gemini-flash": {
                            "model": "MODEL_PLACEHOLDER_M202",
                            "disabled": False,
                        },
                        "disabled-model": {
                            "model": "MODEL_PLACEHOLDER_M999",
                            "disabled": True,
                        },
                    },
                    "agentModelSorts": [
                        {
                            "groups": [
                                {
                                    "modelIds": [
                                        "gemini-pro-high",
                                        "claude-sonnet-high",
                                        "claude-opus-max",
                                        "gemini-flash",
                                        "disabled-model",
                                    ]
                                }
                            ]
                        }
                    ],
                }
            }

            def make_cascade_payload(claude_frac: float = 0.82, gemini_frac: float = 0.90) -> dict:
                return {
                    "clientModelConfigs": [
                        {
                            "label": "Claude Sonnet 4.5 (High)",
                            "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M101"},
                            "quotaInfo": {"remainingFraction": claude_frac},
                        },
                        {
                            "label": "Claude Opus 4.6 (Max)",
                            "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M102"},
                            "quotaInfo": {"remainingFraction": claude_frac},
                        },
                        {
                            "label": "Gemini 2.5 Pro (High)",
                            "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M201"},
                            "quotaInfo": {"remainingFraction": gemini_frac},
                        },
                        {
                            "label": "Gemini 2.5 Flash",
                            "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M202"},
                            "quotaInfo": {"remainingFraction": 0.98},
                        },
                    ]
                }

            def fake_ls_rpc_normal(method: str, body: dict | None = None) -> dict | None:
                if method == "GetAvailableModels":
                    return avail_payload
                if method == "GetCascadeModelConfigData":
                    return make_cascade_payload(0.82, 0.90)
                return None

            # 1. Default cross_family_review=True: Gemini dev -> picks Claude Sonnet (High over Max)
            buf1 = io.StringIO()
            with (
                mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_ls_rpc_normal),
                redirect_stdout(buf1),
            ):
                rc1 = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "models",
                        "--dev-model",
                        "gemini-pro-high",
                        "--role",
                        "adv-rev",
                        "--json",
                    ]
                )
            self.assertEqual(rc1, 0)
            m1 = json.loads(buf1.getvalue())
            self.assertTrue(m1["cross_family_review"])
            self.assertFalse(m1["override_active"])
            self.assertFalse(m1["quota_fallback"])
            self.assertEqual(m1["dev_family"], "Gemini")
            self.assertEqual(m1["recommended"]["catalog_id"], "claude-sonnet-high")
            self.assertEqual(m1["recommended"]["vendor_family"], "Claude")

            # 2. Low opposite-family quota (<15%) -> auto-fallback to Gemini Pro with warning
            def fake_ls_rpc_low_claude(method: str, body: dict | None = None) -> dict | None:
                if method == "GetAvailableModels":
                    return avail_payload
                if method == "GetCascadeModelConfigData":
                    return make_cascade_payload(0.08, 0.90)
                return None

            buf2 = io.StringIO()
            with (
                mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_ls_rpc_low_claude),
                redirect_stdout(buf2),
            ):
                rc2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "models",
                        "--dev-model",
                        "gemini-pro-high",
                        "--role",
                        "adv-rev",
                        "--json",
                    ]
                )
            self.assertEqual(rc2, 0)
            m2 = json.loads(buf2.getvalue())
            self.assertTrue(m2["quota_fallback"])
            self.assertEqual(m2["recommended"]["catalog_id"], "gemini-pro-high")

            # 3. Operator override in coordinator.local.json (cross_family_review=False)
            local_cfg = root / ".agents" / "coordinator" / "coordinator.local.json"
            local_cfg.write_text(json.dumps({"cross_family_review": False}), encoding="utf-8")

            buf3 = io.StringIO()
            with (
                mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_ls_rpc_normal),
                redirect_stdout(buf3),
            ):
                rc3 = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "models",
                        "--dev-model",
                        "gemini-pro-high",
                        "--role",
                        "adv-rev",
                        "--json",
                    ]
                )
            self.assertEqual(rc3, 0)
            m3 = json.loads(buf3.getvalue())
            self.assertFalse(m3["cross_family_review"])
            self.assertTrue(m3["override_active"])
            # Gemini has 90% vs Claude 82%, so override picks highest-quota frontier (Gemini)
            self.assertEqual(m3["recommended"]["catalog_id"], "gemini-pro-high")

            # Re-enable cross_family_review and test register-worker + spawn-reviewer via agentapi
            local_cfg.write_text(json.dumps({"cross_family_review": True}), encoding="utf-8")
            reg_buf = io.StringIO()
            with redirect_stdout(reg_buf):
                self.assertEqual(
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(root),
                            "register-worker",
                            "--name",
                            "dev-31",
                            "--model",
                            "gemini-pro-high",
                            "--role",
                            "dev",
                            "--state",
                            "waiting",
                            "--json",
                        ]
                    ),
                    0,
                )

            agentapi_calls: list[list[str]] = []

            def fake_run_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
                agentapi_calls.append(cmd_args)
                stdout = "ERROR: logging before init\n" + json.dumps(
                    {
                        "response": {
                            "newConversation": {
                                "conversationId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                                "prompt": cmd_args[-1],
                            }
                        }
                    }
                )
                return subprocess.CompletedProcess(cmd_args, 0, stdout=stdout, stderr="")

            spawn_buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "_call_ls_rpc", side_effect=fake_ls_rpc_normal),
                mock.patch.object(
                    self.cli, "_resolve_agentapi_bin", return_value="/usr/bin/agentapi"
                ),
                mock.patch.object(self.cli, "_exec_agentapi", side_effect=fake_run_agentapi),
                redirect_stdout(spawn_buf),
            ):
                rc_spawn = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "spawn-reviewer",
                        "--issue",
                        "31",
                        "--pr",
                        "35",
                        "--role",
                        "adv-rev",
                        "--prompt",
                        "Audit PR #35 against AC1..AC3.",
                        "--coordinator-conv",
                        "11111111-2222-3333-4444-555555555555",
                        "--json",
                    ]
                )
            self.assertEqual(rc_spawn, 0)
            sp = json.loads(spawn_buf.getvalue())
            self.assertTrue(sp["dispatched"])
            self.assertEqual(sp["worker_name"], "adv-rev-31")
            self.assertEqual(sp["selected_model"], "claude-sonnet-high")
            self.assertEqual(sp["conversation_id"], "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
            self.assertEqual(len(agentapi_calls), 1)
            self.assertIn("--model=claude-sonnet-high", agentapi_calls[0])
            self.assertIn("send-message", agentapi_calls[0][-1])
            self.assertIn("11111111-2222-3333-4444-555555555555", agentapi_calls[0][-1])

            members_path = root / ".agents" / "coordinator" / "runtime" / "members.json"
            members = json.loads(members_path.read_text(encoding="utf-8"))["members"]
            self.assertEqual(members["dev-31"]["model"], "gemini-pro-high")
            self.assertEqual(members["adv-rev-31"]["model"], "claude-sonnet-high")
            self.assertEqual(
                members["adv-rev-31"]["conversation_id"],
                "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            )

    def test_runtime_archive_compacts_merged_tickets_older_than_retention(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            self.cli.main(["init", "--repo", str(root), "--local-tickets"])

            runtime_dir = root / ".agents" / "coordinator" / "runtime"
            runtime_dir.mkdir(parents=True, exist_ok=True)
            tr_path = runtime_dir / "transitions.jsonl"
            bd_path = runtime_dir / "board.jsonl"

            # Issue #10 merged 30 hours ago -> should move to archive.jsonl
            # Issue #11 merged 2 hours ago -> should stay in active runtime files
            # Issue #12 still in DRAFT_PR_OPEN -> should stay in active runtime files
            tr_rows = [
                {
                    "seq": 1,
                    "ts": "2026-11-07T00:00:00Z",
                    "issue": 10,
                    "pr": 100,
                    "event": "MERGED",
                    "head_oid": "1111111",
                    "agent": "pr-mgr",
                    "reason": "Merged #100",
                },
                {
                    "seq": 2,
                    "ts": "2026-11-08T10:00:00Z",
                    "issue": 12,
                    "pr": 102,
                    "event": "DRAFT_PR_OPEN",
                    "head_oid": "2222222",
                    "agent": "dev-12",
                    "reason": "Draft open",
                },
            ]
            tr_path.write_text(
                "".join(json.dumps(r) + "\n" for r in tr_rows),
                encoding="utf-8",
            )
            bd_rows = [
                {
                    "seq": 1,
                    "time": "2026-11-07 00:00:00 UTC",
                    "agent": "pr-mgr",
                    "kind": "post",
                    "channel": "main",
                    "issue": 10,
                    "mentions": ["coordinator"],
                    "text": "[#10] MERGED PR #100",
                },
                {
                    "seq": 2,
                    "time": "2026-11-08 10:00:00 UTC",
                    "agent": "dev-12",
                    "kind": "post",
                    "channel": "main",
                    "issue": 12,
                    "mentions": ["coordinator"],
                    "text": "[#12] DRAFT_PR_OPEN PR #102",
                },
            ]
            bd_path.write_text(
                "".join(json.dumps(r) + "\n" for r in bd_rows),
                encoding="utf-8",
            )

            fixed_now = self.cli.parse_iso_timestamp("2026-11-08T12:00:00Z")
            assert fixed_now is not None
            tr_buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "_utc_now", return_value=fixed_now),
                redirect_stdout(tr_buf),
            ):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "transition",
                        "--issue",
                        "11",
                        "--pr",
                        "101",
                        "--event",
                        "MERGED",
                        "--post",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)

            remaining_tr = [
                json.loads(ln)
                for ln in tr_path.read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            remaining_issues = {r["issue"] for r in remaining_tr}
            self.assertEqual(remaining_issues, {11, 12})

            remaining_bd = [
                json.loads(ln)
                for ln in bd_path.read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertEqual({r["issue"] for r in remaining_bd}, {11, 12})

            archive_path = runtime_dir / "archive.jsonl"
            self.assertTrue(archive_path.is_file())
            archived = [
                json.loads(ln)
                for ln in archive_path.read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertTrue(any(r.get("issue") == 10 for r in archived))


if __name__ == "__main__":
    unittest.main()
