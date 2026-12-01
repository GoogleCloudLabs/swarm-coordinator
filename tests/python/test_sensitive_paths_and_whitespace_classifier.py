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

"""Behavioral tests for Issue #102 (fast-track/sensitive paths) and Issue #103."""

from __future__ import annotations

import json
import re
import tempfile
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
    record_gate_pass,
    run_cli,
    set_origin_main,
    write_config,
)

LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."


class ReadingGuideSecurityAndWhitespaceBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])
        git(self.repo, "checkout", "-q", "-b", "feat/102-103-check")

    def _pr_files_from_git(self, base_ref: str = "origin/main") -> list[dict[str, Any]]:
        raw = git(self.repo, "diff", "--numstat", f"{base_ref}..HEAD")
        files: list[dict[str, Any]] = []
        for line in raw.splitlines():
            if not line.strip():
                continue
            adds_s, dels_s, path = line.split("\t", 2)
            adds = int(adds_s) if adds_s.isdigit() else 0
            dels = int(dels_s) if dels_s.isdigit() else 0
            files.append(
                {
                    "filename": path,
                    "additions": adds,
                    "deletions": dels,
                    "changes": adds + dels,
                    "status": "modified",
                }
            )
        return files

    def _run_reading_guide(
        self,
        *,
        pr_num: int = 10,
        head_oid: str | None = None,
        pr_files: list[dict[str, Any]] | None = None,
        issue_comments: list[dict[str, Any]] | None = None,
        issue_num: int = 1,
    ) -> dict[str, Any]:
        sha = head_oid or git(self.repo, "rev-parse", "HEAD")
        files_payload = pr_files if pr_files is not None else self._pr_files_from_git()
        comments_store = list(issue_comments or [])

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint.endswith(f"/pulls/{pr_num}"):
                return {
                    "number": pr_num,
                    "title": f"fix: test change (#{issue_num})",
                    "body": f"Closes #{issue_num}",
                    "draft": False,
                    "state": "open",
                    "head": {"sha": sha, "ref": "feat/102-103-check"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if f"/pulls/{pr_num}/files" in endpoint:
                return files_payload if "page=1" in endpoint or "page=" not in endpoint else []
            if f"/issues/{pr_num}/comments" in endpoint:
                return comments_store if "page=1" in endpoint or "page=" not in endpoint else []
            iss_match = re.search(r"/issues/(\d+)$", endpoint)
            if iss_match:
                num = int(iss_match.group(1))
                return {
                    "number": num,
                    "title": f"Issue #{num}",
                    "body": "## Acceptance checks\n1. Default acceptance check.\n",
                }
            raise RuntimeError(f"Unexpected GET endpoint: {endpoint}")

        argv = ["--repo-dir", str(self.repo), "reading-guide", "--pr", str(pr_num), "--json"]
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", return_value="{}"),
        ):
            code, out, err = run_cli(self.cli, argv)
        self.assertEqual(code, 0, err or out)
        return json.loads(out)


class Issue102SensitivePathsAndFastTrackTests(ReadingGuideSecurityAndWhitespaceBase):
    def test_102_ac1_fast_track_globs_defaults_and_verify_gate(self) -> None:
        default_globs = self.cli.DEFAULT_CONFIG["fast_track_globs"]
        template_path = (
            REPO_ROOT / "skills" / "coordinator" / "templates" / "coordinator.example.json"
        )
        template_cfg = json.loads(template_path.read_text(encoding="utf-8"))
        template_globs = template_cfg["fast_track_globs"]

        positive_docs = [
            "README.md",
            "docs/guide.md",
            "skills/coordinator/SKILL.md",
            "LICENSE",
            ".gitignore",
        ]
        negative_protected = [
            ".agents/coordinator/coordinator.json",
            ".agents/coordinator/review-pitfalls.md",
            ".githooks/notes.md",
            ".github/pull_request_template.md",
        ]

        for label, globs in (("DEFAULT_CONFIG", default_globs), ("template", template_globs)):
            self.assertNotIn(".agents/**", globs, label)
            self.assertIn("[!.]*.md", globs, label)
            for path in positive_docs:
                self.assertTrue(
                    self.cli.matches_any_pattern(path, globs),
                    f"{label} should fast-track {path}",
                )
            for path in negative_protected:
                self.assertFalse(
                    self.cli.matches_any_pattern(path, globs),
                    f"{label} must NOT fast-track {path}",
                )

        # CLI `info --json` on a repo without fast_track_globs override exposes the safe default.
        code_info, out_info, err_info = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "info", "--json"]
        )
        self.assertEqual(code_info, 0, err_info)
        info_globs = json.loads(out_info)["fast_track_globs"]
        self.assertNotIn(".agents/**", info_globs)
        self.assertFalse(
            self.cli.matches_any_pattern(".agents/coordinator/review-pitfalls.md", info_globs)
        )

        # `verify-gate --json`: docs/guide.md is fast_track_eligible=True, whereas
        # .agents/coordinator/review-pitfalls.md is fast_track_eligible=False.
        git(self.repo, "checkout", "-q", "main")
        write_config(self.repo, gate_command="true", settle_seconds=0, default_reviewers=[])
        git(self.repo, "add", "--", ".agents/coordinator/coordinator.json")
        git(self.repo, "commit", "-q", "-m", "commit coordinator config")
        commit_file(self.repo, "docs/guide.md", "# Guide\n", "base doc")
        commit_file(self.repo, ".agents/coordinator/review-pitfalls.md", "# Pitfalls\n", "base pit")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "-b", "docs/102-pos", "origin/main")
        commit_file(self.repo, "docs/guide.md", "# Updated Guide\n", "update doc")
        code_doc, out_doc, err_doc = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "102",
                "--base",
                "origin/main",
                "--json",
            ],
        )
        self.assertEqual(code_doc, 0, err_doc or out_doc)
        self.assertTrue(json.loads(out_doc)["fast_track_eligible"])

        git(self.repo, "checkout", "-q", "-b", "feat/102-pitfalls", "origin/main")
        commit_file(
            self.repo,
            ".agents/coordinator/review-pitfalls.md",
            "# Pitfalls\n- new rule\n",
            "update pitfalls",
        )
        code_pit, out_pit, err_pit = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "102",
                "--base",
                "origin/main",
                "--json",
            ],
        )
        self.assertEqual(code_pit, 0, err_pit or out_pit)
        self.assertFalse(json.loads(out_pit)["fast_track_eligible"])

    def test_102_ac1_matches_path_pattern_preserves_leading_dots(self) -> None:
        match = self.cli.matches_path_pattern
        # Leading dot-directories and dotfiles match their own patterns.
        self.assertTrue(match(".github/workflows/ci.yml", ".github/**"))
        self.assertTrue(match(".agents/coordinator/coordinator.json", ".agents/coordinator/**"))
        self.assertTrue(match(".agents/coordinator/coordinator.json", ".agents/**"))
        self.assertTrue(match("./.agents/coordinator/coordinator.json", ".agents/**"))
        self.assertTrue(match(".gitignore", ".gitignore"))

        # Leading ./ segments are stripped repeatedly from both path and pattern; leading / stays
        # handled explicitly.
        self.assertTrue(match("./scripts/check.sh", "scripts/check.sh"))
        self.assertTrue(match("././scripts/check.sh", "scripts/check.sh"))
        self.assertTrue(match("docs/guide.md", "./docs/**"))
        self.assertTrue(match("/docs/guide.md", "docs/**"))

        # Leading dots are never stripped into non-dot paths or patterns.
        self.assertFalse(match("gitignore", ".gitignore"))
        self.assertFalse(match(".gitignore", "gitignore"))
        self.assertFalse(match("agents/coordinator/coordinator.json", ".agents/**"))

        # [!.]*.md matches normal Markdown paths and rejects dot-directory Markdown paths.
        for pos in ("README.md", "docs/guide.md", "skills/coordinator/SKILL.md"):
            self.assertTrue(match(pos, "[!.]*.md"), pos)
        for neg in (
            ".agents/coordinator/review-pitfalls.md",
            ".agents/coordinator/coordinator.json",
            ".githooks/notes.md",
            ".github/pull_request_template.md",
        ):
            self.assertFalse(match(neg, "[!.]*.md"), neg)

    def test_102_ac2_default_sensitive_paths_and_gate_command_resolution(self) -> None:
        # 1. Defaults match .agents/coordinator/**, .githooks/**, and scripts/check.sh.
        globs, enabled, is_custom = self.cli.resolve_sensitive_paths_config({})
        self.assertTrue(enabled)
        self.assertFalse(is_custom)
        for protected in (
            ".agents/coordinator/coordinator.json",
            ".agents/coordinator/review-pitfalls.md",
            ".githooks/pre-push",
            ".githooks/pre-commit",
            "scripts/check.sh",
        ):
            self.assertTrue(
                self.cli.matches_any_pattern(protected, globs),
                f"Expected {protected} in default sensitive_paths",
            )
        self.assertFalse(self.cli.matches_any_pattern("src/plain.py", globs))

        # 2. Repo-relative gate_command script paths are added when defaults are in use.
        g_rel, en_rel, cust_rel = self.cli.resolve_sensitive_paths_config(
            {"gate_command": "./scripts/verify.sh --fast"}
        )
        self.assertTrue(en_rel)
        self.assertFalse(cust_rel)
        self.assertIn("scripts/verify.sh", g_rel)
        self.assertTrue(self.cli.matches_any_pattern("scripts/verify.sh", g_rel))
        self.assertTrue(self.cli.matches_any_pattern(".githooks/pre-push", g_rel))

        # Dot-directories keep their leading dot (removeprefix('./'), never lstrip('./')).
        g_dot, _, _ = self.cli.resolve_sensitive_paths_config(
            {"gate_command": "./.ci/verify.sh --strict"}
        )
        self.assertIn(".ci/verify.sh", g_dot)
        self.assertNotIn("ci/verify.sh", g_dot)

        g_nested, _, _ = self.cli.resolve_sensitive_paths_config(
            {"gate_command": "tools/ci/gate.py"}
        )
        self.assertIn("tools/ci/gate.py", g_nested)

        # 3. Bare programs, absolute paths, '..', globs, and blank/odd gate_command values are
        # ignored without disabling default sensitive_paths.
        ignored_commands: list[Any] = [
            "pytest",
            "pytest -q tests/env",
            "make test",
            "python3 -m pytest",
            "go test ./...",
            "/usr/local/bin/check.sh",
            ".//etc/passwd",
            "~/bin/check.sh",
            "../outside.sh",
            "scripts/../outside.sh",
            "./scripts/*.sh",
            "./scripts/check.sh 'unterminated",
            "./",
            "scripts/",
            "",
            "   ",
            None,
            123,
        ]
        baseline_globs, _, _ = self.cli.resolve_sensitive_paths_config({})
        for odd_cmd in ignored_commands:
            g_odd, en_odd, cust_odd = self.cli.resolve_sensitive_paths_config(
                {"gate_command": odd_cmd}
            )
            self.assertTrue(en_odd, f"Defaults disabled for gate_command={odd_cmd!r}")
            self.assertFalse(cust_odd, f"Unexpected custom flag for gate_command={odd_cmd!r}")
            self.assertEqual(g_odd, baseline_globs, f"Unexpected path added for {odd_cmd!r}")

        # 4. Explicit user override and [] are kept as-is (gate_command does not override them).
        g_ovr, en_ovr, cust_ovr = self.cli.resolve_sensitive_paths_config(
            {"sensitive_paths": ["custom/only.py"], "gate_command": "./scripts/verify.sh"}
        )
        self.assertTrue(en_ovr)
        self.assertTrue(cust_ovr)
        self.assertEqual(g_ovr, ["custom/only.py"])

        g_off, en_off, cust_off = self.cli.resolve_sensitive_paths_config(
            {"sensitive_paths": [], "gate_command": "./scripts/verify.sh"}
        )
        self.assertFalse(en_off)
        self.assertTrue(cust_off)
        self.assertEqual(g_off, [])

        # End-to-end reading-guide --json respects custom gate_command script and [] override.
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            gate_command="./scripts/verify.sh --ci",
        )
        commit_file(self.repo, "scripts/verify.sh", "#!/bin/sh\nexit 0\n", "add custom check")
        data_gate = self._run_reading_guide()
        self.assertIn("scripts/verify.sh", data_gate["sensitive_paths_matched"])

        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            gate_command="./scripts/verify.sh --ci",
            sensitive_paths=[],
        )
        data_disabled = self._run_reading_guide()
        self.assertFalse(data_disabled["sensitive_paths_enabled"])
        self.assertEqual(data_disabled["sensitive_paths_matched"], [])

    def test_102_ac3_reading_guide_sensitive_section_and_medium_risk_band(self) -> None:
        # Configure cross-family pairing so a non-sensitive small PR scores Low (positive control).
        rt_dir = self.repo / ".agents" / "coordinator" / "runtime"
        rt_dir.mkdir(parents=True, exist_ok=True)
        (rt_dir / "members.json").write_text(
            json.dumps(
                {
                    "title": "Local Board",
                    "members": {
                        "dev-1": {"role": "dev", "model": "claude-sonnet-4-6", "killed": False},
                        "adv-rev-1": {
                            "role": "adv-rev",
                            "model": "gemini-2.5-pro",
                            "killed": False,
                        },
                    },
                }
            ),
            encoding="utf-8",
        )

        # Positive control: plain small source file -> Low risk band, no Sensitive files heading.
        git(self.repo, "checkout", "-q", "-b", "feat/102-plain", "origin/main")
        plain_sha = commit_file(self.repo, "src/plain.py", "X = 1\n", "plain change")
        record_gate_pass(self.repo, plain_sha, issue=1)
        plain_lgtm = {
            "id": 10,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=1, sha=plain_sha[:7]),
        }
        plain_data = self._run_reading_guide(head_oid=plain_sha, issue_comments=[plain_lgtm])
        self.assertEqual(plain_data["risk_band"]["band"], "Low")
        self.assertEqual(plain_data["sensitive_paths_matched"], [])
        self.assertNotIn("### Sensitive files", plain_data["markdown"])

        # Guardrail edits: .agents/coordinator/coordinator.json, .githooks/pre-push, and
        # scripts/check.sh each render under Sensitive files and floor at Medium risk band.
        for idx, (branch, rel_path, content) in enumerate(
            [
                (
                    "feat/102-coord-cfg",
                    ".agents/coordinator/coordinator.json",
                    '{"auto_merge": true}\n',
                ),
                ("feat/102-githook", ".githooks/pre-push", "#!/bin/sh\nexit 0\n"),
                ("feat/102-checksh", "scripts/check.sh", "#!/bin/sh\nexit 0\n"),
            ],
            start=1,
        ):
            with self.subTest(path=rel_path):
                git(self.repo, "checkout", "-q", "-b", branch, "origin/main")
                sha = commit_file(self.repo, rel_path, content, f"touch {rel_path}")
                record_gate_pass(self.repo, sha, issue=1)
                lgtm = {
                    "id": 20 + idx,
                    "author_association": "MEMBER",
                    "user": {"login": "adv"},
                    "created_at": "2026-11-07T12:00:00Z",
                    "body": LGTM_TMPL.format(k=1, sha=sha[:7]),
                }
                data = self._run_reading_guide(head_oid=sha, issue_comments=[lgtm])
                self.assertIn(rel_path, data["sensitive_paths_matched"])
                by_path = {item["path"]: item for item in data["reading_order"]}
                self.assertEqual(by_path[rel_path]["group"], "sensitive")
                sens_heading = "### Sensitive files (read first)"
                self.assertIn(sens_heading, data["markdown"])
                sens_sec = data["markdown"][data["markdown"].index(sens_heading) :]
                self.assertIn(rel_path, sens_sec.splitlines()[1])
                self.assertEqual(data["risk_band"]["band"], "Medium")
                self.assertIn("sensitive_path", data["risk_band"]["medium_triggers"])

    def test_102_ac4_docs_reflect_updated_defaults(self) -> None:
        prd_text = (REPO_ROOT / "docs" / "PRD.md").read_text(encoding="utf-8")
        tdd_lines = (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8").splitlines()

        fast_track_row = next(
            (ln for ln in tdd_lines if ln.startswith("| `fast_track_globs`")),
            "",
        )
        self.assertTrue(fast_track_row, "Missing fast_track_globs row in docs/TDD.md")
        self.assertIn("[!.]*.md", fast_track_row)
        self.assertNotIn("**/*.md", fast_track_row)
        self.assertNotIn(".agents/**", fast_track_row)

        sensitive_row = next(
            (ln for ln in tdd_lines if ln.startswith("| `sensitive_paths`")),
            "",
        )
        self.assertTrue(sensitive_row, "Missing sensitive_paths row in docs/TDD.md")
        self.assertIn(".agents/coordinator/**", sensitive_row)
        self.assertIn(".githooks/**", sensitive_row)
        self.assertIn("scripts/check.sh", sensitive_row)
        self.assertIn("gate_command", sensitive_row)

        self.assertIn("[!.]*.md", prd_text)
        self.assertIn(".agents/coordinator/**", prd_text)
        self.assertIn(".githooks/**", prd_text)


class Issue103WhitespaceClassifierTests(ReadingGuideSecurityAndWhitespaceBase):
    def test_103_ac1_string_literal_whitespace_stays_core_logic(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/status.py",
            'def label():\n    return "in progress"\n',
            "base py",
        )
        commit_file(
            self.repo,
            "src/status.mjs",
            'export function label() {\n  return "in progress";\n}\n',
            "base mjs",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(
            self.repo,
            "src/status.py",
            'def label():\n    return "inprogress"\n',
            "edit py string literal",
        )
        commit_file(
            self.repo,
            "src/status.mjs",
            'export function label() {\n  return "inprogress";\n}\n',
            "edit mjs string literal",
        )

        pr_files = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_py_str.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": '@@ -1,1 +1,1 @@\n-STATE = "in progress"\n+STATE = "inprogress"\n',
            },
            {
                "filename": "src/remote_py_interior.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,1 +1,1 @@\n-    return x + 1\n+    return   x + 1\n",
            },
            {
                "filename": "src/remote_ts_str.ts",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": (
                    '@@ -1,1 +1,1 @@\n-export const S = "in progress";\n'
                    '+export const S = "inprogress";\n'
                ),
            },
        ]
        data = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        for path in (
            "src/status.py",
            "src/status.mjs",
            "src/remote_py_str.py",
            "src/remote_py_interior.py",
            "src/remote_ts_str.ts",
        ):
            self.assertEqual(groups[path], "core_logic", f"{path} must stay in core_logic")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 10, "files": 5})
        start_here = data["markdown"][data["markdown"].index("### Start here (core logic)") :]
        self.assertIn("src/status.py", start_here)
        self.assertIn("src/status.mjs", start_here)

    def test_103_ac2_python_ast_equivalent_reformatting_vs_semantic_indent(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/reformatted.py",
            "def compute(alpha, beta):\n    return alpha + beta\n",
            "base reformatted",
        )
        commit_file(
            self.repo,
            "src/indented_logic.py",
            "def guard(flag):\n    if flag:\n        return 1\n    return 0\n",
            "base guard",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        # Equivalent AST: line wrapping, blank lines, and trailing spaces.
        commit_file(
            self.repo,
            "src/reformatted.py",
            (
                "def compute(\n"
                "    alpha,\n"
                "    beta,\n"
                "):\n"
                "    return (\n"
                "        alpha + beta\n"
                "    )   \n\n"
            ),
            "pure reformat",
        )
        # Semantic indentation change: moving `return 0` inside `if` alters AST.
        commit_file(
            self.repo,
            "src/indented_logic.py",
            "def guard(flag):\n    if flag:\n        return 1\n        return 0\n",
            "move return inside if",
        )

        data = self._run_reading_guide()
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/reformatted.py"], "boilerplate_docs")
        self.assertEqual(groups["src/indented_logic.py"], "core_logic")
        self.assertEqual(data["size_breakdown"]["product_code"]["files"], 1)

    def test_103_ac3_js_mjs_whitespace_only_vs_interior_whitespace(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/format_only.mjs",
            "export function ok(x) {\n  return x + 1;\n}\n",
            "base format_only",
        )
        commit_file(
            self.repo,
            "src/template_edit.js",
            "export const msg = `step in progress`;\n",
            "base template_edit",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        # Pure blank lines + trailing spaces (same leading indent) -> boilerplate_docs.
        commit_file(
            self.repo,
            "src/format_only.mjs",
            "export function ok(x) {\n  return x + 1;   \n\n}\n",
            "blank lines and trailing spaces only",
        )
        # Interior whitespace edit in template literal -> core_logic.
        commit_file(
            self.repo,
            "src/template_edit.js",
            "export const msg = `step inprogress`;\n",
            "template interior whitespace",
        )

        pr_files = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_js_trailing.js",
                "additions": 2,
                "deletions": 1,
                "status": "modified",
                "patch": (
                    "@@ -1,2 +1,3 @@\n function f() {\n-  return 1;\n+  return 1;  \n+\n }\n"
                ),
            },
            {
                "filename": "src/remote_js_indent.js",
                "additions": 2,
                "deletions": 1,
                "status": "modified",
                "patch": (
                    "@@ -1,2 +1,3 @@\n function f() {\n-  return 1;\n+    return 1;  \n+\n }\n"
                ),
            },
            {
                "filename": "src/remote_js_mixed.mjs",
                "additions": 2,
                "deletions": 2,
                "status": "modified",
                "patch": (
                    "@@ -1,5 +1,5 @@\n"
                    "-  const a = 1;\n"
                    "+    const a = 1;\n"
                    "   const b = 2;\n"
                    '-  const s = "a b";\n'
                    '+  const s = "ab";\n'
                ),
            },
            {
                "filename": "src/remote_js_asi.js",
                "additions": 2,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,1 +1,2 @@\n-  return x;\n+  return\n+    x;\n",
            },
        ]
        data = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/format_only.mjs"], "boilerplate_docs")
        self.assertEqual(groups["src/remote_js_trailing.js"], "boilerplate_docs")
        self.assertEqual(groups["src/remote_js_indent.js"], "core_logic")
        self.assertEqual(groups["src/template_edit.js"], "core_logic")
        self.assertEqual(groups["src/remote_js_mixed.mjs"], "core_logic")
        self.assertEqual(groups["src/remote_js_asi.js"], "core_logic")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 12, "files": 4})

    def test_103_ac4_syntax_error_python_patch_indent_and_unprovable_fail_safe(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/broken.py",
            "def broken(:\n    return 1\n",
            "base broken syntax",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        # Even trailing-space edits on a syntax-error file must fail safe to core_logic.
        commit_file(
            self.repo,
            "src/broken.py",
            "def broken(:\n    return 1   \n\n",
            "whitespace edit on syntax error file",
        )

        pr_files = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_py_indent.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -2,1 +2,1 @@\n-        return x\n+    return x\n",
            },
            {
                "filename": "src/remote_py_trailing.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,1 +1,1 @@\n-    return x + 1\n+    return x + 1   \n",
            },
            {
                "filename": "src/remote_no_patch.py",
                "additions": 10,
                "deletions": 2,
                "status": "modified",
                "patch": "",
            },
        ]
        data = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/broken.py"], "core_logic")
        self.assertEqual(groups["src/remote_py_indent.py"], "core_logic")
        self.assertEqual(groups["src/remote_no_patch.py"], "core_logic")
        self.assertEqual(groups["src/remote_py_trailing.py"], "boilerplate_docs")

    def test_103_round1_b1_indent_sensitive_formats_stay_core_logic(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(self.repo, "config/app.yaml", "a:\n  b: 1\nc: 2\n", "base yaml")
        commit_file(
            self.repo,
            ".github/actions/x/action.yml",
            "runs:\n  using: composite\nmain: index.js\n",
            "base action yml",
        )
        commit_file(self.repo, "Makefile", "test:\n\techo ok\n", "base makefile")
        commit_file(
            self.repo,
            "defs.bzl",
            "def f(cond):\n    if cond:\n        a()\n    c()\n",
            "base bzl",
        )
        commit_file(
            self.repo,
            "bin/tool",
            "#!/usr/bin/env python3\nif True:\n    x = 1\ny = 2\n",
            "base shebang script",
        )
        commit_file(
            self.repo,
            "stubs/api.pyi",
            "def fn(alpha: int, beta: str) -> bool: ...\n",
            "base pyi",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(self.repo, "config/app.yaml", "a:\n  b: 1\n  c: 2\n", "yaml indent move")
        commit_file(
            self.repo,
            ".github/actions/x/action.yml",
            "runs:\n  using: composite\n  main: index.js\n",
            "action yml indent move",
        )
        commit_file(self.repo, "Makefile", "test:\n        echo ok\n", "make tab to spaces")
        commit_file(
            self.repo,
            "defs.bzl",
            "def f(cond):\n    if cond:\n        a()\n        c()\n",
            "bzl indent move",
        )
        commit_file(
            self.repo,
            "bin/tool",
            "#!/usr/bin/env python3\nif True:\n    x = 1\n    y = 2\n",
            "shebang indent move",
        )
        commit_file(
            self.repo,
            "stubs/api.pyi",
            "def fn(\n    alpha: int,\n    beta: str,\n) -> bool: ...\n",
            "pyi ast-equivalent rewrap",
        )

        data = self._run_reading_guide()
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        for sensitive_indent_file in (
            "config/app.yaml",
            ".github/actions/x/action.yml",
            "Makefile",
            "defs.bzl",
            "bin/tool",
        ):
            self.assertEqual(
                groups[sensitive_indent_file],
                "core_logic",
                f"{sensitive_indent_file} indent edit must stay in core_logic",
            )
        self.assertEqual(groups["stubs/api.pyi"], "boilerplate_docs")

    def test_103_round1_b2_renamed_and_partial_local_files_stay_core_logic(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(self.repo, "src/old_mod.py", "def run():\n    return 1\n", "base old_mod")
        commit_file(self.repo, "src/old_mis.py", "def run():\n    return 2\n", "base old_mis")
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))

        git(self.repo, "checkout", "-q", "feat/102-103-check")
        git(self.repo, "rebase", "-q", "origin/main")

        git(self.repo, "mv", "src/old_mod.py", "src/new_mod.py")
        (self.repo / "src" / "new_mod.py").write_text("def run():\n    return 1   \n", "utf-8")
        git(self.repo, "mv", "src/old_mis.py", "src/new_mis.py")
        (self.repo / "src" / "new_mis.py").write_text("def run():\n    return 2   \n", "utf-8")
        git(self.repo, "add", "--", "src/new_mod.py", "src/new_mis.py")
        git(self.repo, "commit", "-q", "-m", "rename py files with trailing space")

        pr_files = [
            {
                "filename": "src/new_mod.py",
                "additions": 1,
                "deletions": 1,
                "status": "renamed",
                "patch": "@@ -1,2 +1,2 @@\n def run():\n-    return 1\n+    return 1   \n",
            },
            {
                "filename": "src/new_mis.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,2 +1,2 @@\n def run():\n-    return 2\n+    return 2   \n",
            },
            {
                "filename": "src/copied_mod.py",
                "additions": 1,
                "deletions": 1,
                "status": "copied",
                "patch": "@@ -1,2 +1,2 @@\n def run():\n-    return 3\n+    return 3   \n",
            },
        ]
        data = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/new_mod.py"], "core_logic")
        self.assertEqual(groups["src/new_mis.py"], "core_logic")
        self.assertEqual(groups["src/copied_mod.py"], "core_logic")


if __name__ == "__main__":
    unittest.main()
