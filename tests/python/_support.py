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

"""Shared helpers for the coord_cli.py test modules.

Every helper here works inside a caller-supplied temporary folder. Nothing writes to the
current folder or the home folder.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

# Tests build repositories whose `origin` is a made-up address on a public code host. Any
# command under test that fetches would then reach the network, and through the
# developer's git credential helper could start the code host's command-line tool. Allow
# git the local file transport only, in this process and in every child it starts, so a
# fetch from such an address fails at once and touches nothing.
os.environ["GIT_ALLOW_PROTOCOL"] = "file"
os.environ["GIT_TERMINAL_PROMPT"] = "0"


def _keep_the_code_host_tool_off_the_network() -> None:
    """Put a stand-in `gh` that always fails first on PATH for the whole test run.

    Some commands ask the code host a question on their own (`init` asks whether the
    repository is public). A test that needs an answer replaces the function that asks.
    """
    import atexit
    import shutil
    import tempfile

    bin_dir = Path(tempfile.mkdtemp(prefix="coord-test-bin-"))
    atexit.register(shutil.rmtree, bin_dir, ignore_errors=True)
    stand_in = bin_dir / "gh"
    stand_in.write_text("#!/bin/sh\necho 'gh is not available in tests' >&2\nexit 1\n")
    stand_in.chmod(0o755)
    os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"


_keep_the_code_host_tool_off_the_network()

REPO_ROOT = Path(__file__).resolve().parents[2]
COORD_CLI_PATH = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_cli.py"

_CLI_MODULE: Any = None


def load_cli() -> Any:
    """Import coord_cli.py once and share the module between test files."""
    global _CLI_MODULE
    if _CLI_MODULE is None:
        spec = importlib.util.spec_from_file_location("coord_cli_under_test", COORD_CLI_PATH)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules["coord_cli_under_test"] = module
        spec.loader.exec_module(module)
        _CLI_MODULE = module
    return _CLI_MODULE


def git(repo: Path, *args: str, check: bool = True) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if check and proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def commit_file(repo: Path, rel_path: str, content: str, message: str) -> str:
    target = repo / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    git(repo, "add", "--", rel_path)
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD")


def make_repo(
    root: Path,
    *,
    remote_url: str = "https://github.com/acme-org/widget-api.git",
    with_origin_ref: bool = True,
) -> Path:
    """Create a git repo with one commit on main and an origin/main ref pointing at it."""
    root.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(root)], check=True, capture_output=True)
    git(root, "config", "user.email", "dev@example.com")
    git(root, "config", "user.name", "Dev User")
    git(root, "config", "commit.gpgsign", "false")
    if remote_url:
        git(root, "remote", "add", "origin", remote_url)
    commit_file(root, "README.md", "# widget\n", "initial commit")
    if with_origin_ref:
        git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    return root


def set_origin_main(repo: Path, rev: str = "main") -> None:
    git(repo, "update-ref", "refs/remotes/origin/main", rev)


def write_config(repo: Path, **settings: Any) -> None:
    coord_dir = repo / ".agents" / "coordinator"
    coord_dir.mkdir(parents=True, exist_ok=True)
    (coord_dir / "coordinator.json").write_text(json.dumps(settings), encoding="utf-8")


def run_cli(cli: Any, argv: list[str]) -> tuple[int, str, str]:
    """Run the CLI in-process. Returns (exit code, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        try:
            code = cli.main(argv)
        except SystemExit as exc:
            if isinstance(exc.code, int):
                code = exc.code
            elif exc.code is None:
                code = 0
            else:
                err.write(str(exc.code))
                code = 1
    return int(code or 0), out.getvalue(), err.getvalue()


def review_comment(
    body: str,
    *,
    at: str,
    author: str = "leaddev",
    db_id: int = 0,
    author_association: str = "OWNER",
) -> dict:
    return {
        "databaseId": db_id,
        "authorAssociation": author_association,
        "author": {"__typename": "User", "login": author},
        "createdAt": at,
        "body": body,
    }


def check_run(name: str = "ci", conclusion: str = "SUCCESS", status: str = "COMPLETED") -> dict:
    return {
        "__typename": "CheckRun",
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "startedAt": "2026-11-07T11:00:00Z",
        "completedAt": "2026-11-07T11:05:00Z",
    }


def pr_node(
    number: int,
    head_oid: str,
    *,
    is_draft: bool = True,
    base: str = "main",
    branch: str = "",
    title: str = "",
    author: str = "leaddev",
    comments: list[dict] | None = None,
    reviews: list[dict] | None = None,
    threads: list[dict] | None = None,
    contexts: list[dict] | None = None,
    files: list[str] | None = None,
    merge_state: str = "CLEAN",
    committed_at: str = "2026-11-07T11:00:00Z",
    extra: dict | None = None,
) -> dict:
    """A pull request node in the shape the open-PR query returns."""
    node: dict[str, Any] = {
        "number": number,
        "title": title or f"feat: change (#{number})",
        "body": f"Closes #{number}",
        "url": f"https://github.com/acme-org/widget-api/pull/{number}",
        "isDraft": is_draft,
        "isCrossRepository": False,
        "reviewDecision": None,
        "mergeStateStatus": merge_state,
        "baseRefName": base,
        "headRefName": branch or f"feat/{number}-change",
        "headRefOid": head_oid,
        "author": {"__typename": "User", "login": author},
        "labels": {"pageInfo": {"hasNextPage": False}, "nodes": []},
        "closingIssuesReferences": {"pageInfo": {"hasNextPage": False}, "nodes": []},
        "assignees": {"nodes": []},
        "reviewRequests": {"nodes": []},
        "commits": {
            "nodes": [
                {
                    "commit": {
                        "oid": head_oid,
                        "committedDate": committed_at,
                        "statusCheckRollup": {
                            "state": "SUCCESS",
                            "contexts": {"nodes": [check_run()] if contexts is None else contexts},
                        },
                    }
                }
            ]
        },
        "reviewThreads": {"nodes": threads or []},
        "reviews": {"nodes": reviews or []},
        "comments": {"nodes": comments or []},
        "files": {
            "pageInfo": {"hasNextPage": False},
            "nodes": [{"path": p} for p in (files or ["src/app.py"])],
        },
    }
    if extra:
        node.update(extra)
    return node


def enrich_rows(cli: Any, repo: Path, nodes: list[dict], **cfg_overrides: Any) -> list[dict]:
    """Run the same enrichment `prs` and `promote-ready` use, with the fetch replaced."""
    cfg = dict(cli.DEFAULT_CONFIG)
    cfg.update({"settle_seconds": 0, "default_reviewers": []})
    cfg.update(cfg_overrides)
    remote = cli.RemoteRepoInfo(host="github.com", owner="acme-org", name="widget-api")
    with mock.patch.object(cli, "_fetch_open_prs_with_fallback", return_value=(nodes, None)):
        return cli._compute_pr_rows(
            repo,
            cfg,
            remote,
            "gh",
            repo,
            use_cache=False,
            auto_record_ci=False,
        )


def record_gate_pass(repo: Path, head_oid: str, issue: int = 1) -> None:
    runtime = repo / ".agents" / "coordinator" / "runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    row = {"ts": "2026-11-07T11:06:00Z", "issue": issue, "head_oid": head_oid, "passed": True}
    with (runtime / "gate_receipts.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row) + "\n")
