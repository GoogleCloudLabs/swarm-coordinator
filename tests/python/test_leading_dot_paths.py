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

"""Behavioral tests for Issue #116: preserve leading dots on repo paths."""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import REPO_ROOT, commit_file, load_cli, make_repo, run_cli, write_config

sys.dont_write_bytecode = True

LIB_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_lib"


def _github_issue(
    number: int,
    title: str,
    body: str,
    labels: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "number": number,
        "title": title,
        "body": body,
        "state": "open",
        "labels": [{"name": lbl} for lbl in (labels or [])],
        "assignees": [],
        "html_url": f"https://github.com/acme-org/widget-api/issues/{number}",
        "issue_dependencies_summary": {"blocked_by": 0},
    }


def _github_pr(number: int, title: str, branch: str) -> dict[str, Any]:
    return {
        "number": number,
        "title": title,
        "draft": True,
        "head": {"ref": branch, "sha": f"000000000000000{number}"},
        "base": {"ref": "main"},
        "user": {"login": "dev-user", "type": "User"},
        "html_url": f"https://github.com/acme-org/widget-api/pull/{number}",
        "body": "",
    }


def _run_backlog_json(
    cli: Any,
    repo: Path,
    issues: list[dict[str, Any]],
    pulls: list[dict[str, Any]] | None = None,
    pr_files: dict[int, list[str]] | None = None,
) -> dict[str, Any]:
    pull_list = pulls or []
    files_by_pr = pr_files or {}

    def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
        if "/issues?" in endpoint:
            return issues if "page=1" in endpoint or "page=" not in endpoint else []
        if "/pulls?state=open" in endpoint:
            return pull_list
        for pr_num, paths in files_by_pr.items():
            if f"/pulls/{pr_num}/files" in endpoint:
                return [{"filename": p} for p in paths]
        if "check-runs" in endpoint or endpoint.endswith("/status"):
            return {}
        if endpoint == "rate_limit":
            return {"resources": {"graphql": {"limit": 5000, "remaining": 0}}}
        return []

    with (
        mock.patch.object(cli, "gql", side_effect=AssertionError("REST-first")),
        mock.patch.object(cli, "gh_rest_json", side_effect=fake_rest),
    ):
        code, out, err = run_cli(cli, ["--repo-dir", str(repo), "backlog", "--json", "--no-cache"])
    if code != 0:
        raise AssertionError(f"backlog --json failed ({code}): {err or out}")
    return json.loads(out)


class LeadingDotPathsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _scorecard_child_env(self, tmp: str) -> None:
        home = Path(tmp) / "home"
        home.mkdir(exist_ok=True)
        patcher = mock.patch.dict(
            os.environ,
            {
                "HOME": str(home),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_116_ac1_no_lstrip_dot_slash_in_target_modules(self) -> None:
        offenders: list[str] = []
        for rel in ("backlog.py", "risk_band.py", "scorecard_ops.py"):
            path = LIB_DIR / rel
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "lstrip"
                    and node.args
                    and isinstance(node.args[0], ast.Constant)
                    and isinstance(node.args[0].value, str)
                    and "." in node.args[0].value
                    and "/" in node.args[0].value
                ):
                    offenders.append(f"{rel}:{node.lineno}")
        self.assertEqual(offenders, [], f"Found forbidden .lstrip('./') calls: {offenders}")

    def test_116_ac2_classify_overlap_file_returns_reference_for_dot_agents(self) -> None:
        classify = self.cli._classify_overlap_file
        self.assertEqual(classify(".agents/notes.txt"), "reference")
        self.assertEqual(classify("./.agents/notes.txt"), "reference")
        self.assertEqual(classify("/.agents/notes.txt"), "reference")
        # Controls: ordinary code, docs, and ./ or ././ scripts paths keep their classification.
        self.assertEqual(classify("src/notes.py"), "code")
        self.assertEqual(classify("./scripts/check.sh"), "code")
        self.assertEqual(classify("././scripts/check.sh"), "code")
        self.assertEqual(classify("docs/guide.md"), "docs")

        # _infer_shared_code_surface must also exclude .agents/ files via _classify_overlap_file.
        self.assertEqual(
            self.cli._infer_shared_code_surface(
                {}, ["main.py", ".agents/helper.py", "tests/test_main.py"]
            ),
            ["main.py"],
        )

    def test_116_ac2_backlog_json_does_not_bundle_on_dot_agents_paths(self) -> None:
        # Public CLI entrypoint (`backlog --json`): tickets sharing only .agents/notes.txt
        # must NOT treat it as code overlap or bundle on it, while tickets sharing src/shared.py do.
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp) / "repo")
            write_config(repo, shared_contract_patterns=[])
            for i in range(10):
                commit_file(repo, f"src/mod{i}.py", f"VAL = {i}\n", f"add mod{i}")
            commit_file(repo, "src/shared.py", "SHARED = 1\n", "add shared")
            commit_file(repo, ".agents/notes.txt", "note\n", "add agent note")

            issues = [
                _github_issue(
                    11,
                    "Update alpha",
                    "Edit src/mod1.py. See .agents/notes.txt and ./.agents/notes.txt.",
                    ["area:cli"],
                ),
                _github_issue(
                    12,
                    "Update beta",
                    "Edit src/mod2.py. See .agents/notes.txt and ./.agents/notes.txt.",
                    ["area:cli"],
                ),
                _github_issue(13, "Shared one", "Edit src/shared.py.", ["area:billing"]),
                _github_issue(14, "Shared two", "Edit src/shared.py.", ["area:billing"]),
            ]
            out = _run_backlog_json(cli=self.cli, repo=repo, issues=issues)
            ready = {r["number"]: r for r in out["dispatchable_ready"]}

            self.assertIn(".agents/notes.txt", ready[11]["mentioned_files"])
            self.assertNotIn("agents/notes.txt", ready[11]["mentioned_files"])
            self.assertEqual(ready[11]["code_overlap_files"], ["src/mod1.py"])
            self.assertEqual(ready[12]["code_overlap_files"], ["src/mod2.py"])

            bundle_sets = [b["issues"] for b in out["bundle_candidates"]]
            self.assertNotIn([11, 12], bundle_sets)
            self.assertEqual(bundle_sets, [[13, 14]])

    def test_116_ac3_backlog_path_extraction_drops_parent_and_keeps_dots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp) / "repo")
            commit_file(repo, ".gitignore", "*.tmp\n", "add gitignore")
            commit_file(repo, ".github/workflows/ci.yml", "name: ci\n", "add ci")
            commit_file(repo, ".agents/notes.txt", "notes\n", "add notes")
            commit_file(repo, "secrets.env", "FAKE=1\n", "add tracked secrets")
            commit_file(repo, "src/app.py", "x = 1\n", "add app")
            commit_file(repo, "scripts/check.sh", "#!/bin/sh\n", "add check")
            commit_file(repo, ".venv/bin/tool.sh", "#!/bin/sh\n", "add venv tool")

            issues = [
                _github_issue(
                    21,
                    "Harden paths",
                    (
                        "Never touch ../secrets.env, ./../secrets.env, or foo/../secrets.env.\n"
                        "Ignore ., .., ..., ./, ./., and /.\n"
                        "Update .github/workflows/ci.yml. Check .gitignore, ./.agents/notes.txt, "
                        "/src/app.py, ./scripts/check.sh, and ././scripts/verify.sh.\n"
                        "Run `bash ./.venv/bin/tool.sh` and `./scripts/check.sh`."
                    ),
                ),
                _github_issue(
                    22,
                    "Parent lock probe",
                    "Never read ../secrets.env or ./../secrets.env.",
                ),
                _github_issue(
                    23,
                    "Dot dir lock probe",
                    "Edit .github/workflows/ci.yml.",
                ),
            ]
            pulls = [
                _github_pr(201, "Edit secrets", "feat/201-secrets"),
                _github_pr(202, "Edit workflow", "feat/202-ci"),
            ]
            pr_files = {
                201: ["secrets.env"],
                202: [".github/workflows/ci.yml"],
            }
            out = _run_backlog_json(
                cli=self.cli, repo=repo, issues=issues, pulls=pulls, pr_files=pr_files
            )
            self.assertEqual(out["in_flight_files"].get("secrets.env"), [201])
            self.assertEqual(out["in_flight_files"].get(".github/workflows/ci.yml"), [202])
            ready = {r["number"]: r for r in out["dispatchable_ready"]}

            mentioned_21 = ready[21]["mentioned_files"]
            self.assertNotIn("secrets.env", mentioned_21)
            self.assertIn(".github/workflows/ci.yml", mentioned_21)
            self.assertNotIn("github/workflows/ci.yml", mentioned_21)
            self.assertIn(".gitignore", mentioned_21)
            self.assertIn(".agents/notes.txt", mentioned_21)
            self.assertIn(".venv/bin/tool.sh", mentioned_21)
            self.assertNotIn("venv/bin/tool.sh", mentioned_21)
            # Controls: leading ./, ././, and leading / preserve existing behavior.
            self.assertIn("scripts/check.sh", mentioned_21)
            self.assertIn("scripts/verify.sh", mentioned_21)
            self.assertIn("src/app.py", mentioned_21)
            for junk in ("", ".", "..", "...", "/"):
                self.assertNotIn(junk, mentioned_21)

            # Locked-file checks: ../secrets.env does not match PR 201,
            # while .github/workflows/ci.yml matches PR 202.
            self.assertEqual(ready[22]["mentioned_locked_files"], [])
            self.assertEqual(
                ready[23]["mentioned_locked_files"],
                [{"path": ".github/workflows/ci.yml", "prs": [202]}],
            )

            # Invoked scripts keep dots on .venv/bin/tool.sh while stripping ./
            # from ./scripts/check.sh.
            self.assertEqual(
                self.cli._extract_invoked_script_files(
                    "Run `bash ./.venv/bin/tool.sh` and `./scripts/check.sh` and `sh ../out.sh`."
                ),
                [".venv/bin/tool.sh", "scripts/check.sh"],
            )
            # Prose-token helper drops dots/slashes-only and .. tokens while trimming
            # trailing punctuation.
            self.assertEqual(
                self.cli._path_tokens(
                    ". .. ... ./ /. ../secrets.env ./../secrets.env .github/ci.yml. /AGENTS.md"
                ),
                {".github/ci.yml", "AGENTS.md"},
            )

    def test_116_ac4_risk_band_repeat_finding_preserves_leading_dots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp) / "repo")
            write_config(repo, settle_seconds=0, default_reviewers=[])
            commit_file(repo, "src/feature.py", "def f():\n    return 1\n", "add feature")
            commit_file(repo, ".github/ci.yml", "name: ci\n", "add ci")
            commit_file(repo, "github/ci.yml", "name: plain\n", "add plain")
            commit_file(repo, "scripts/check.sh", "#!/bin/sh\n", "add check")
            subprocess.run(
                ["git", "-C", str(repo), "checkout", "-q", "-b", "feat/41-dots"], check=True
            )
            head = commit_file(repo, "src/change.py", "x = 1\n", "feature commit")

            rt = repo / ".agents" / "coordinator" / "runtime"
            rt.mkdir(parents=True, exist_ok=True)
            (rt / "gate_receipts.jsonl").write_text(
                json.dumps(
                    {"ts": "2026-11-07T11:06:00Z", "issue": 41, "head_oid": head, "passed": True}
                )
                + "\n",
                encoding="utf-8",
            )
            # Board ledger has repeat findings on .github/ci.yml, ./src/feature.py,
            # and scripts/check.sh.
            ledger_rows = [
                {
                    "key": "acme-org/widget-api#50",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 50,
                    "prNumber": 150,
                    "area": "area:infra",
                    "gate": 6,
                    "merged": True,
                    "bounceOrigins": ["WEAK_TESTS"],
                    "changedFiles": [".github/ci.yml", "./src/feature.py", "scripts/check.sh"],
                },
                {
                    "key": "acme-org/widget-api#51",
                    "repoSlug": "acme-org/widget-api",
                    "issue": 51,
                    "prNumber": 151,
                    "area": "area:infra",
                    "gate": 6,
                    "merged": True,
                    "bounceOrigins": ["WEAK_TESTS"],
                    "changedFiles": ["./.github/ci.yml", "src/feature.py", "./scripts/check.sh"],
                },
            ]
            (rt / "board_ledger.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in ledger_rows),
                encoding="utf-8",
            )

            comments = [
                {
                    "databaseId": 1,
                    "authorAssociation": "OWNER",
                    "author": {"__typename": "User", "login": "leaddev"},
                    "createdAt": "2026-11-07T11:05:00Z",
                    "body": f"LGTM\n\nApproved commit: {head}",
                }
            ]

            def eval_via_reading_guide(changed_paths: list[str]) -> dict[str, Any]:
                pr_meta = {
                    "number": 41,
                    "title": "feat: test repeat card (#41)",
                    "body": "Closes #41",
                    "draft": True,
                    "head": {"sha": head, "ref": "feat/41-dots"},
                    "base": {"ref": "main"},
                }
                pr_files = [
                    {"filename": p, "additions": 2, "deletions": 0, "status": "modified"}
                    for p in changed_paths
                ]

                def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
                    if endpoint.endswith("/pulls/41"):
                        return pr_meta
                    if "/pulls/41/files" in endpoint:
                        return pr_files if "page=1" in endpoint else []
                    if "/issues/41/comments" in endpoint:
                        return comments if "page=1" in endpoint else []
                    if "/issues/41" in endpoint:
                        return {"number": 41, "body": "Body", "labels": ["area:infra"]}
                    if endpoint == "user":
                        return {"login": "leaddev"}
                    return []

                with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
                    code, out, err = run_cli(
                        self.cli,
                        ["--repo-dir", str(repo), "reading-guide", "--pr", "41", "--json"],
                    )
                self.assertEqual(code, 0, err)
                return json.loads(out)["risk_band"]

            # 1. github/ci.yml (without dot) must NOT trigger .github/ci.yml card.
            rb_plain = eval_via_reading_guide(["github/ci.yml"])
            self.assertNotIn("repeat_finding_file", rb_plain["medium_triggers"], rb_plain)

            # 2. .github/ci.yml, ./.github/ci.yml, and ././.github/ci.yml MUST trigger and report
            # .github/ci.yml (with dot).
            for dot_path in (".github/ci.yml", "./.github/ci.yml", "././.github/ci.yml"):
                rb_dot = eval_via_reading_guide([dot_path])
                self.assertIn("repeat_finding_file", rb_dot["medium_triggers"], dot_path)
                self.assertTrue(
                    any(".github/ci.yml" in r for r in rb_dot["reasons"]),
                    rb_dot["reasons"],
                )

            # 3. Ledger rows written with ./src/feature.py still match src/feature.py,
            # and ./scripts/check.sh matches scripts/check.sh.
            rb_feature = eval_via_reading_guide(["src/feature.py"])
            self.assertIn("repeat_finding_file", rb_feature["medium_triggers"], rb_feature)
            rb_ctrl = eval_via_reading_guide(["./scripts/check.sh"])
            self.assertIn("repeat_finding_file", rb_ctrl["medium_triggers"], rb_ctrl)
            self.assertTrue(
                any("scripts/check.sh" in r for r in rb_ctrl["reasons"]), rb_ctrl["reasons"]
            )

    def test_116_ac5_scoped_gate_prefixes_preserve_leading_dots(self) -> None:
        self.assertEqual(self.cli._scoped_gate_prefixes(".github/**"), [".github"])
        self.assertEqual(
            self.cli._scoped_gate_prefixes("./.github/**, ././.agents/**, docs/**"),
            [".github", ".agents", "docs"],
        )

    def test_116_ac5_ac6_scorecard_and_audit_blind_spots_preserve_dots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = {
                "test_file_globs": ["tests/**", "**/*test*.py"],
                "scoped_gates": {
                    ".github/**": "./scripts/check_ci.sh",
                    "docs/**": (
                        "./scripts/check_docs.sh .venv/bin/pytest ./tests/test_docs_covered.py "
                        "././tests/test_docs_multi_dot_slash.py .venv/test_env_docs.py "
                        ".venv/test_fake.py"
                    ),
                },
            }
            repo = make_repo(Path(tmp) / "repo")
            write_config(repo, **cfg)
            commit_file(repo, ".github/workflows/ci.yml", "name: ci\n", "ci")
            commit_file(repo, "docs/guide.md", "# guide\n", "guide")
            commit_file(
                repo,
                "tests/test_ci_workflow.py",
                'TARGET = ".github/workflows/ci.yml"\n',
                "ci test",
            )
            commit_file(
                repo,
                "tests/test_plain_github.py",
                'TARGET = "github/workflows/ci.yml"\n',
                "plain github test",
            )
            commit_file(
                repo,
                "tests/test_docs_covered.py",
                'TARGET = "docs/guide.md"\n',
                "covered docs test",
            )
            commit_file(
                repo,
                "tests/test_docs_multi_dot_slash.py",
                'TARGET = "docs/guide.md"\n',
                "covered multi ./ docs test",
            )
            commit_file(
                repo,
                ".venv/test_env_docs.py",
                'TARGET = "docs/guide.md"\n',
                "venv dot test",
            )
            commit_file(
                repo,
                "venv/test_fake.py",
                'TARGET = "docs/guide.md"\n',
                "non-dot venv test",
            )

            self._scorecard_child_env(tmp)
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text("", encoding="utf-8")

            code_sc, out_sc, err_sc = run_cli(
                self.cli,
                ["--repo-dir", str(repo), "scorecard", "--ledger-file", str(ledger), "--json"],
            )
            self.assertEqual(code_sc, 0, err_sc)
            sc_spots = {
                (s["pattern"], s["test_file"]) for s in json.loads(out_sc)["scopedGateBlindSpots"]
            }

            code_au, out_au, err_au = run_cli(
                self.cli,
                ["--repo-dir", str(repo), "audit-ci-parity", "--json"],
            )
            self.assertEqual(code_au, 1, err_au)
            au_spots = {
                (s["pattern"], s["test_file"])
                for s in json.loads(out_au)["scoped_gate_blind_spots"]
            }

            expected = {
                (".github/**", "tests/test_ci_workflow.py"),
                ("docs/**", "venv/test_fake.py"),
            }
            self.assertEqual(sc_spots, expected)
            self.assertEqual(au_spots, expected)

    def test_116_ac6_leading_dot_slash_behavior_preserved(self) -> None:
        # Reading guide config resolution strips ./ on ./scripts/check.sh and still rejects
        # .//etc/passwd.
        globs, enabled, _ = self.cli.resolve_sensitive_paths_config(
            {"gate_command": "./scripts/check.sh --fast"}
        )
        self.assertTrue(enabled)
        self.assertIn("scripts/check.sh", globs)

        baseline, _, _ = self.cli.resolve_sensitive_paths_config({})
        odd_globs, _, _ = self.cli.resolve_sensitive_paths_config({"gate_command": ".//etc/passwd"})
        self.assertEqual(odd_globs, baseline)


if __name__ == "__main__":
    unittest.main()
