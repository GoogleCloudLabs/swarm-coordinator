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

"""Behavioral tests for #192 (portable review-bundle.json & PR link) and #193 docs."""

from __future__ import annotations

import importlib
import json
import os
import re
import sys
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
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    write_config,
)

LINK_MARKER = "<!-- guided-pr-review-link -->"
BUNDLE_PREFIX = "<!-- guided-review-bundle: "
BUNDLE_SUFFIX = " -->"
LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"


def _page_number(endpoint: str) -> int:
    match = re.search(r"[?&]page=(\d+)", endpoint)
    return int(match.group(1)) if match else 1


def _parse_gh_api_write(gh_args: list[str]) -> tuple[str, str, str]:
    method = "POST"
    for flag in ("-X", "--method"):
        if flag in gh_args:
            idx = gh_args.index(flag)
            if idx + 1 < len(gh_args):
                method = gh_args[idx + 1].upper()
        for arg in gh_args:
            if arg.startswith(f"{flag}="):
                method = arg.split("=", 1)[1].upper()
    endpoint = next((a for a in gh_args if a.startswith("repos/")), "")
    body_val = ""
    i = 0
    while i < len(gh_args):
        arg = gh_args[i]
        if arg in {"-f", "-F", "--field", "--raw-field"} and i + 1 < len(gh_args):
            kv = gh_args[i + 1]
            i += 2
            if kv.startswith("body="):
                raw_v = kv[len("body=") :]
                body_val = (
                    Path(raw_v[1:]).read_text(encoding="utf-8") if raw_v.startswith("@") else raw_v
                )
            continue
        i += 1
    return method, endpoint, body_val


def _extract_embedded_bundle_from_comment(body: str) -> tuple[str, dict[str, Any]]:
    for line in body.splitlines():
        if line.startswith(BUNDLE_PREFIX) and line.endswith(BUNDLE_SUFFIX):
            raw_json = line[len(BUNDLE_PREFIX) : -len(BUNDLE_SUFFIX)]
            return raw_json, json.loads(raw_json)
    raise AssertionError(f"Missing single-line {BUNDLE_PREFIX}...{BUNDLE_SUFFIX} in:\n{body}")


class GuidedReviewBundleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])

    def _load_bundle_module(self) -> Any:
        if str(SCRIPTS_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPTS_DIR))
        try:
            return importlib.import_module("coord_lib.guided_review_bundle")
        except ModuleNotFoundError as exc:
            self.fail(f"coord_lib.guided_review_bundle is not implemented yet: {exc}")

    def _pr_files_from_git(self, base_ref: str = "origin/main") -> list[dict[str, Any]]:
        raw = git(self.repo, "diff", "--numstat", f"{base_ref}..HEAD")
        statuses_raw = git(self.repo, "diff", "--name-status", f"{base_ref}..HEAD")
        status_map: dict[str, str] = {}
        for line in statuses_raw.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            code = parts[0][:1]
            path = parts[-1]
            status_map[path] = {"A": "added", "M": "modified", "D": "removed", "R": "renamed"}.get(
                code, "modified"
            )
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
                    "status": status_map.get(path, "modified"),
                    "patch": f"@@ -0,0 +1,{max(1, adds)} @@\n+line\n",
                }
            )
        return files

    def _run_reading_guide(
        self,
        *,
        pr_num: int = 42,
        pr_title: str = "Wave 2: payment retries (#501, #502, #503)",
        pr_body: str = "Closes #501\nCloses #502\nCloses #503\n",
        head_ref: str = "preview/wave-2",
        head_oid: str | None = None,
        pr_files: list[dict[str, Any]] | None = None,
        issue_comments: list[dict[str, Any]] | None = None,
        viewer_login: str | None = "leaddev",
        extra_args: list[str] | None = None,
        fail_on_guided_write: bool = False,
        repo_dir_arg: Path | None = None,
    ) -> tuple[int, dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
        sha = head_oid or git(self.repo, "rev-parse", "HEAD")
        files_payload = pr_files if pr_files is not None else self._pr_files_from_git()
        comments_store = list(issue_comments or [])
        api_writes: list[dict[str, Any]] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint == "user":
                if viewer_login is None:
                    raise RuntimeError("user unavailable")
                return {"login": viewer_login}
            if endpoint.endswith(f"/pulls/{pr_num}"):
                return {
                    "number": pr_num,
                    "title": pr_title,
                    "body": pr_body,
                    "draft": False,
                    "state": "open",
                    "head": {"sha": sha, "ref": head_ref},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if f"/pulls/{pr_num}/files" in endpoint:
                return files_payload if _page_number(endpoint) == 1 else []
            if f"/issues/{pr_num}/comments" in endpoint:
                return comments_store if _page_number(endpoint) == 1 else []
            iss_match = re.search(r"/issues/(\d+)$", endpoint)
            if iss_match:
                num = int(iss_match.group(1))
                return {
                    "number": num,
                    "title": f"Issue #{num}",
                    "body": "## Acceptance checks\n1. Check retry scope.\n",
                }
            raise RuntimeError(f"Unexpected GET endpoint: {endpoint}")

        def fake_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            if fail_on_guided_write and body_val.lstrip().startswith(LINK_MARKER):
                raise RuntimeError("simulated guided comment API error")
            if "/issues/comments/" in endpoint and method == "PATCH":
                cid = int(endpoint.rsplit("/", 1)[-1])
                api_writes.append({"method": "PATCH", "endpoint": endpoint, "body": body_val})
                for cm in comments_store:
                    if cm.get("id") == cid:
                        cm["body"] = body_val
                        return json.dumps(cm)
                return json.dumps({"id": cid, "body": body_val})
            if endpoint.endswith(f"/issues/{pr_num}/comments") and method == "POST":
                new_id = max([int(c.get("id") or 0) for c in comments_store] + [700]) + 1
                new_cm = {
                    "id": new_id,
                    "body": body_val,
                    "user": {"login": viewer_login or "leaddev"},
                    "created_at": "2026-12-20T01:00:00Z",
                }
                comments_store.append(new_cm)
                api_writes.append({"method": "POST", "endpoint": endpoint, "body": body_val})
                return json.dumps(new_cm)
            api_writes.append({"method": method, "endpoint": endpoint, "body": body_val})
            return json.dumps({"ok": True})

        argv = [
            "--repo-dir",
            str(repo_dir_arg or self.repo),
            "reading-guide",
            "--pr",
            str(pr_num),
            "--json",
            *(extra_args or []),
        ]
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code, out, err = run_cli(self.cli, argv)
        self.assertEqual(code, 0, err or out)
        return code, json.loads(out), api_writes, comments_store

    def _run_promote_ready(
        self,
        *,
        pr_num: int,
        issue_num: int,
        head_sha: str,
        branch: str = "preview/wave-2",
        title: str = "Wave 2 (#501)",
        issue_comments: list[dict[str, Any]] | None = None,
        fail_on_guided_write: bool = False,
    ) -> tuple[int, dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
        node = pr_node(
            pr_num,
            head_sha,
            is_draft=True,
            branch=branch,
            title=title,
            files=["src/auth/session.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head_sha[:7]), at="2026-12-20T00:40:00Z")
            ],
        )
        files_payload = self._pr_files_from_git()
        comments_store = list(issue_comments or [])
        api_writes: list[dict[str, Any]] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint == "user":
                return {"login": "leaddev"}
            if endpoint.endswith(f"/pulls/{pr_num}"):
                return {
                    "number": pr_num,
                    "title": title,
                    "body": f"Closes #{issue_num}",
                    "draft": False,
                    "state": "open",
                    "head": {"sha": head_sha, "ref": branch},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if f"/pulls/{pr_num}/files" in endpoint:
                return files_payload if _page_number(endpoint) == 1 else []
            if f"/issues/{pr_num}/comments" in endpoint:
                return comments_store if _page_number(endpoint) == 1 else []
            if f"/issues/{issue_num}" in endpoint:
                return {
                    "number": issue_num,
                    "title": f"Issue {issue_num}",
                    "body": "## Acceptance checks\n1. Ok",
                }
            return []

        def fake_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            if gh_args[:2] == ["pr", "ready"]:
                return ""
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            if fail_on_guided_write and body_val.lstrip().startswith(LINK_MARKER):
                raise RuntimeError("simulated guided comment failure")
            if "/issues/comments/" in endpoint and method == "PATCH":
                cid = int(endpoint.rsplit("/", 1)[-1])
                api_writes.append({"method": "PATCH", "endpoint": endpoint, "body": body_val})
                for cm in comments_store:
                    if cm.get("id") == cid:
                        cm["body"] = body_val
                        return json.dumps(cm)
                return json.dumps({"id": cid, "body": body_val})
            if method == "POST" and endpoint.endswith(f"/issues/{pr_num}/comments"):
                new_id = max([int(c.get("id") or 0) for c in comments_store] + [800]) + 1
                new_cm = {
                    "id": new_id,
                    "body": body_val,
                    "user": {"login": "leaddev"},
                    "created_at": "2026-12-20T01:00:00Z",
                }
                comments_store.append(new_cm)
                api_writes.append({"method": "POST", "endpoint": endpoint, "body": body_val})
                return json.dumps(new_cm)
            return json.dumps({"ok": True})

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    str(pr_num),
                    "--issue",
                    str(issue_num),
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(code, 0, err or out)
        return code, json.loads(out), api_writes, comments_store

    def _seed_wave_branch(self) -> str:
        git(self.repo, "checkout", "-q", "-b", "preview/wave-2")
        commit_file(
            self.repo,
            "src/auth/session.py",
            (
                "# AGENT_UNIT: auth-core | Session scope guard\n"
                "def token_scope(retry: bool) -> str:\n"
                "    return 'read' if retry else 'write'\n"
            ),
            "Guard retry session scope (#501)",
        )
        commit_file(
            self.repo,
            ".github/workflows/ci.yml",
            "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
            "Update CI workflow (#501)",
        )
        commit_file(
            self.repo,
            "src/payments/retry.py",
            (
                "# AGENT_UNIT: Retries declined cards once\n"
                "def retry_once(attempt: int) -> bool:\n"
                "    return attempt < 1\n"
            ),
            "Fix retry counter edge case (#501)",
        )
        commit_file(
            self.repo,
            "src/util/format.py",
            "def money(cents: int) -> str:\n    return f'${cents / 100:.2f}'\n",
            "Format currency (#502)",
        )
        commit_file(
            self.repo,
            "src/billing/hooks.py",
            "def notify_decline(order_id: str) -> str:\n    return order_id\n",
            "Add decline hook (#503)",
        )
        commit_file(
            self.repo,
            "tests/test_auth_token.py",
            "def test_ac1_session_scope():\n    assert True\n",
            "Add auth token tests (#501)",
        )
        commit_file(
            self.repo,
            "styles/auth.css",
            ".auth-banner {\n  display: flex;\n  gap: 8px;\n}\n",
            "Style auth banner (#502)",
        )
        head_sha = commit_file(
            self.repo,
            "package-lock.json",
            '{\n  "name": "widget",\n  "lockfileVersion": 3\n}\n',
            "Refresh lockfile (#502)",
        )
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        transitions = [
            {
                "seq": 1,
                "ts": "2026-12-20T00:10:00Z",
                "issue": 501,
                "event": "ADV_CHANGES_NEEDED",
                "origin": "CODE_BUG",
                "round": 1,
                "file": "src/payments/retry.py",
                "reason": "CODE_BUG: Retry loop in src/payments/retry.py allowed a second retry.",
            },
            {
                "seq": 2,
                "ts": "2026-12-20T00:15:00Z",
                "issue": 501,
                "event": "BOUNCE",
                "origin": "CODE_BUG",
                "round": 2,
                "file": "src/payments/retry.py",
                "reason": "Retry loop in src/payments/retry.py allowed a second retry.",
            },
            {
                "seq": 3,
                "ts": "2026-12-20T00:20:00Z",
                "issue": 501,
                "event": "ADV_REVIEW_CLEAN",
                "round": 2,
            },
            {
                "seq": 4,
                "ts": "2026-12-20T00:25:00Z",
                "issue": 502,
                "event": "TESTS_CHANGES_NEEDED",
                "origin": "WEAK_TESTS",
                "round": 1,
                "file": "src/util/format.py",
                "reason": "WEAK_TESTS: Add negative cents assertion in tests.",
            },
            {
                "seq": 5,
                "ts": "2026-12-20T00:30:00Z",
                "issue": 502,
                "event": "TESTS_APPROVED",
                "round": 1,
            },
            {
                "seq": 6,
                "ts": "2026-12-20T00:35:00Z",
                "issue": 503,
                "event": "ADV_CHANGES_NEEDED",
                "origin": "PLAN",
                "round": 1,
                "file": "src/billing/hooks.py",
                "reason": "PLAN: Document idempotency key contract in src/billing/hooks.py.",
            },
        ]
        (rt / "transitions.jsonl").write_text(
            "\n".join(json.dumps(r) for r in transitions) + "\n",
            encoding="utf-8",
        )
        (rt / "wave_brief.json").write_text(
            json.dumps(
                {
                    "head_sha": head_sha,
                    "wave": 2,
                    "executive_summary": (
                        "Wave 2 scopes retried payments (a --> b transition) to read-only tokens."
                    ),
                    "human_judgment_callouts": [
                        "Confirm single retry limit fits payment decline codes."
                    ],
                    "preview_walkthrough": ["Test one declined card in checkout."],
                    "file_summaries": {
                        "src/auth/session.py": {
                            "summary": "Enforces read-only retry token scope.",
                            "why_flagged": "Controls session permissions.",
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        return head_sha

    def test_ac1_guided_review_url_config_override_normalization_and_pr_url(self) -> None:
        # Config loading: coordinator.json set, overridden by coordinator.local.json.
        self._seed_wave_branch()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com/",
        )
        _, payload_shared, _, _ = self._run_reading_guide(pr_num=42)
        self.assertEqual(
            payload_shared.get("guided_review_url"),
            "https://review.example.com/review/acme-org/widget-api/pull/42",
        )

        local_cfg = self.repo / ".agents" / "coordinator" / "coordinator.local.json"
        local_cfg.write_text(
            json.dumps({"guided_review_url": "http://localhost:8080/"}),
            encoding="utf-8",
        )
        _, payload_local, _, _ = self._run_reading_guide(pr_num=42)
        self.assertEqual(
            payload_local.get("guided_review_url"),
            "http://localhost:8080/review/acme-org/widget-api/pull/42",
        )

        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "wave-review", "--wave", "2", "--json"]
        )
        self.assertEqual(code, 0, err)
        wave_payload = json.loads(out)
        self.assertEqual(wave_payload.get("guided_review_url"), "http://localhost:8080")

        # Credentialed or unsafe guided_review_url in coordinator.local.json must normalize to None
        # via both reading-guide --json and wave-review --json (never leaking credentials).
        for bad_local in (
            "https://alice:test-cred-pass@review.example.com/",
            "javascript:alert(1)",
        ):
            local_cfg.write_text(
                json.dumps({"guided_review_url": bad_local}),
                encoding="utf-8",
            )
            _, bad_rg, _, _ = self._run_reading_guide(pr_num=42)
            self.assertIsNone(
                bad_rg.get("guided_review_url"), f"reading-guide accepted {bad_local}"
            )
            self.assertNotIn("test-cred-pass", json.dumps(bad_rg))

            code_b, out_b, err_b = run_cli(
                self.cli, ["--repo-dir", str(self.repo), "wave-review", "--wave", "2", "--json"]
            )
            self.assertEqual(code_b, 0, err_b)
            bad_wr = json.loads(out_b)
            self.assertIsNone(bad_wr.get("guided_review_url"), f"wave-review accepted {bad_local}")
            self.assertNotIn("test-cred-pass", out_b)

        mod = self._load_bundle_module()
        self.assertEqual(
            mod.normalize_guided_review_url("  https://review.example.com///  "),
            "https://review.example.com",
        )
        self.assertEqual(
            mod.normalize_guided_review_url("http://localhost:8080/"),
            "http://localhost:8080",
        )
        for bad in (
            None,
            "",
            "   ",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "https://",
            "https://alice:test-pass@review.example.com",
            "review.example.com",
        ):
            self.assertIsNone(mod.normalize_guided_review_url(bad), f"Must reject {bad!r}")

        self.assertEqual(
            mod.build_guided_review_pr_url(
                "https://review.example.com/", "acme-org/widget-api", 42
            ),
            "https://review.example.com/review/acme-org/widget-api/pull/42",
        )
        self.assertIsNone(mod.build_guided_review_pr_url("https://review.example.com", "bad", 42))
        self.assertIsNone(
            mod.build_guided_review_pr_url("https://review.example.com", "acme-org/widget-api", 0)
        )

    def test_ac2_wave_pr_review_bundle_schema_and_focus_code_invariants(self) -> None:
        head_sha = self._seed_wave_branch()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            workflow_profile="agent_optimized",
            guided_review_url="https://review.example.com",
        )

        # Check both wave-review --json and reading-guide --pr 42 --json emit portable bundle.
        code, wave_out, wave_err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "wave-review", "--wave", "2", "--json"]
        )
        self.assertEqual(code, 0, wave_err)
        wave_bundle = json.loads(wave_out).get("review_bundle")
        self.assertIsInstance(wave_bundle, dict, "wave-review --json must include review_bundle")

        _, rg_payload, _, _ = self._run_reading_guide(
            pr_num=42, head_ref="preview/wave-2", head_oid=head_sha
        )
        bundle = rg_payload.get("review_bundle")
        self.assertIsInstance(bundle, dict, "reading-guide --json must include review_bundle")

        self.assertEqual(wave_bundle["source"], "wave_preview")
        self.assertEqual(bundle["source"], "wave_preview")
        self.assertEqual(bundle["pr_number"], 42)
        self.assertEqual(bundle["title"], "Wave 2: payment retries (#501, #502, #503)")
        self.assertTrue(str(wave_bundle.get("title") or "").strip())

        for b in (wave_bundle, bundle):
            self.assertEqual(b["schema_version"], "1.0")
            self.assertEqual(b["repo"], "acme-org/widget-api")
            self.assertEqual(b["base_ref"], "main")
            self.assertEqual(b["head_ref"], "preview/wave-2")
            self.assertIn("read-only tokens", b["summary"])
            self.assertIn(
                "Confirm single retry limit fits payment decline codes.",
                b["focus_guide"],
            )
            self.assertIn("Test one declined card in checkout.", b["focus_guide"])

            files_by_path = {f["path"]: f for f in b["files"]}
            self.assertIn(".github/workflows/ci.yml", files_by_path)
            self.assertEqual(files_by_path[".github/workflows/ci.yml"]["tier"], "must_read")
            self.assertEqual(files_by_path[".github/workflows/ci.yml"]["additions"], 5)
            self.assertEqual(files_by_path[".github/workflows/ci.yml"]["deletions"], 0)
            self.assertTrue(files_by_path[".github/workflows/ci.yml"].get("reasons"))
            for f in b["files"]:
                self.assertNotIn("patch", f)
                self.assertIn(f["tier"], {"must_read", "skim", "generated", "tests", "styles"})
                self.assertIn(f["status"], {"added", "modified", "removed", "renamed", "copied"})
                self.assertIsInstance(f["additions"], int)
                self.assertIsInstance(f["deletions"], int)

            # Virtual-file groupings and ticket_id attribution.
            auth_entry = files_by_path["src/auth/session.py"]
            self.assertEqual(auth_entry["tier"], "must_read")
            self.assertEqual(auth_entry["virtual_unit"], "auth-core")
            self.assertEqual(auth_entry["agent_role"], "Session scope guard")
            self.assertEqual(auth_entry["ticket_id"], "#501")
            self.assertEqual(auth_entry["status"], "added")
            self.assertEqual(auth_entry["additions"], 3)
            self.assertEqual(auth_entry["deletions"], 0)
            self.assertTrue(auth_entry.get("reasons"))

            retry_entry = files_by_path["src/payments/retry.py"]
            self.assertEqual(retry_entry["tier"], "must_read")
            self.assertEqual(retry_entry["virtual_unit"], "src/payments")
            self.assertEqual(retry_entry["agent_role"], "Retries declined cards once")
            self.assertEqual(retry_entry["ticket_id"], "#501")
            self.assertTrue(retry_entry.get("reasons"))

            format_entry = files_by_path["src/util/format.py"]
            self.assertEqual(format_entry["tier"], "skim")
            self.assertEqual(format_entry["ticket_id"], "#502")

            hooks_entry = files_by_path["src/billing/hooks.py"]
            self.assertEqual(hooks_entry["tier"], "skim")
            self.assertEqual(hooks_entry["ticket_id"], "#503")

            # Strict Focus Code: sensitive-named tests, CSS, lockfiles never promote to must_read.
            self.assertEqual(files_by_path["tests/test_auth_token.py"]["tier"], "tests")
            self.assertEqual(files_by_path["styles/auth.css"]["tier"], "styles")
            self.assertEqual(files_by_path["package-lock.json"]["tier"], "generated")

            # Hotspots carry only CODE_BUG production files, never WEAK_TESTS/PLAN or tests/styles.
            hotspots = set(b.get("hotspots") or [])
            self.assertIn("src/payments/retry.py", hotspots)
            self.assertNotIn("src/util/format.py", hotspots)
            self.assertNotIn("src/billing/hooks.py", hotspots)
            self.assertNotIn("tests/test_auth_token.py", hotspots)
            self.assertNotIn("styles/auth.css", hotspots)
            self.assertNotIn("package-lock.json", hotspots)

            # Line breakdown matches Go model.LineBreakdown keys with exact counts.
            lb = b["line_breakdown"]
            self.assertEqual(
                set(lb.keys()),
                {
                    "prod_added",
                    "prod_deleted",
                    "test_added",
                    "test_deleted",
                    "style_added",
                    "style_deleted",
                    "other_added",
                    "other_deleted",
                },
            )
            self.assertEqual(lb["prod_added"], 10)  # 3 + 3 + 2 + 2 across the 4 .py files
            self.assertEqual(lb["test_added"], 2)
            self.assertEqual(lb["style_added"], 4)
            self.assertEqual(lb["other_added"], 9)  # 5 (.yml) + 4 (package-lock.json)

            # Deduplicated Gate 2/4 findings: 2 identical CODE_BUGs -> 1 (resolved),
            # 1 WEAK_TESTS (resolved), and 1 open PLAN finding (unresolved -> resolved=False).
            findings = b.get("findings") or []
            self.assertEqual(len(findings), 3, f"Expected 3 deduplicated findings, got {findings}")
            code_bugs = [f for f in findings if f["severity"] == "high"]
            weak_tests = [f for f in findings if f["severity"] == "low"]
            plan_items = [f for f in findings if f["severity"] == "medium"]
            self.assertEqual(len(code_bugs), 1)
            self.assertEqual(code_bugs[0]["file"], "src/payments/retry.py")
            self.assertEqual(code_bugs[0]["ticket_id"], "#501")
            self.assertTrue(code_bugs[0]["resolved"])
            self.assertEqual(len(weak_tests), 1)
            self.assertEqual(weak_tests[0]["ticket_id"], "#502")
            self.assertTrue(weak_tests[0]["resolved"])
            self.assertEqual(len(plan_items), 1)
            self.assertEqual(plan_items[0]["file"], "src/billing/hooks.py")
            self.assertEqual(plan_items[0]["ticket_id"], "#503")
            self.assertFalse(plan_items[0]["resolved"], "Open finding must report resolved=False")

    def test_ac2_traditional_pr_review_bundle_without_wave_brief_or_with_stale_brief(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/77-metrics")
        head_sha = commit_file(
            self.repo,
            "src/metrics/counter.py",
            "def inc(n: int) -> int:\n    return n + 1\n",
            "Add counter (#77)",
        )
        write_config(
            self.repo,
            delivery_mode="github_pr",
            guided_review_url="https://review.example.com",
        )
        # 1. No wave_brief.json at all on a traditional PR.
        _, payload_absent, _, _ = self._run_reading_guide(
            pr_num=77,
            pr_title="Add metrics counter (#77)",
            pr_body="Closes #77",
            head_ref="feat/77-metrics",
            head_oid=head_sha,
        )
        absent_bundle = payload_absent.get("review_bundle")
        self.assertIsInstance(absent_bundle, dict)
        self.assertEqual(absent_bundle["source"], "github")
        self.assertEqual(absent_bundle["pr_number"], 77)
        self.assertEqual(absent_bundle["title"], "Add metrics counter (#77)")
        self.assertEqual(absent_bundle["line_breakdown"]["prod_added"], 2)
        self.assertEqual(absent_bundle["line_breakdown"]["prod_deleted"], 0)
        self.assertTrue(absent_bundle.get("focus_guide"), "Deterministic focus_guide required")
        self.assertEqual(absent_bundle["files"][0]["path"], "src/metrics/counter.py")
        self.assertEqual(absent_bundle["files"][0]["tier"], "must_read")
        self.assertEqual(
            absent_bundle["files"][0]["reasons"],
            ["Largest production change in this review."],
        )
        self.assertEqual(absent_bundle["files"][0]["virtual_unit"], "src/metrics")
        self.assertEqual(absent_bundle["files"][0]["ticket_id"], "#77")

        # 2. Stale wave_brief.json for a different head SHA must be ignored.
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "wave_brief.json").write_text(
            json.dumps(
                {
                    "head_sha": "0000000000000000000000000000000000000001",
                    "executive_summary": "STALE SUMMARY MUST NOT APPEAR",
                }
            ),
            encoding="utf-8",
        )
        _, payload_stale, _, _ = self._run_reading_guide(
            pr_num=77,
            pr_title="Add metrics counter (#77)",
            pr_body="Closes #77",
            head_ref="feat/77-metrics",
            head_oid=head_sha,
        )
        stale_bundle = payload_stale.get("review_bundle")
        self.assertIsInstance(stale_bundle, dict)
        self.assertNotIn("STALE SUMMARY", stale_bundle["summary"])
        self.assertTrue(stale_bundle.get("focus_guide"))

    def test_ac3_idempotent_pr_comment_and_runtime_bundle_emission(self) -> None:
        head1 = self._seed_wave_branch()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com/",
        )
        bundle_file = self.repo / ".agents" / "coordinator" / "runtime" / "review-bundle.json"
        self.assertFalse(bundle_file.exists())

        # Read-only invocation (no --post) does not write disk or call GitHub write APIs.
        _, _, writes_ro, _ = self._run_reading_guide(pr_num=42, head_oid=head1)
        self.assertEqual(writes_ro, [])
        self.assertFalse(bundle_file.exists())

        # First --post writes review-bundle.json and POSTs guided-pr-review-link comment once.
        _, pay1, writes1, comments1 = self._run_reading_guide(
            pr_num=42, head_oid=head1, extra_args=["--post"]
        )
        self.assertTrue(bundle_file.is_file(), "Must write runtime/review-bundle.json on --post")
        disk_bundle = json.loads(bundle_file.read_text(encoding="utf-8"))
        self.assertEqual(disk_bundle["schema_version"], "1.0")
        self.assertEqual(disk_bundle["pr_number"], 42)
        self.assertEqual(disk_bundle["repo"], "acme-org/widget-api")

        guided_writes1 = [w for w in writes1 if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_writes1), 1, f"Expected 1 guided comment write: {writes1}")
        self.assertEqual(guided_writes1[0]["method"], "POST")
        body1 = guided_writes1[0]["body"]
        self.assertIn(
            "**[Open Guided Review](https://review.example.com/review/acme-org/widget-api/pull/42)**",
            body1,
        )
        self.assertIn("| Production | +10 | -0 |", body1)
        self.assertIn("| Tests | +2 | -0 |", body1)
        self.assertIn("| Styles | +4 | -0 |", body1)
        self.assertIn("| Other | +9 | -0 |", body1)

        raw_embedded, parsed_embedded = _extract_embedded_bundle_from_comment(body1)
        self.assertNotIn("-->", raw_embedded, "Literal '-->' must be escaped inside HTML comment")
        self.assertIn("a --> b", parsed_embedded["summary"])
        self.assertEqual(parsed_embedded["pr_number"], 42)
        self.assertEqual(pay1["guided_review"]["posted"], True)
        self.assertEqual(pay1["guided_review"]["comment_action"], "created")
        guided_cid = pay1["guided_review"]["comment_id"]
        self.assertIsInstance(guided_cid, int)

        # Second --post PATCHes the exact same guided-pr-review-link comment in place (0 new POSTs).
        _, pay2, writes2, _ = self._run_reading_guide(
            pr_num=42,
            head_oid=head1,
            issue_comments=comments1,
            extra_args=["--post"],
        )
        guided_writes2 = [w for w in writes2 if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_writes2), 1)
        self.assertEqual(guided_writes2[0]["method"], "PATCH")
        self.assertTrue(guided_writes2[0]["endpoint"].endswith(f"/issues/comments/{guided_cid}"))
        self.assertEqual(pay2["guided_review"]["comment_action"], "updated")
        self.assertEqual(pay2["guided_review"]["comment_id"], guided_cid)

        # dry_run=true skips both disk write and GitHub POST/PATCH.
        bundle_file.unlink()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
            dry_run=True,
        )
        _, pay_dry, writes_dry, _ = self._run_reading_guide(
            pr_num=42, head_oid=head1, extra_args=["--post"]
        )
        self.assertEqual(writes_dry, [])
        self.assertFalse(bundle_file.exists())
        self.assertEqual(pay_dry["guided_review"]["posted"], False)

        # COORD_VIEW_ONLY=1 prevents writing runtime/review-bundle.json.
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
            dry_run=False,
        )
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            _, _, _, _ = self._run_reading_guide(pr_num=42, head_oid=head1, extra_args=["--post"])
        self.assertFalse(
            bundle_file.exists(), "COORD_VIEW_ONLY=1 must not write review-bundle.json"
        )

    def test_ac3_untrusted_marker_spoof_not_patched_and_unset_url_skips(self) -> None:
        head1 = self._seed_wave_branch()

        # When guided_review_url is unset or blank, zero guided-review comments are posted.
        write_config(self.repo, delivery_mode="wave_preview", guided_review_url="   ")
        _, pay_unset, writes_unset, _ = self._run_reading_guide(
            pr_num=42, head_oid=head1, extra_args=["--post"]
        )
        guided_unset = [w for w in writes_unset if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(guided_unset, [])
        self.assertIn("guided_review", pay_unset)
        self.assertEqual(pay_unset["guided_review"]["posted"], False)

        # Untrusted commenter spoofing the marker (or mid-body mention) must NOT be PATCHed.
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
        )
        existing_comments = [
            {
                "id": 901,
                "user": {"login": "random-outsider"},
                "author_association": "NONE",
                "created_at": "2026-12-20T00:01:00Z",
                "body": f"{LINK_MARKER}\nSpoofed link",
            },
            {
                "id": 902,
                "user": {"login": "leaddev"},
                "author_association": "OWNER",
                "created_at": "2026-12-20T00:02:00Z",
                "body": f"Quoting marker mid-body:\n{LINK_MARKER}\n",
            },
        ]
        _, pay_spoof, writes_spoof, _ = self._run_reading_guide(
            pr_num=42,
            head_oid=head1,
            issue_comments=existing_comments,
            extra_args=["--post"],
        )
        guided_spoof = [w for w in writes_spoof if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_spoof), 1)
        self.assertEqual(guided_spoof[0]["method"], "POST", "Must POST fresh, never PATCH spoofed")
        self.assertNotIn(pay_spoof["guided_review"]["comment_id"], {901, 902})

        # Fail closed when /user is unavailable (viewer_login=None): still refuse untrusted 901.
        _, pay_nologin, writes_nologin, _ = self._run_reading_guide(
            pr_num=42,
            head_oid=head1,
            issue_comments=[existing_comments[0]],
            viewer_login=None,
            extra_args=["--post"],
        )
        guided_nologin = [w for w in writes_nologin if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_nologin), 1)
        self.assertEqual(
            guided_nologin[0]["method"],
            "POST",
            "Without viewer login, untrusted NONE comment must never be PATCHed",
        )
        self.assertNotEqual(pay_nologin["guided_review"]["comment_id"], 901)

    def test_ac3_promote_ready_happy_path_non_fatal_and_escapes_marker(self) -> None:
        # escapes.py recognizes guided-pr-review-link as an automated coordinator comment.
        self.assertIsNotNone(
            self.cli.AGENT_COMMENT_MARKER_RE.search(
                f"{LINK_MARKER}\n## Guided PR Review\n\nPlease fix nothing.\n"
            ),
            "AGENT_COMMENT_MARKER_RE must recognize <!-- guided-pr-review-link -->",
        )

        head1 = self._seed_wave_branch()
        record_gate_pass(self.repo, head1, issue=501)
        bundle_file = self.repo / ".agents" / "coordinator" / "runtime" / "review-bundle.json"

        # 1. Happy path: promote-ready posts guided comment once, writes runtime bundle, returns ID.
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
        )
        _, res1, writes1, comments1 = self._run_promote_ready(
            pr_num=42, issue_num=501, head_sha=head1
        )
        self.assertTrue(res1["promoted"])
        self.assertTrue(bundle_file.is_file())
        self.assertIn("guided_review", res1)
        self.assertEqual(res1["guided_review"]["posted"], True)
        self.assertEqual(res1["guided_review"]["comment_action"], "created")
        cid = res1["guided_review"]["comment_id"]
        self.assertIsInstance(cid, int)
        self.assertEqual(
            res1["guided_review"]["url"],
            "https://review.example.com/review/acme-org/widget-api/pull/42",
        )
        guided_writes1 = [w for w in writes1 if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_writes1), 1)
        self.assertEqual(guided_writes1[0]["method"], "POST")

        # 2. Idempotent PATCH when existing guided comment is already on the PR.
        _, res2, writes2, _ = self._run_promote_ready(
            pr_num=42, issue_num=501, head_sha=head1, issue_comments=comments1
        )
        self.assertTrue(res2["promoted"])
        self.assertEqual(res2["guided_review"]["comment_action"], "updated")
        self.assertEqual(res2["guided_review"]["comment_id"], cid)
        guided_writes2 = [w for w in writes2 if w["body"].lstrip().startswith(LINK_MARKER)]
        self.assertEqual(len(guided_writes2), 1)
        self.assertEqual(guided_writes2[0]["method"], "PATCH")

        # 3. Clean skip when guided_review_url is unset.
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            delivery_mode="wave_preview",
        )
        _, res_unset, writes_unset, _ = self._run_promote_ready(
            pr_num=42, issue_num=501, head_sha=head1
        )
        self.assertTrue(res_unset["promoted"])
        self.assertEqual(res_unset["guided_review"]["posted"], False)
        self.assertEqual(
            [w for w in writes_unset if w["body"].lstrip().startswith(LINK_MARKER)], []
        )

        # 4. Non-fatal when guided comment write errors during promote-ready.
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
        )
        _, res_err, _, _ = self._run_promote_ready(
            pr_num=42, issue_num=501, head_sha=head1, fail_on_guided_write=True
        )
        self.assertTrue(res_err["promoted"])
        self.assertEqual(res_err["guided_review"]["posted"], False)
        self.assertIn("simulated guided comment failure", res_err["guided_review"].get("error", ""))

    def test_245_guided_review_enabled_toggle_skips_lookup_and_publish(self) -> None:
        """#245: guided_review_enabled=false or unset guided_review_url skips lookup and publish."""
        head1 = self._seed_wave_branch()
        rg = sys.modules["coord_lib.reading_guide"]
        bundle_file = self.repo / ".agents" / "coordinator" / "runtime" / "review-bundle.json"
        trusted_existing = [
            {
                "id": 905,
                "user": {"login": "leaddev"},
                "author_association": "OWNER",
                "created_at": "2026-12-20T00:01:00Z",
                "body": f"{LINK_MARKER}\n## Guided PR Review\n",
            }
        ]
        url = "https://review.example.com"
        cases: list[tuple[str, dict[str, Any], bool]] = [
            ("enabled false", {"guided_review_url": url, "guided_review_enabled": False}, False),
            (
                "enabled 'false' string",
                {"guided_review_url": url, "guided_review_enabled": "false"},
                False,
            ),
            ("url unset", {}, False),
            (
                "url blank, enabled true",
                {"guided_review_url": "  ", "guided_review_enabled": True},
                False,
            ),
            ("enabled omitted defaults on", {"guided_review_url": url}, True),
            ("enabled true", {"guided_review_url": url, "guided_review_enabled": True}, True),
        ]
        for label, extra, expect_active in cases:
            with self.subTest(label):
                if bundle_file.exists():
                    bundle_file.unlink()
                write_config(self.repo, delivery_mode="wave_preview", **extra)
                find_spy = mock.Mock(wraps=rg.find_existing_guided_review_comment_id)
                publish_spy = mock.Mock(wraps=rg.publish_guided_review_handoff)
                with (
                    mock.patch.object(rg, "find_existing_guided_review_comment_id", find_spy),
                    mock.patch.object(rg, "publish_guided_review_handoff", publish_spy),
                ):
                    _, pay, writes, _ = self._run_reading_guide(
                        pr_num=42,
                        head_oid=head1,
                        issue_comments=[dict(c) for c in trusted_existing],
                        extra_args=["--post"],
                    )
                guided = [w for w in writes if w["body"].lstrip().startswith(LINK_MARKER)]
                if expect_active:
                    self.assertEqual(find_spy.call_count, 1)
                    self.assertEqual(publish_spy.call_count, 1)
                    self.assertEqual(len(guided), 1)
                    self.assertEqual(pay["guided_review"]["comment_action"], "updated")
                    continue
                self.assertEqual(find_spy.call_count, 0, "lookup must be skipped")
                self.assertEqual(publish_spy.call_count, 0, "publish must be skipped")
                self.assertEqual(guided, [])
                self.assertFalse(bundle_file.exists())
                self.assertIsNone(pay["existing_guided_review_comment_id"])
                self.assertIsNone(pay["guided_review_url"])
                self.assertEqual(pay["guided_review"]["posted"], False)
                self.assertEqual(pay["guided_review"]["comment_action"], "skipped")
                self.assertIsNone(pay["guided_review"]["url"])

    def test_245_promote_ready_respects_guided_review_enabled_false(self) -> None:
        head1 = self._seed_wave_branch()
        record_gate_pass(self.repo, head1, issue=501)
        bundle_file = self.repo / ".agents" / "coordinator" / "runtime" / "review-bundle.json"
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
            guided_review_enabled=False,
        )
        _, res, writes, _ = self._run_promote_ready(pr_num=42, issue_num=501, head_sha=head1)
        self.assertTrue(res["promoted"])
        self.assertEqual(res["guided_review"]["posted"], False)
        self.assertEqual(res["guided_review"]["comment_action"], "skipped")
        self.assertEqual([w for w in writes if w["body"].lstrip().startswith(LINK_MARKER)], [])
        self.assertFalse(bundle_file.exists())

    def test_245_publish_handoff_returns_skipped_when_disabled(self) -> None:
        mod = self._load_bundle_module()
        remote = mock.Mock(repo_slug="acme-org/widget-api", host="github.com")
        remote.owner, remote.name = "acme-org", "widget-api"
        for cfg in (
            {"guided_review_url": "https://review.example.com", "guided_review_enabled": False},
            {"guided_review_url": "https://review.example.com", "guided_review_enabled": "off"},
            {"guided_review_enabled": True},
        ):
            bundle = self.repo / ".agents" / "coordinator" / "runtime" / "review-bundle.json"
            bundle.unlink(missing_ok=True)
            with self.subTest(cfg=cfg), mock.patch.object(self.cli, "run_gh_cli") as gh:
                res = mod.publish_guided_review_handoff(
                    self.repo, cfg, remote, "gh", 42, {"schema_version": "1.0"}, 905
                )
                self.assertEqual(res["comment_action"], "skipped")
                self.assertEqual(res["posted"], False)
                self.assertIsNone(res["url"])
                gh.assert_not_called()
                self.assertFalse(bundle.exists())

    def test_245_readme_documents_guided_review_enabled(self) -> None:
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        row = next(
            (ln for ln in readme.splitlines() if ln.startswith('| `"guided_review_enabled"`')), ""
        )
        self.assertTrue(row, "README.md config table must document guided_review_enabled")
        self.assertIn("true", row)
        self.assertIn("false", row)

    def test_ac4_scrubs_local_paths_secrets_and_env_tokens_from_bundle_and_comment(self) -> None:
        head_sha = self._seed_wave_branch()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
        )
        fake_ghp = "ghp_" + ("0" * 36)
        fake_env_key = "test-gemini-placeholder-987654321"
        repo_abs_file = f"{self.repo}/src/auth/session.py"
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        (rt / "wave_brief.json").write_text(
            json.dumps(
                {
                    "head_sha": head_sha,
                    "wave": 2,
                    "executive_summary": (
                        f"Checked {repo_abs_file} and /home/alice/private/key.pem "
                        f"and C:\\Users\\alice\\secrets.txt with Bearer test-bearer-placeholder-42 "
                        f"and {fake_ghp} and https://alice:test-secret@hook.example.com/cb "
                        f"and {fake_env_key}"
                    ),
                    "human_judgment_callouts": [
                        f"Verify file://{self.repo}/src/payments/retry.py token=test-inline-secret"
                    ],
                    "preview_walkthrough": ["Check /tmp/local-worktree-999/out.log"],
                }
            ),
            encoding="utf-8",
        )

        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": fake_env_key}):
            _, payload, writes, _ = self._run_reading_guide(
                pr_num=42, head_oid=head_sha, extra_args=["--post"]
            )

        bundle_file = rt / "review-bundle.json"
        self.assertTrue(bundle_file.is_file())
        disk_text = bundle_file.read_text(encoding="utf-8")
        guided_body = next(w["body"] for w in writes if w["body"].lstrip().startswith(LINK_MARKER))

        for leaked in (
            str(self.repo),
            "/home/alice/private/key.pem",
            "C:\\Users\\alice\\secrets.txt",
            "file://",
            "/tmp/local-worktree-999",
            fake_ghp,
            "test-bearer-placeholder-42",
            "alice:test-secret@",
            "test-inline-secret",
            fake_env_key,
        ):
            self.assertNotIn(leaked, disk_text, f"Leaked {leaked!r} in review-bundle.json")
            self.assertNotIn(leaked, guided_body, f"Leaked {leaked!r} in PR comment")

        # Repo-relative file name inside repo_root is preserved cleanly rather than mangled.
        self.assertIn("src/auth/session.py", payload["review_bundle"]["summary"])

        # Direct sanitizer checks: rejects traversal/absolute paths and caps comment size.
        mod = self._load_bundle_module()
        dirty = {
            "schema_version": "1.0",
            "source": "wave_preview",
            "repo": "acme-org/widget-api",
            "pr_number": 42,
            "base_ref": "main",
            "head_ref": "preview/wave-2",
            "title": "Test",
            "summary": "ok",
            "focus_guide": [],
            "line_breakdown": {
                "prod_added": 1,
                "prod_deleted": 0,
                "test_added": 0,
                "test_deleted": 0,
                "style_added": 0,
                "style_deleted": 0,
                "other_added": 0,
                "other_deleted": 0,
            },
            "files": [
                {
                    "path": "../outside/secret.py",
                    "status": "modified",
                    "additions": 1,
                    "deletions": 0,
                    "tier": "skim",
                    "reasons": ["x" * 1000] * 80,
                },
                {
                    "path": "/etc/passwd",
                    "status": "modified",
                    "additions": 1,
                    "deletions": 0,
                    "tier": "must_read",
                },
                {
                    "path": "src/clean.py",
                    "status": "modified",
                    "additions": 1,
                    "deletions": 0,
                    "tier": "must_read",
                    "reasons": ["r" * 400] * 200,
                },
            ],
            "hotspots": ["../outside/secret.py", "/etc/passwd", "src/clean.py"],
            "findings": [],
        }
        cleaned = mod.sanitize_portable_bundle(dirty, repo_root=self.repo)
        self.assertEqual([f["path"] for f in cleaned["files"]], ["src/clean.py"])
        self.assertEqual(cleaned["hotspots"], ["src/clean.py"])
        comment = mod.format_guided_review_comment(
            "https://review.example.com", "acme-org/widget-api", 42, cleaned
        )
        self.assertLessEqual(len(comment), 60_000, "PR comment must stay safely under GitHub limit")
        _, decoded = _extract_embedded_bundle_from_comment(comment)
        self.assertEqual(decoded["files"][0]["path"], "src/clean.py")

    def test_ac8_docs_document_guided_review_handoff_and_keep_hygiene(self) -> None:
        wave_doc = (REPO_ROOT / "docs" / "wave-review.md").read_text(encoding="utf-8")
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        for token in (
            "guided_review_url",
            "review-bundle.json",
            "Open Guided Review",
            "guided-review serve",
        ):
            self.assertIn(token, wave_doc, f"docs/wave-review.md must document {token}")
            self.assertIn(token, readme, f"README.md must document {token}")
        # Docs must no longer claim the sidecar renders embedded diff viewer / inline comments.
        self.assertNotIn("Click `+` on any diff line", wave_doc)
        self.assertNotIn("inline diff with `+` line comments", wave_doc)
        self.assertIn("docs/code-map.md", readme)

    def test_round1_b1_unlinked_pr_does_not_leak_historical_findings_or_out_of_pr_hotspots(
        self,
    ) -> None:
        # Seed historical transitions.jsonl rows from unrelated past issues (#101, #202).
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        historical = [
            {
                "seq": 1,
                "ts": "2026-12-01T00:00:00Z",
                "issue": 101,
                "event": "ADV_CHANGES_NEEDED",
                "origin": "CODE_BUG",
                "round": 1,
                "file": "src/payments/legacy.py",
                "reason": "CODE_BUG: Old issue 101 bug in src/payments/legacy.py.",
            },
            {
                "seq": 2,
                "ts": "2026-12-02T00:00:00Z",
                "issue": 202,
                "event": "ADV_CHANGES_NEEDED",
                "origin": "CODE_BUG",
                "round": 1,
                "file": "src/auth/old_guard.py",
                "reason": "CODE_BUG: Old issue 202 bug in src/auth/old_guard.py.",
            },
        ]
        (rt / "transitions.jsonl").write_text(
            "\n".join(json.dumps(r) for r in historical) + "\n",
            encoding="utf-8",
        )
        write_config(
            self.repo,
            delivery_mode="github_pr",
            guided_review_url="https://review.example.com",
        )
        # Unlinked traditional PR (no Closes #N in body, no ticket IDs in commit messages).
        git(self.repo, "checkout", "-b", "docs/readme-update")
        (self.repo / "README.md").write_text("# Updated docs\n", encoding="utf-8")
        git(self.repo, "add", "README.md")
        git(self.repo, "commit", "-m", "docs: update README")
        head_sha = git(self.repo, "rev-parse", "HEAD")

        _, payload, _, _ = self._run_reading_guide(
            pr_num=77,
            head_ref="docs/readme-update",
            head_oid=head_sha,
            pr_title="docs: update README",
            pr_body="Plain docs tweak with no linked ticket.",
        )
        bundle = payload["review_bundle"]
        self.assertEqual(bundle["findings"], [], "Unlinked PR must not inherit historical findings")
        self.assertEqual(bundle["hotspots"], [], "Unlinked PR must not inherit historical hotspots")

        # Linked PR for #101 whose changed files do NOT include src/payments/legacy.py must NOT
        # put out-of-PR file src/payments/legacy.py into hotspots.
        mod = self._load_bundle_module()
        linked_bundle = mod.build_portable_review_bundle(
            self.repo,
            {"delivery_mode": "github_pr"},
            source="github",
            repo_slug="acme-org/widget-api",
            base_ref="main",
            head_ref="feat/101-other",
            head_sha=head_sha,
            title="Touch unrelated file (#101)",
            raw_files=[
                {"path": "src/other.py", "status": "modified", "additions": 3, "deletions": 0}
            ],
            file_texts={},
            file_tickets={"src/other.py": [101]},
            ticket_ids={101},
            pr_number=78,
        )
        self.assertNotIn("src/payments/legacy.py", linked_bundle["hotspots"])

    def test_round1_b2_scrubs_all_uri_credentials_custom_repo_roots_volumes_and_allowlists(
        self,
    ) -> None:
        mod = self._load_bundle_module()
        custom_root = Path("/workspace/custom-ci-dir")
        custom_worktree = Path("/srv/linked-worktree-99")
        dirty = {
            "schema_version": "1.0",
            "source": "bad-source-secret-leak",
            "repo": "../evil",
            "pr_number": 42,
            "base_ref": "main",
            "head_ref": "feat/test",
            "title": (
                "Check https://test-pat-placeholder@github.com/org/repo "
                "and https://:test-empty-pass@api.example.com/v1"
            ),
            "summary": (
                "DB postgres://admin:test-db-pass@db.local/prod "
                "cache redis://:test-redis-pass@cache.local:6379/0 "
                "ssh://deploy:test-ssh-pass@host.local/repo.git "
                "mac /Volumes/Data/secrets.txt "
                "ci /workspace/custom-ci-dir/src/a.py "
                "wt /srv/linked-worktree-99/src/b.py "
                "keep https://example.com/help?contact=support@example.com"
            ),
            "focus_guide": ["Inspect /workspace/custom-ci-dir/src/a.py"],
            "files": [
                {
                    "path": "src/a.py",
                    "status": "modified",
                    "additions": 2,
                    "deletions": 1,
                    "tier": "injected-tier-secret",
                }
            ],
            "hotspots": [],
            "findings": [
                {
                    "severity": "injected-severity-secret",
                    "title": "Finding",
                    "detail": "Look at /Volumes/Data/secrets.txt",
                    "resolved": False,
                }
            ],
        }
        cleaned = mod.sanitize_portable_bundle(
            dirty, repo_root=custom_root, extra_roots=(custom_worktree,)
        )
        self.assertEqual(cleaned["source"], "wave_preview")
        self.assertEqual(cleaned["repo"], "local/repo")
        self.assertEqual(cleaned["files"][0]["tier"], "skim")
        self.assertEqual(cleaned["findings"][0]["severity"], "medium")
        serialized = json.dumps(cleaned)
        for forbidden in (
            "test-pat-placeholder",
            "test-empty-pass",
            "test-db-pass",
            "test-redis-pass",
            "test-ssh-pass",
            "/Volumes/Data",
            "/workspace/custom-ci-dir",
            "/srv/linked-worktree-99",
            "bad-source-secret-leak",
            "injected-tier-secret",
            "injected-severity-secret",
        ):
            self.assertNotIn(forbidden, serialized, f"Leaked {forbidden!r} in sanitized bundle")
        self.assertIn("src/a.py", cleaned["summary"])
        self.assertIn("src/b.py", cleaned["summary"])
        self.assertIn("https://example.com/help?contact=support@example.com", cleaned["summary"])

        # format_guided_review_comment passes repo_root & extra_roots through to sanitizer.
        comment = mod.format_guided_review_comment(
            "https://review.example.com",
            "acme-org/widget-api",
            42,
            dirty,
            repo_root=custom_root,
            extra_roots=(custom_worktree,),
        )
        self.assertNotIn("/workspace/custom-ci-dir", comment)
        self.assertNotIn("/srv/linked-worktree-99", comment)
        self.assertNotIn("test-pat-placeholder", comment)

    def test_round1_b3_compact_comment_enforces_budget_under_oversized_summary_guide_and_hotspots(
        self,
    ) -> None:
        mod = self._load_bundle_module()
        huge_summary = "Oversized summary sentence. " * 3000  # ~84,000 chars
        huge_guide = [f"Step {i}: " + ("guidance " * 300) for i in range(25)]
        huge_hotspots = [f"src/pkg_{i:04d}/module_{i:04d}.py" for i in range(1500)]
        huge_files = [
            {
                "path": f"src/pkg_{i:04d}/module_{i:04d}.py",
                "status": "modified",
                "additions": 2,
                "deletions": 1,
                "tier": "must_read" if i < 3 else "skim",
                "reasons": ["reason " * 40] * 5,
            }
            for i in range(600)
        ]
        huge_findings = [
            {
                "severity": "high" if i < 5 else "medium",
                "title": f"Finding {i} " + ("T" * 500),
                "detail": f"Detail {i} " + ("D" * 1000),
                "resolved": False,
            }
            for i in range(40)
        ]
        bundle = {
            "schema_version": "1.0",
            "source": "wave_preview",
            "repo": "acme-org/widget-api",
            "pr_number": 99,
            "base_ref": "main",
            "head_ref": "preview/wave-9",
            "title": "Huge PR " + ("X" * 1000),
            "summary": huge_summary,
            "focus_guide": huge_guide,
            "files": huge_files,
            "hotspots": huge_hotspots,
            "findings": huge_findings,
        }
        comment = mod.format_guided_review_comment(
            "https://review.example.com", "acme-org/widget-api", 99, bundle
        )
        self.assertLessEqual(
            len(comment),
            mod.MAX_PR_COMMENT_CHARS,
            f"Comment length {len(comment)} exceeded cap {mod.MAX_PR_COMMENT_CHARS}",
        )
        _, decoded = _extract_embedded_bundle_from_comment(comment)
        self.assertEqual(decoded["schema_version"], "1.0")
        self.assertEqual(decoded["line_breakdown"]["prod_added"], 1200)
        # Must-read files should be preserved ahead of skim files when summary/guide trimmed first.
        self.assertTrue(
            any(f["path"] == "src/pkg_0000/module_0000.py" for f in decoded["files"]),
            "Must-read file should be retained when narrative fields are compacted first",
        )
        # Tight budget exercises every compaction stage including final string truncation.
        tiny_json = mod._compact_bundle_for_comment(mod.sanitize_portable_bundle(bundle), 512)
        self.assertLessEqual(len(tiny_json), 512)
        parsed_tiny = json.loads(tiny_json)
        self.assertEqual(parsed_tiny["schema_version"], "1.0")

    def test_round1_b2_macos_private_prefix_and_symlinked_repo_root_preserve_relative_paths(
        self,
    ) -> None:
        mod = self._load_bundle_module()
        # 1. macOS /var -> /private/var symlink spelling: resolved repo_root starts with
        # /private/var/... while text references /var/... (and vice versa).
        macos_resolved = Path("/private/var/folders/ab/cd1234/T/tmp-repo")
        macos_bundle = {
            "schema_version": "1.0",
            "source": "wave_preview",
            "repo": "acme-org/widget-api",
            "pr_number": 42,
            "base_ref": "main",
            "head_ref": "preview/wave-2",
            "title": "macOS path check",
            "summary": (
                "Checked /var/folders/ab/cd1234/T/tmp-repo/src/auth/session.py "
                "and file:///var/folders/ab/cd1234/T/tmp-repo/src/payments/retry.py "
                "and /private/var/folders/ab/cd1234/T/tmp-repo/src/billing/hooks.py"
            ),
            "focus_guide": [
                "Inspect /var/folders/ab/cd1234/T/tmp-repo/src/auth/session.py",
            ],
            "files": [],
            "hotspots": [],
            "findings": [],
        }
        cleaned_mac = mod.sanitize_portable_bundle(macos_bundle, repo_root=macos_resolved)
        self.assertIn("src/auth/session.py", cleaned_mac["summary"])
        self.assertIn("src/payments/retry.py", cleaned_mac["summary"])
        self.assertIn("src/billing/hooks.py", cleaned_mac["summary"])
        self.assertNotIn("/var/folders/ab/cd1234", cleaned_mac["summary"])
        self.assertNotIn("/private/var/folders/ab/cd1234", cleaned_mac["summary"])
        mac_comment = mod.format_guided_review_comment(
            "https://review.example.com",
            "acme-org/widget-api",
            42,
            macos_bundle,
            repo_root=macos_resolved,
        )
        self.assertIn("src/auth/session.py", mac_comment)
        self.assertNotIn("/var/folders/ab/cd1234", mac_comment)

        # 2. Real symlinked repo_root exercised end-to-end on Linux/macOS through CLI commands.
        head_sha = self._seed_wave_branch()
        write_config(
            self.repo,
            delivery_mode="wave_preview",
            guided_review_url="https://review.example.com",
        )
        symlink_repo = self.repo.parent / "symlink-repo-alias"
        symlink_repo.symlink_to(self.repo)
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        (rt / "wave_brief.json").write_text(
            json.dumps(
                {
                    "head_sha": head_sha,
                    "wave": 2,
                    "executive_summary": (
                        f"Checked {symlink_repo}/src/auth/session.py and "
                        f"file://{symlink_repo}/src/payments/retry.py"
                    ),
                    "human_judgment_callouts": [
                        f"Review {symlink_repo}/src/billing/hooks.py carefully."
                    ],
                }
            ),
            encoding="utf-8",
        )
        _, payload, writes, _ = self._run_reading_guide(
            pr_num=42,
            head_oid=head_sha,
            extra_args=["--post"],
            repo_dir_arg=symlink_repo,
        )
        summary = payload["review_bundle"]["summary"]
        self.assertIn("src/auth/session.py", summary)
        self.assertIn("src/payments/retry.py", summary)
        self.assertNotIn(str(symlink_repo), summary)
        self.assertNotIn(str(self.repo), summary)
        guided_body = next(w["body"] for w in writes if w["body"].lstrip().startswith(LINK_MARKER))
        self.assertIn("src/auth/session.py", guided_body)
        self.assertNotIn(str(symlink_repo), guided_body)

        code_w, out_w, err_w = run_cli(
            self.cli, ["--repo-dir", str(symlink_repo), "wave-review", "--wave", "2", "--json"]
        )
        self.assertEqual(code_w, 0, err_w)
        wave_summary = json.loads(out_w)["review_bundle"]["summary"]
        self.assertIn("src/auth/session.py", wave_summary)
        self.assertNotIn(str(symlink_repo), wave_summary)


if __name__ == "__main__":
    unittest.main()
