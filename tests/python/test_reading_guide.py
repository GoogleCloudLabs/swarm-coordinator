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

"""Tests for Issue #1: reviewer reading guide command, formatting, and promote-ready integration."""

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
    pr_node,
    record_gate_pass,
    review_comment,
    run_cli,
    set_origin_main,
    write_config,
)

MARKER = "<!-- swarm-coordinator:reading-guide -->"
LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nVerified all checks."
CHANGES_TMPL = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: {origin}\n\n**Blocking Issues**\n{issues}\n"
)


def _page_number(endpoint: str) -> int:
    match = re.search(r"[?&]page=(\d+)", endpoint)
    return int(match.group(1)) if match else 1


def _parse_gh_api_write(gh_args: list[str]) -> tuple[str, str, str]:
    """Extract (HTTP_METHOD, endpoint, body_text) from a mocked `gh` CLI invocation."""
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
        if arg in {"--input", "--body-file"} and i + 1 < len(gh_args):
            raw_path = gh_args[i + 1]
            i += 2
            content = Path(raw_path).read_text(encoding="utf-8")
            if arg == "--input":
                try:
                    parsed = json.loads(content)
                    body_val = str(parsed.get("body") or "")
                except json.JSONDecodeError:
                    body_val = content
            else:
                body_val = content
            continue
        i += 1
    return method, endpoint, body_val


class ReadingGuideBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])
        git(self.repo, "checkout", "-q", "-b", "feat/1-change")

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
        pr_title: str = "feat: add reading guide (#1)",
        pr_body: str = "Closes #1",
        head_oid: str | None = None,
        pr_files: list[dict[str, Any]] | None = None,
        issue_comments: list[dict[str, Any]] | None = None,
        ticket_issue: dict[str, Any] | None = None,
        extra_args: list[str] | None = None,
    ) -> tuple[int, dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
        sha = head_oid or git(self.repo, "rev-parse", "HEAD")
        files_payload = pr_files if pr_files is not None else self._pr_files_from_git()
        comments_store = list(issue_comments or [])
        api_writes: list[dict[str, Any]] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint.endswith(f"/pulls/{pr_num}"):
                return {
                    "number": pr_num,
                    "title": pr_title,
                    "body": pr_body,
                    "draft": False,
                    "state": "open",
                    "head": {"sha": sha, "ref": "feat/1-change"},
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
                if ticket_issue and int(ticket_issue["number"]) == num:
                    return ticket_issue
                return {
                    "number": num,
                    "title": f"Issue #{num}",
                    "body": "## Acceptance checks\n1. Default acceptance check.\n",
                }
            raise RuntimeError(f"Unexpected GET endpoint: {endpoint}")

        def fake_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            if "/issues/comments/" in endpoint and method == "PATCH":
                cid = int(endpoint.rsplit("/", 1)[-1])
                api_writes.append({"method": "PATCH", "endpoint": endpoint, "body": body_val})
                for cm in comments_store:
                    if cm.get("id") == cid:
                        cm["body"] = body_val
                        return json.dumps(cm)
                return json.dumps({"id": cid, "body": body_val})
            if endpoint.endswith(f"/issues/{pr_num}/comments") and method == "POST":
                new_id = max([int(c.get("id") or 0) for c in comments_store] + [500]) + 1
                new_cm = {"id": new_id, "body": body_val, "user": {"login": "leaddev"}}
                comments_store.append(new_cm)
                api_writes.append({"method": "POST", "endpoint": endpoint, "body": body_val})
                return json.dumps(new_cm)
            api_writes.append({"method": method, "endpoint": endpoint, "body": body_val})
            return json.dumps({"ok": True})

        argv = [
            "--repo-dir",
            str(self.repo),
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
        if "--post" not in (extra_args or []):
            self.assertEqual(api_writes, [])
        return code, json.loads(out), api_writes, comments_store


class AcceptanceCheckTests(ReadingGuideBase):
    def test_ac1_promote_ready_posts_once_skips_dry_run_and_updates_in_place(self) -> None:
        head1 = commit_file(self.repo, "src/app.py", "def run():\n    return 1\n", "feat: app")
        record_gate_pass(self.repo, head1, issue=1)
        node1 = pr_node(
            10,
            head1,
            is_draft=True,
            files=["src/app.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head1[:7]), at="2026-11-07T12:00:00Z")
            ],
        )
        comments_store: list[dict[str, Any]] = [
            {
                "id": 100,
                "user": {"login": "leaddev"},
                "created_at": "2026-11-07T12:00:00Z",
                "body": LGTM_TMPL.format(k=1, sha=head1[:7]),
            }
        ]
        gh_calls: list[list[str]] = []
        api_writes: list[dict[str, Any]] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint.endswith("/pulls/10"):
                return {
                    "number": 10,
                    "title": "feat: change (#1)",
                    "body": "Closes #1",
                    "draft": False,
                    "head": {"sha": git(self.repo, "rev-parse", "HEAD"), "ref": "feat/1-change"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if "/pulls/10/files" in endpoint:
                return self._pr_files_from_git() if _page_number(endpoint) == 1 else []
            if "/issues/10/comments" in endpoint:
                return comments_store if _page_number(endpoint) == 1 else []
            if endpoint.endswith("/issues/1"):
                return {"number": 1, "title": "App", "body": "1. Run works.\n"}
            return {}

        def fake_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            gh_calls.append(list(gh_args))
            if gh_args[:2] == ["pr", "ready"]:
                return ""
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            if "/issues/comments/" in endpoint and method == "PATCH":
                cid = int(endpoint.rsplit("/", 1)[-1])
                api_writes.append({"method": "PATCH", "endpoint": endpoint, "body": body_val})
                for cm in comments_store:
                    if cm["id"] == cid:
                        cm["body"] = body_val
                return json.dumps({"id": cid, "body": body_val})
            if endpoint.endswith("/issues/10/comments") and method == "POST":
                api_writes.append({"method": "POST", "endpoint": endpoint, "body": body_val})
                new_cm = {"id": 901, "body": body_val, "user": {"login": "leaddev"}}
                comments_store.append(new_cm)
                return json.dumps(new_cm)
            return ""

        # dry_run skips all GitHub writes (including reading-guide comment).
        write_config(self.repo, settle_seconds=0, default_reviewers=[], dry_run=True)
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node1], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_dry, _, err_dry = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "10",
                    "--issue",
                    "1",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(code_dry, 0, err_dry)
        self.assertEqual(gh_calls, [])
        self.assertEqual(api_writes, [])
        self.assertEqual(len([c for c in comments_store if MARKER in c["body"]]), 0)

        # Non-dry-run promote-ready posts exactly 1 reading-guide comment via POST.
        write_config(self.repo, settle_seconds=0, default_reviewers=[], dry_run=False)
        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node1], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_real, out_real, err_real = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "10",
                    "--issue",
                    "1",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(code_real, 0, err_real)
        self.assertTrue(json.loads(out_real)["promoted"])
        self.assertEqual(len(api_writes), 1)
        self.assertEqual(api_writes[0]["method"], "POST")
        self.assertEqual(api_writes[0]["endpoint"], "repos/acme-org/widget-api/issues/10/comments")
        guide_comments = [c for c in comments_store if MARKER in c["body"]]
        self.assertEqual(len(guide_comments), 1)
        first_comment_id = guide_comments[0]["id"]

        # New head commit + reading-guide --post updates the SAME comment via PATCH.
        head2 = commit_file(
            self.repo,
            "src/app.py",
            "def run():\n    return 2\n\ndef extra():\n    return 3\n",
            "feat: update",
        )
        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code_upd, out_upd, err_upd = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "10", "--post", "--json"],
            )
        self.assertEqual(code_upd, 0, err_upd)
        payload_upd = json.loads(out_upd)
        self.assertEqual(payload_upd["comment_action"], "updated")
        self.assertEqual(payload_upd["comment_id"], first_comment_id)
        self.assertEqual(payload_upd["head_oid"], head2)
        self.assertEqual(len(api_writes), 2)
        self.assertEqual(api_writes[1]["method"], "PATCH")
        self.assertEqual(
            api_writes[1]["endpoint"],
            f"repos/acme-org/widget-api/issues/comments/{first_comment_id}",
        )
        guide_comments_after = [c for c in comments_store if MARKER in c["body"]]
        self.assertEqual(len(guide_comments_after), 1)
        self.assertEqual(guide_comments_after[0]["id"], first_comment_id)

    def test_ac1_direct_post_leaves_existing_comments_and_promote_survives_api_error(self) -> None:
        head1 = commit_file(self.repo, "src/app.py", "x = 1\n", "app")
        record_gate_pass(self.repo, head1, issue=1)
        existing_comments = [
            {"id": 50, "user": {"login": "alice"}, "body": "Looks promising!"},
        ]
        _, posted, writes, store = self._run_reading_guide(
            issue_comments=existing_comments,
            extra_args=["--post"],
        )
        self.assertTrue(posted["posted"])
        self.assertEqual(posted["comment_action"], "created")
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0]["method"], "POST")
        self.assertEqual(writes[0]["endpoint"], "repos/acme-org/widget-api/issues/10/comments")
        self.assertEqual(len(store), 2)
        self.assertEqual(store[0]["body"], "Looks promising!")

        # promote-ready remains non-blocking if comment API fails: records reading_guide_error.
        node1 = pr_node(
            10,
            head1,
            is_draft=True,
            files=["src/app.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head1[:7]), at="2026-11-07T12:00:00Z")
            ],
        )

        def fail_comment_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            if gh_args[:2] == ["pr", "ready"]:
                return ""
            raise RuntimeError("502 Bad Gateway")

        def ok_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint.endswith("/pulls/10"):
                return {
                    "number": 10,
                    "title": "feat: change (#1)",
                    "body": "Closes #1",
                    "draft": False,
                    "head": {"sha": head1, "ref": "feat/1-change"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if "/pulls/10/files" in endpoint:
                return self._pr_files_from_git() if _page_number(endpoint) == 1 else []
            if "/issues/10/comments" in endpoint:
                return []
            return {}

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node1], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=ok_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fail_comment_gh),
        ):
            code, out, err = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "10",
                    "--issue",
                    "1",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertTrue(payload["promoted"])
        self.assertIn("reading_guide_error", payload)
        self.assertIn("502 Bad Gateway", payload["reading_guide_error"])

    def test_ac1_marker_must_start_comment_prefers_login_and_finds_page2(self) -> None:
        head = commit_file(self.repo, "src/app.py", "x = 1\n", "app")
        page1_comments = [
            {
                "id": 100,
                "user": {"login": "reviewer"},
                "created_at": "2026-11-07T11:00:00Z",
                "body": f"Question: why does `{MARKER}` say this?",
            },
            *[
                {
                    "id": 101 + idx,
                    "user": {"login": "reviewer"},
                    "created_at": "2026-11-07T11:01:00Z",
                    "body": f"Comment {idx}",
                }
                for idx in range(99)
            ],
        ]
        page2_comments = [
            {
                "id": 200,
                "user": {"login": "other-user"},
                "created_at": "2026-11-07T12:00:00Z",
                "body": f"{MARKER}\n## Reviewer Reading Guide\nold other user",
            },
            {
                "id": 201,
                "user": {"login": "leaddev"},
                "created_at": "2026-11-07T13:00:00Z",
                "body": f"  \n{MARKER}\n## Reviewer Reading Guide\nleaddev guide",
            },
            {
                "id": 202,
                "user": {"login": "attacker"},
                "created_at": "2026-11-07T14:00:00Z",
                "body": f"Quoted later:\n> {MARKER}\nplease ignore",
            },
        ]
        writes: list[dict[str, Any]] = []

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint == "user":
                return {"login": "leaddev"}
            if endpoint.endswith("/pulls/10"):
                return {
                    "number": 10,
                    "title": "feat: app (#1)",
                    "body": "Closes #1",
                    "draft": False,
                    "head": {"sha": head, "ref": "feat/1-change"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if "/pulls/10/files" in endpoint:
                return self._pr_files_from_git() if _page_number(endpoint) == 1 else []
            if "/issues/10/comments" in endpoint:
                pg = _page_number(endpoint)
                if pg == 1:
                    return page1_comments
                if pg == 2:
                    return page2_comments
                return []
            if endpoint.endswith("/issues/1"):
                return {"number": 1, "title": "Issue #1", "body": ""}
            raise RuntimeError(f"Unexpected GET: {endpoint}")

        def fake_gh(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            writes.append({"method": method, "endpoint": endpoint, "body": body_val})
            return json.dumps({"id": 201, "body": body_val})

        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh),
        ):
            code, out, err = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "10", "--post", "--json"],
            )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["existing_comment_id"], 201)
        self.assertEqual(payload["comment_id"], 201)
        self.assertEqual(payload["comment_action"], "updated")
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0]["method"], "PATCH")
        self.assertEqual(writes[0]["endpoint"], "repos/acme-org/widget-api/issues/comments/201")

        # Single anchored comment authored by an outsider must NOT be PATCHed when login is known.
        outsider_comments = [
            {
                "id": 300,
                "user": {"login": "outsider"},
                "created_at": "2026-11-07T15:00:00Z",
                "body": f"{MARKER}\n## Reviewer Reading Guide\noutsider comment",
            }
        ]
        outsider_writes: list[dict[str, Any]] = []

        def fake_rest_outsider(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint == "user":
                return {"login": "leaddev"}
            if "/issues/10/comments" in endpoint:
                return outsider_comments if _page_number(endpoint) == 1 else []
            return fake_rest(_gh_cli, endpoint, **_kw)

        def fake_gh_outsider(_gh_cli: str, gh_args: list[str], **_kw: Any) -> str:
            method, endpoint, body_val = _parse_gh_api_write(gh_args)
            outsider_writes.append({"method": method, "endpoint": endpoint, "body": body_val})
            return json.dumps({"id": 301, "body": body_val})

        with (
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_outsider),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=fake_gh_outsider),
        ):
            code_o, out_o, err_o = run_cli(
                self.cli,
                ["--repo-dir", str(self.repo), "reading-guide", "--pr", "10", "--post", "--json"],
            )
        self.assertEqual(code_o, 0, err_o)
        payload_o = json.loads(out_o)
        self.assertIsNone(payload_o["existing_comment_id"])
        self.assertEqual(payload_o["comment_action"], "created")
        self.assertEqual(payload_o["comment_id"], 301)
        self.assertEqual(len(outsider_writes), 1)
        self.assertEqual(outsider_writes[0]["method"], "POST")
        self.assertEqual(
            outsider_writes[0]["endpoint"], "repos/acme-org/widget-api/issues/10/comments"
        )

    def test_ac2_size_breakdown_separates_four_buckets(self) -> None:
        # Commit initial file on main so branch edit includes both additions and deletions.
        git(self.repo, "checkout", "-q", "main")
        base_sha = commit_file(self.repo, "src/engine.py", "a = 1\nb = 2\n", "base engine")
        set_origin_main(self.repo, base_sha)
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(self.repo, "src/engine.py", "a = 10\nb = 2\nc = 3\nd = 4\n", "src +3/-1")
        commit_file(self.repo, "tests/test_engine.py", "t1 = 1\nt2 = 2\nt3 = 3\nt4 = 4\n", "test")
        commit_file(self.repo, "uv.lock", "pkg1\npkg2\npkg3\npkg4\npkg5\n", "lock")
        commit_file(self.repo, "web/package-lock.json", "l1\nl2\n", "nested lock")
        commit_file(self.repo, "web/app.min.js", "min1\nmin2\n", "gen")

        _, data, _, _ = self._run_reading_guide()
        sb = data["size_breakdown"]
        # src/engine.py: +3/-1 = 4 lines; uv.lock (5) + web/package-lock.json (2) = 7 lockfile.
        self.assertEqual(sb["source"], {"lines": 4, "files": 1})
        self.assertEqual(sb["tests"], {"lines": 4, "files": 1})
        self.assertEqual(sb["lockfiles"], {"lines": 7, "files": 2})
        self.assertEqual(sb["generated"], {"lines": 2, "files": 1})
        self.assertEqual(sb["total_lines"], 17)
        self.assertEqual(sb["total_files"], 5)
        self.assertIn("web/package-lock.json", data["sensitive_paths_matched"])
        by_path = {item["path"]: item for item in data["reading_order"]}
        self.assertEqual(by_path["web/package-lock.json"]["group"], "lockfiles_generated")
        md = data["markdown"]
        self.assertEqual(sb["product_code"], {"lines": 4, "files": 1})
        self.assertEqual(sb["test_pct"], 24)
        self.assertIn("4", md)
        self.assertIn("24%", md)
        self.assertNotIn("0 lockfile in 0 files", md)
        self.assertNotIn("0 generated in 0 files", md)
        top_section = md[md.index("## Reviewer Reading Guide") : md.index("\n### ")]
        self.assertIn("4", top_section)
        self.assertIn("24%", top_section)
        self.assertIn("tests", top_section.lower())

    def test_ac3_deterministic_reading_order_largest_first_and_safe_to_skip(self) -> None:
        commit_file(self.repo, "src/zeta.py", "x = 1\ny = 2\n", "tie z")
        commit_file(self.repo, "src/aardvark.py", "x = 1\ny = 2\n", "tie a")
        commit_file(
            self.repo, "src/big.py", "\n".join(f"x{i} = {i}" for i in range(10)) + "\n", "big src"
        )
        commit_file(self.repo, "src/auth/login.py", "u = 1\np = 2\n", "auth sensitive")
        commit_file(
            self.repo,
            "src/rbac/policy.py",
            "\n".join(f"r{i} = {i}" for i in range(6)) + "\n",
            "rbac sensitive",
        )
        commit_file(self.repo, "src/ui/panel.tsx", "export const P = () => null;\n", "ui")
        commit_file(self.repo, "docs/guide.md", "# Guide\nline 2\n", "docs")
        commit_file(self.repo, "tests/test_small.py", "a = 1\n", "small test")
        commit_file(
            self.repo,
            "tests/test_big.py",
            "\n".join(f"t{i} = {i}" for i in range(8)) + "\n",
            "big test",
        )
        commit_file(self.repo, "uv.lock", "\n".join(f"l{i}" for i in range(30)) + "\n", "lockfile")
        commit_file(
            self.repo,
            "proto/msg_pb2.py",
            "\n".join(f"g{i} = {i}" for i in range(12)) + "\n",
            "generated",
        )

        _, data, _, _ = self._run_reading_guide()
        expected_order = [
            "src/rbac/policy.py",
            "src/auth/login.py",
            "src/big.py",
            "src/aardvark.py",
            "src/zeta.py",
            "src/ui/panel.tsx",
            "docs/guide.md",
            "tests/test_big.py",
            "tests/test_small.py",
            "uv.lock",
            "proto/msg_pb2.py",
        ]
        self.assertEqual([item["path"] for item in data["reading_order"]], expected_order)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/rbac/policy.py"], "sensitive")
        self.assertEqual(groups["src/big.py"], "core_logic")
        self.assertEqual(groups["src/ui/panel.tsx"], "ui")
        self.assertEqual(groups["docs/guide.md"], "boilerplate_docs")
        self.assertEqual(groups["tests/test_big.py"], "tests")
        self.assertEqual(groups["uv.lock"], "lockfiles_generated")
        self.assertEqual(groups["proto/msg_pb2.py"], "lockfiles_generated")
        # Default uv.lock is STILL in sensitive_paths_matched for Issue #2 reuse.
        self.assertIn("uv.lock", data["sensitive_paths_matched"])

        md = data["markdown"]
        self.assertIn("### Sensitive files", md)
        self.assertIn("### Start here (core logic)", md)
        self.assertIn("### UI changes", md)
        self.assertIn(
            "<summary>Boilerplate, wiring, formatting and docs (1 file, safe to skim)</summary>",
            md,
        )
        self.assertIn("<summary>Tests (2 files,", md)
        self.assertIn(
            "<summary>Lockfiles and generated files (2 files, safe to skip)</summary>",
            md,
        )
        self.assertIn("safe to skip", md.lower())
        order_section = md[md.index("\n### ") :]
        positions = [order_section.index(path) for path in expected_order]
        self.assertEqual(positions, sorted(positions))

        # Custom sensitive_paths override promotes matched files (even lockfiles) into Group 1.
        write_config(self.repo, settle_seconds=0, default_reviewers=[], sensitive_paths=["uv.lock"])
        _, custom_data, _, _ = self._run_reading_guide()
        self.assertEqual(custom_data["reading_order"][0]["path"], "uv.lock")
        self.assertEqual(custom_data["reading_order"][0]["group"], "sensitive")

    def test_ac4_changes_after_last_adversarial_approval_all_states(self) -> None:
        sha1 = commit_file(self.repo, "src/core.py", "v = 1\n", "initial feat")
        commit_file(self.repo, "tests/test_core.py", "assert True\n", "core test")

        # State 1: No adversarial approval on record -> all changed files unreviewed.
        _, d_none, _, _ = self._run_reading_guide(issue_comments=[])
        self.assertEqual(d_none["changes_after_approval"]["status"], "no_approval")
        self.assertFalse(d_none["checks_status"]["all_clear"])
        self.assertIn("unreviewed by an agent", d_none["markdown"].lower())

        # State 2: head_oid matches latest adversarial approval -> collapses into All clear.
        lgtm1 = {
            "id": 1,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=1, sha=sha1[:7]),
        }
        # Re-resolve head to include test_core.py commit for LGTM.
        head_clean = git(self.repo, "rev-parse", "HEAD")
        lgtm_clean = {
            "id": 1,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=1, sha=head_clean[:7]),
        }
        _, d_clean, _, _ = self._run_reading_guide(issue_comments=[lgtm_clean])
        self.assertEqual(d_clean["changes_after_approval"]["status"], "unchanged")
        self.assertTrue(d_clean["checks_status"]["all_clear"])
        self.assertIn("all clear", d_clean["markdown"].lower())
        self.assertNotIn("### Changes after last adversarial approval", d_clean["markdown"])
        self.assertNotIn("### Past escapes on the same files", d_clean["markdown"])
        self.assertNotIn("human_escapes.jsonl", d_clean["markdown"])

        # State 3: Pure main merge after approval -> noted as pure main merge, collapses cleanly.
        git(self.repo, "checkout", "-q", "main")
        main_sha = commit_file(self.repo, "docs/changelog.md", "entry\n", "main update")
        set_origin_main(self.repo, main_sha)
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main")
        _, d_merge, _, _ = self._run_reading_guide(issue_comments=[lgtm_clean])
        self.assertEqual(d_merge["changes_after_approval"]["status"], "pure_main_merge")
        self.assertEqual(d_merge["changes_after_approval"]["files"], [])
        self.assertTrue(d_merge["checks_status"]["all_clear"])
        self.assertIn("all clear", d_merge["markdown"].lower())
        self.assertNotIn("docs/changelog.md", d_merge["markdown"])

        # State 4: Non-merge commits landed after approval -> opens section with exact file set.
        sha2 = commit_file(self.repo, "src/core.py", "v = 1\nw = 2\nz = 3\n", "post-lgtm edit")
        commit_file(self.repo, "src/helper.py", "h = 1\n", "post-lgtm add")
        _, d_edit, _, _ = self._run_reading_guide(issue_comments=[lgtm_clean])
        caa = d_edit["changes_after_approval"]
        self.assertEqual(caa["status"], "changed")
        self.assertFalse(d_edit["checks_status"]["all_clear"])
        by_path = {f["path"]: f for f in caa["files"]}
        self.assertEqual(set(by_path), {"src/core.py", "src/helper.py"})
        self.assertEqual(by_path["src/core.py"]["additions"], 2)
        self.assertEqual(by_path["src/helper.py"]["additions"], 1)
        self.assertIn("### Changes after last adversarial approval", d_edit["markdown"])
        self.assertIn("+2/-0", d_edit["markdown"])
        self.assertIn("+1/-0", d_edit["markdown"])

        # Two LGTM comments on different SHAs -> latest one (sha2) is chosen.
        lgtm2 = {
            "id": 2,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T13:00:00Z",
            "body": LGTM_TMPL.format(k=2, sha=sha2[:7]),
        }
        _, d_two, _, _ = self._run_reading_guide(issue_comments=[lgtm1, lgtm2])
        self.assertEqual(d_two["changes_after_approval"]["approved_oid"], sha2[:7])
        self.assertEqual(
            {f["path"] for f in d_two["changes_after_approval"]["files"]}, {"src/helper.py"}
        )

        # Approval recorded only in transitions.jsonl (ADV_REVIEW_CLEAN) -> honored.
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "transitions.jsonl").write_text(
            json.dumps(
                {
                    "seq": 1,
                    "ts": "2026-11-07T13:30:00Z",
                    "issue": 1,
                    "pr": 10,
                    "event": "ADV_REVIEW_CLEAN",
                    "head_oid": sha2,
                    "agent": "adv-rev-1",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        _, d_tx, _, _ = self._run_reading_guide(issue_comments=[])
        self.assertEqual(d_tx["changes_after_approval"]["status"], "changed")
        self.assertEqual(d_tx["changes_after_approval"]["approved_oid"], sha2[:7])
        self.assertEqual(
            {f["path"] for f in d_tx["changes_after_approval"]["files"]}, {"src/helper.py"}
        )

        # Missing commit locally + compare API failure -> explicit diff_unavailable note.
        missing_lgtm = {
            "id": 3,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T14:00:00Z",
            "body": LGTM_TMPL.format(k=3, sha="deadbeef"),
        }
        _, d_unavail, _, _ = self._run_reading_guide(issue_comments=[missing_lgtm])
        self.assertTrue(d_unavail["changes_after_approval"]["diff_unavailable"])
        self.assertIn("could not compute diff", d_unavail["markdown"].lower())

    def test_ac5_unmatched_source_filename_hint_and_zero_tests_case(self) -> None:
        commit_file(self.repo, "src/alpha.py", "a = 1\n", "alpha")
        commit_file(self.repo, "src/beta/calc.py", "b = 1\n", "beta")
        commit_file(self.repo, "src/delta.py", "d = 1\n", "delta")
        commit_file(self.repo, "web/gamma.ts", "export const g = 1;\n", "gamma")
        commit_file(self.repo, "docs/PRD.md", "# PRD\n", "docs")

        # Zero test files changed -> core logic files listed; docs excluded from missing-test list.
        _, d_zero, _, _ = self._run_reading_guide()
        self.assertTrue(d_zero["unmatched_source_files"]["zero_test_files_changed"])
        self.assertEqual(
            sorted(d_zero["unmatched_source_files"]["files"]),
            ["src/alpha.py", "src/beta/calc.py", "src/delta.py", "web/gamma.ts"],
        )
        self.assertIn("### Missing tests", d_zero["markdown"])
        missing_sec_zero = d_zero["markdown"][d_zero["markdown"].index("### Missing tests") :]
        self.assertNotIn("docs/PRD.md", missing_sec_zero)

        # Narrow stem-bound tests cover alpha and calc, leaving both src/delta.py (same language,
        # no test of its own) and web/gamma.ts (different language with zero TS/JS tests) unmatched.
        commit_file(self.repo, "tests/test_calc.py", "assert True\n", "t beta")
        commit_file(self.repo, "tests/test_alpha.py", "assert True\n", "t alpha")
        _, d_partial, _, _ = self._run_reading_guide()
        self.assertFalse(d_partial["unmatched_source_files"]["zero_test_files_changed"])
        self.assertEqual(
            d_partial["unmatched_source_files"]["files"],
            ["src/delta.py", "web/gamma.ts"],
        )
        self.assertIn("### Missing tests", d_partial["markdown"])
        missing_sec_partial = d_partial["markdown"][
            d_partial["markdown"].index("### Missing tests") :
        ]
        self.assertIn("src/delta.py", missing_sec_partial)
        self.assertIn("web/gamma.ts", missing_sec_partial)

    def test_ac6_acceptance_check_mapping_fallback_and_prior_blocking_issues(self) -> None:
        sha1 = commit_file(self.repo, "src/billing.py", "price = 10\n", "billing")
        commit_file(self.repo, "tests/test_billing.py", "assert True\n", "billing test")
        prior_reject = {
            "id": 11,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T11:30:00Z",
            "body": CHANGES_TMPL.format(
                k=1,
                sha=sha1[:7],
                origin="CODE_BUG",
                issues=(
                    "- **B1 (`src/billing.py`) [ORIGIN: CODE_BUG]:** "
                    "rounding drops cents on negative totals."
                ),
            ),
        }
        lgtm = {
            "id": 12,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=2, sha=sha1[:7]),
        }

        # Case A1: Explicit ### Acceptance checks multi-check mapping pairs ticket check wording.
        pr_body_mapped = (
            "Closes #1\n\n"
            "### Acceptance checks\n"
            "- Check 1: src/billing.py, tests/test_billing.py\n"
            "- Check 2: tests/test_billing.py\n"
        )
        ticket_for_mapped = {
            "number": 1,
            "title": "Billing fix",
            "body": (
                "## Acceptance checks\n"
                "1. Compute totals without rounding loss.\n"
                "2. Reject negative quantity.\n"
            ),
        }
        _, d_mapped, _, _ = self._run_reading_guide(
            pr_body=pr_body_mapped,
            issue_comments=[prior_reject, lgtm],
            ticket_issue=ticket_for_mapped,
        )
        self.assertEqual(d_mapped["acceptance_checks"]["source"], "pr_mapping")
        self.assertEqual(len(d_mapped["acceptance_checks"]["items"]), 2)
        self.assertEqual(
            d_mapped["acceptance_checks"]["items"][0]["files"],
            ["src/billing.py", "tests/test_billing.py"],
        )
        self.assertEqual(
            d_mapped["acceptance_checks"]["items"][1]["files"],
            ["tests/test_billing.py"],
        )
        self.assertEqual(len(d_mapped["prior_blocking_issues"]), 1)
        self.assertIn("src/billing.py", d_mapped["prior_blocking_issues"][0]["files"])
        self.assertIn("rounding drops cents", d_mapped["prior_blocking_issues"][0]["summary"])
        self.assertIn("What the agent review caught and fixed", d_mapped["markdown"])
        self.assertIn("rounding drops cents", d_mapped["markdown"])
        self.assertNotIn("**B1", d_mapped["markdown"])
        self.assertNotIn("[ORIGIN: CODE_BUG]", d_mapped["markdown"])
        self.assertIn("Compute totals without rounding loss", d_mapped["markdown"])

        # Case A2: ## Acceptance checks heading variant.
        _, d_h2, _, _ = self._run_reading_guide(
            pr_body="Closes #1\n\n## Acceptance checks\n- Check 1: src/billing.py\n",
            issue_comments=[lgtm],
        )
        self.assertEqual(d_h2["acceptance_checks"]["source"], "pr_mapping")
        self.assertEqual(d_h2["acceptance_checks"]["items"][0]["files"], ["src/billing.py"])

        # Case B: Absent mapping -> falls back to ticket checks + changed test files.
        _, d_fallback, _, _ = self._run_reading_guide(
            pr_body="Closes #1\n\nSummary only.",
            issue_comments=[prior_reject, lgtm],
            ticket_issue=ticket_for_mapped,
        )
        self.assertEqual(d_fallback["acceptance_checks"]["source"], "ticket_fallback")
        self.assertEqual(len(d_fallback["acceptance_checks"]["items"]), 2)
        self.assertEqual(
            d_fallback["acceptance_checks"]["changed_test_files"],
            ["tests/test_billing.py"],
        )
        self.assertIn("Compute totals without rounding loss", d_fallback["markdown"])
        self.assertIn("tests/test_billing.py", d_fallback["markdown"])

        # Case C: Fenced code block with `# comment` in PR body does NOT end mapping section early.
        pr_body_fenced = (
            "Closes #1\n\n"
            "### Acceptance checks\n"
            "```python\n# not a heading\n```\n"
            "- Check 1: src/billing.py\n"
        )
        _, d_fenced, _, _ = self._run_reading_guide(pr_body=pr_body_fenced, issue_comments=[lgtm])
        self.assertEqual(d_fenced["acceptance_checks"]["source"], "pr_mapping")
        self.assertEqual(d_fenced["acceptance_checks"]["items"][0]["files"], ["src/billing.py"])

        # Case D: Ticket without Acceptance checks/criteria heading returns no numbered items.
        repro_ticket = {
            "number": 1,
            "title": "Bug",
            "body": "## Steps to reproduce\n1. Open the app\n2. Click save\n",
        }
        _, d_no_heading, _, _ = self._run_reading_guide(
            pr_body="Closes #1\n\nSummary only.",
            issue_comments=[lgtm],
            ticket_issue=repro_ticket,
        )
        self.assertEqual(d_no_heading["acceptance_checks"]["items"], [])
        self.assertNotIn("Open the app", d_no_heading["markdown"])

        # Case E: promote-ready with NO linked issue does NOT fetch /issues/<pr_num> as ticket.
        record_gate_pass(self.repo, sha1, issue=77)
        node_unlinked = pr_node(
            77,
            sha1,
            is_draft=True,
            branch="feat/standalone",
            title="feat: standalone change",
            files=["src/billing.py"],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=sha1[:7]), at="2026-11-07T12:00:00Z")
            ],
            extra={"body": "## Steps\n1. Do not treat as ticket check.\n"},
        )
        fetched_endpoints: list[str] = []

        def fake_rest_unlinked(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            fetched_endpoints.append(endpoint)
            if endpoint.endswith("/pulls/77"):
                return {
                    "number": 77,
                    "title": "feat: standalone change",
                    "body": "## Steps\n1. Do not treat as ticket check.\n",
                    "draft": False,
                    "head": {"sha": sha1, "ref": "feat/standalone"},
                    "base": {"ref": "main"},
                    "user": {"login": "leaddev"},
                }
            if "/pulls/77/files" in endpoint:
                return [{"filename": "src/billing.py", "additions": 2, "deletions": 0}]
            if "/issues/77/comments" in endpoint:
                return []
            if endpoint.endswith("/issues/77"):
                raise AssertionError("Must not fetch PR #77 as a ticket!")
            return {}

        with (
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=([node_unlinked], None)
            ),
            mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest_unlinked),
            mock.patch.object(self.cli, "run_gh_cli", return_value=json.dumps({"id": 888})),
        ):
            code_u, out_u, err_u = run_cli(
                self.cli,
                [
                    "--repo-dir",
                    str(self.repo),
                    "promote-ready",
                    "--pr",
                    "77",
                    "--no-fetch",
                    "--json",
                ],
            )
        self.assertEqual(code_u, 0, err_u)
        self.assertTrue(json.loads(out_u)["promoted"])
        self.assertFalse(any(ep.endswith("/issues/77") for ep in fetched_endpoints))

    def test_ac7_past_escapes_intersect_cap_at_five_and_warn_on_malformed(self) -> None:
        commit_file(self.repo, "src/router.py", "route = '/v1'\n", "router")

        # Clean run with no human_escapes.jsonl produces zero warnings.
        _, d_clean, _, _ = self._run_reading_guide()
        self.assertEqual(d_clean["warnings"], [])
        self.assertEqual(d_clean["past_escapes"]["total_matches"], 0)

        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        escapes_path = rt / "human_escapes.jsonl"
        # Decouple timestamp order from PR number order: PR 90 has newest ts, PR 107 oldest.
        records: list[dict[str, Any]] = [
            {
                "ts": "2026-11-09T10:00:00Z",
                "repo_slug": "acme-org/widget-api",
                "pr": 90,
                "cause": "code",
                "classification": "escape",
                "classifier": 3,
                "rule": "changes_requested",
                "fix_files": ["src/router.py"],
                "reviewer_comments": [
                    {
                        "author": "alice",
                        "path": "src/router.py",
                        "line": 1,
                        "body": "Missing trailing slash normalization",
                    }
                ],
            },
            *[
                {
                    "ts": f"2026-11-0{i}T00:00:00Z",
                    "repo_slug": "acme-org/widget-api",
                    "pr": 110 - i,
                    "cause": "code" if i % 2 else "process",
                    "classification": "escape",
                    "finding": f"Escape finding number {i}",
                    "fix_files": ["src/router.py"] if i <= 3 else [],
                    "pr_changed_files": ["src/router.py"] if i > 3 else [],
                }
                for i in range(1, 7)
            ],
            # follow_up, legacy non-escape, different repo_slug, unrelated file, not_escape,
            # and wrong-type rows must be excluded or counted as malformed without crashing.
            {
                "ts": "2026-11-09T10:30:00Z",
                "repo_slug": "acme-org/widget-api",
                "pr": 197,
                "classification": "follow_up",
                "fix_files": ["src/router.py"],
                "reviewer_comments": [{"author": "alice", "body": "LGTM, thanks!"}],
            },
            {
                "ts": "2026-11-09T10:40:00Z",
                "repo_slug": "acme-org/widget-api",
                "pr": 198,
                "detection": "comment_then_commit",
                "fix_files": ["src/router.py"],
                "reviewer_comments": [{"author": "alice", "body": "LGTM"}],
            },
            {"pr": "#12", "fix_files": ["src/router.py"], "classification": "escape"},
            {"pr": 13, "fix_files": 7, "classification": "escape"},
            {
                "ts": "2026-11-09T11:00:00Z",
                "repo_slug": "other-org/other-repo",
                "pr": 199,
                "cause": "code",
                "finding": "Other repo finding",
                "fix_files": ["src/router.py"],
            },
            {
                "ts": "2026-11-09T11:05:00Z",
                "repo_slug": "acme-org/widget-api",
                "pr": 200,
                "cause": "code",
                "finding": "Unrelated file finding",
                "fix_files": ["src/other.py"],
            },
            {
                "ts": "2026-11-09T11:10:00Z",
                "repo_slug": "acme-org/widget-api",
                "pr": 201,
                "cause": "code",
                "classification": "not_escape",
                "finding": "Approved no escape",
                "fix_files": ["src/router.py"],
            },
        ]
        lines = [json.dumps(r) for r in records] + ["{malformed-json-line"]
        escapes_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

        _, data, _, _ = self._run_reading_guide()
        pe = data["past_escapes"]
        self.assertEqual(pe["total_matches"], 7)
        self.assertEqual(len(pe["shown"]), 5)
        self.assertEqual(pe["overflow_count"], 2)
        # Newest 5 by ts: PR 90 (Nov 9), PR 104 (Nov 6), PR 105 (Nov 5), PR 106 (Nov 4), PR 107.
        self.assertEqual([e["pr"] for e in pe["shown"]], [90, 104, 105, 106, 107])
        self.assertIn("Missing trailing slash normalization", data["markdown"])
        self.assertIn("#90", data["markdown"])
        self.assertIn("code", data["markdown"])
        self.assertNotIn("Other repo finding", data["markdown"])
        self.assertNotIn("Unrelated file finding", data["markdown"])
        self.assertNotIn("Approved no escape", data["markdown"])
        self.assertNotIn("LGTM, thanks!", data["markdown"])
        self.assertNotIn("PR #198", data["markdown"])
        self.assertIn("2 more", data["markdown"].lower())
        self.assertNotIn("human_escapes.jsonl", data["markdown"])
        self.assertFalse(data["checks_status"]["all_clear"])
        self.assertFalse(data["checks_status"]["past_escapes_clean"])
        self.assertTrue(any("3 malformed line(s)" in w for w in data["warnings"]))

    def test_ac8_sensitive_paths_and_generated_globs_config_modes(self) -> None:
        # Exercise all 6 built-in sensitive_paths categories.
        commit_file(self.repo, "src/auth/jwt.py", "k = 1\n", "auth")
        commit_file(self.repo, "certs/dev.pem", "pem\n", "secret")
        commit_file(self.repo, "db/migrations/001.sql", "SELECT 1;\n", "migration")
        commit_file(self.repo, ".github/workflows/ci.yml", "name: ci\n", "ci")
        commit_file(self.repo, "uv.lock", "pkg\n", "lockfile")
        commit_file(self.repo, "Dockerfile", "FROM python:3.12\n", "docker")
        commit_file(self.repo, "infra/main.tf", "resource {}\n", "terraform")
        commit_file(self.repo, "src/main.py", "m = 1\nm2 = 2\nm3 = 3\n", "main")
        commit_file(self.repo, "web/x.min.js", "min\n", "default gen")
        commit_file(self.repo, "custom/gen.txt", "c1\nc2\nc3\nc4\n", "custom gen")

        all_six = {
            "src/auth/jwt.py",
            "certs/dev.pem",
            "db/migrations/001.sql",
            ".github/workflows/ci.yml",
            "uv.lock",
            "Dockerfile",
            "infra/main.tf",
        }

        # 1. Omitted -> all 6 built-in categories match and Sensitive files heading renders.
        _, d_omitted, _, _ = self._run_reading_guide()
        self.assertTrue(d_omitted["sensitive_paths_enabled"])
        self.assertTrue(all_six <= set(d_omitted["sensitive_paths_matched"]))
        self.assertIn("### Sensitive files", d_omitted["markdown"])

        # 2. Explicit null -> defaults apply identically.
        write_config(self.repo, settle_seconds=0, default_reviewers=[], sensitive_paths=None)
        _, d_null, _, _ = self._run_reading_guide()
        self.assertTrue(d_null["sensitive_paths_enabled"])
        self.assertTrue(all_six <= set(d_null["sensitive_paths_matched"]))

        # 3. Non-empty list -> full override; generated_file_globs override drops x.min.js.
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            sensitive_paths=["src/main.py"],
            generated_file_globs=["custom/*.txt"],
        )
        _, d_override, _, _ = self._run_reading_guide()
        self.assertEqual(d_override["sensitive_paths_matched"], ["src/main.py"])
        self.assertEqual(d_override["size_breakdown"]["generated"], {"lines": 4, "files": 1})
        by_path_ov = {item["path"]: item for item in d_override["reading_order"]}
        self.assertEqual(by_path_ov["web/x.min.js"]["bucket"], "source")

        # 4. Empty list [] -> disables sensitive-path section cleanly; auth moves to core_logic.
        write_config(self.repo, settle_seconds=0, default_reviewers=[], sensitive_paths=[])
        _, d_empty, _, _ = self._run_reading_guide()
        self.assertFalse(d_empty["sensitive_paths_enabled"])
        self.assertEqual(d_empty["sensitive_paths_matched"], [])
        self.assertNotIn("### Sensitive files", d_empty["markdown"])
        by_path_empty = {item["path"]: item for item in d_empty["reading_order"]}
        self.assertEqual(by_path_empty["src/auth/jwt.py"]["group"], "core_logic")

    def test_ac9_escapes_untrusted_text_against_markdown_and_html_injection(self) -> None:
        evil_name = "src/<script>alert(1)</script>[x](https://evil.example).py"
        clean_paths = [
            "app/(marketing)/page.tsx",
            "pages/[id].tsx",
            "src/a&b.py",
            "src/we`ird.py",
        ]
        sha = commit_file(self.repo, "src/safe.py", "x = 1\n", "safe")
        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "human_escapes.jsonl").write_text(
            json.dumps(
                {
                    "ts": "2026-11-08T00:00:00Z",
                    "repo_slug": "acme-org/widget-api",
                    "pr": 55,
                    "cause": "code",
                    "classification": "escape",
                    "finding": (
                        "Bad <img src=x onerror=alert(1)> and @octocat "
                        "[click](http://bad.example) https://evil.example/p "
                        "check fn(x) snake_case >500 issue #78 *ok* "
                        "<!-- break -->\n# Injected Heading"
                    ),
                    "fix_files": [evil_name],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        pr_files = [
            {
                "filename": fname,
                "additions": 5,
                "deletions": 1,
                "changes": 6,
                "status": "modified",
            }
            for fname in [evil_name, *clean_paths]
        ]
        reject_comment = {
            "id": 9,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T11:30:00Z",
            "body": CHANGES_TMPL.format(
                k=1,
                sha=sha[:7],
                origin="CODE_BUG",
                issues="- **B1:** <script>bad</script> | table | [link](http://evil.example)",
            ),
        }
        ticket = {
            "number": 1,
            "title": "T",
            "body": (
                "## Acceptance checks\n"
                "1. Check <svg onload=alert(1)> and [p](https://evil.example) "
                "for fn(x) snake_case >500 #78 by @team/sec\n"
            ),
        }
        _, data, _, _ = self._run_reading_guide(
            pr_title="feat: <script>title</script>",
            pr_files=pr_files,
            issue_comments=[reject_comment],
            ticket_issue=ticket,
        )
        md = data["markdown"]
        # Strip valid CommonMark inline code spans before checking outside-code escaping.
        md_plain = re.sub(r"(`+)(?:(?!\1).)*?\1", "", md)
        self.assertNotIn("<script>", md_plain)
        self.assertNotIn("<img ", md_plain)
        self.assertNotIn("<svg ", md_plain)
        self.assertNotIn("[click](http://bad.example)", md_plain)
        self.assertNotIn("[link](http://evil.example)", md_plain)
        self.assertNotIn("[p](https://evil.example)", md_plain)
        self.assertNotIn("https://evil.example", md_plain)
        self.assertNotIn("@octocat", md_plain)
        self.assertNotIn("@team/sec", md_plain)
        # Only the opening reading-guide marker and closing content-hash marker remain.
        self.assertEqual(md.count("<!--"), 2)
        self.assertEqual(md.count("-->"), 2)
        self.assertRegex(
            md.splitlines()[-1],
            r"^<!-- /swarm-coordinator:reading-guide sha256:[0-9a-f]{16} -->$",
        )
        self.assertNotIn("\n# Injected Heading", md)

        # Positive checks: blocks HTML/links/tables while leaving normal prose punctuation clean.
        self.assertIn("&lt;script>", md)
        self.assertIn("&lt;img ", md)
        self.assertIn("&lt;svg ", md)
        self.assertIn("Injected Heading", md)
        self.assertIn(r"\|", md)
        self.assertIn("fn(x) snake_case >500 issue #78 *ok*", md)
        self.assertNotIn(r"\(", md_plain)
        self.assertNotIn(r"\)", md_plain)
        self.assertNotIn(r"\_", md_plain)
        self.assertNotIn("&gt;", md_plain)
        self.assertNotIn(r"\#", md_plain)
        self.assertIn("evil.example", md)
        self.assertIn("- `app/(marketing)/page.tsx` (+5/-1)", md)
        self.assertIn("- `pages/[id].tsx` (+5/-1)", md)
        self.assertIn("- `src/a&b.py` (+5/-1)", md)
        self.assertIn("- ``src/we`ird.py`` (+5/-1)", md)

        # Leading block-starting `#`/`>`/`~` is escaped, while mid-sentence `#`/`>` stays unescaped.
        self.assertEqual(self.cli.escape_markdown_text("# Leading heading"), r"\# Leading heading")
        self.assertEqual(self.cli.escape_markdown_text("> Leading quote"), r"\> Leading quote")
        self.assertEqual(self.cli.escape_markdown_text("~~~fence"), r"\~~~fence")
        self.assertEqual(
            self.cli.escape_markdown_text("Normal prose: fn(a_b) > 0 #12 *fine*"),
            "Normal prose: fn(a_b) > 0 #12 *fine*",
        )

        # Reading-guide marker is recognized as a worker comment by escape detection.
        self.assertTrue(self.cli._is_worker_comment(md))

    def test_ac10_inline_request_non_binding_and_body_only_reviews_valid(self) -> None:
        head = commit_file(self.repo, "src/app.py", "x = 1\n", "app")
        record_gate_pass(self.repo, head, issue=1)
        _, data, _, _ = self._run_reading_guide()
        md_lower = data["markdown"].lower()
        self.assertIn("inline comment", md_lower)
        self.assertIn("request only", md_lower)

        # Body-only human CHANGES_REQUESTED (zero inline threads) remains valid and blocks Ready.
        body_only_review = {
            "databaseId": 77,
            "state": "CHANGES_REQUESTED",
            "submittedAt": "2026-11-07T12:20:00Z",
            "author": {"login": "reviewer1"},
            "authorAssociation": "COLLABORATOR",
            "commit": {"oid": head},
            "body": "Body-only finding: handle empty input in parse().",
        }
        node = pr_node(
            10,
            head,
            is_draft=True,
            threads=[],
            reviews=[body_only_review],
            comments=[
                review_comment(LGTM_TMPL.format(k=1, sha=head[:7]), at="2026-11-07T12:00:00Z")
            ],
        )
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
        ):
            rows = self.cli._compute_pr_rows(
                self.repo,
                dict(self.cli.DEFAULT_CONFIG, settle_seconds=0, default_reviewers=[]),
                self.cli.RemoteRepoInfo(host="github.com", owner="acme-org", name="widget-api"),
                "gh",
                self.repo,
                use_cache=False,
                auto_record_ci=False,
            )
        blockers = [b["code"] for b in self.cli.promote_ready_blockers(rows[0])]
        self.assertIn("HUMAN_CHANGES_REQUESTED", blockers)

    def test_ac11_json_schema_and_role_docs_updated(self) -> None:
        commit_file(self.repo, "src/app.py", "x = 1\n", "app")
        _, data, _, _ = self._run_reading_guide()
        for key in (
            "pr",
            "head_oid",
            "marker",
            "bottom_line",
            "size_breakdown",
            "sensitive_paths_matched",
            "sensitive_paths_enabled",
            "reading_order",
            "file_groups",
            "changes_after_approval",
            "unmatched_source_files",
            "acceptance_checks",
            "prior_blocking_issues",
            "past_escapes",
            "checks_status",
            "review_notes",
            "warnings",
            "markdown",
        ):
            self.assertIn(key, data)
        self.assertEqual(data["marker"], MARKER)
        for sb_key in ("product_code", "ui", "boilerplate_docs", "test_pct"):
            self.assertIn(sb_key, data["size_breakdown"])

        # Empty file list / unreadable diff still renders a `\n### ` heading below the top banner.
        _, empty_data, _, _ = self._run_reading_guide(pr_files=[])
        self.assertIn("\n### ", empty_data["markdown"])

        role_dev_path = REPO_ROOT / "skills" / "coordinator" / "references" / "role-developer.md"
        role_adv_path = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-adversarial-reviewer.md"
        )
        role_pr_mgr = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-pr-manager.md"
        ).read_text(encoding="utf-8")
        role_dev = role_dev_path.read_text(encoding="utf-8")
        role_adv = role_adv_path.read_text(encoding="utf-8")
        self.assertIn("Acceptance checks", role_dev)
        self.assertIn("- Check 1:", role_dev)
        self.assertIn("### Review notes", role_dev)
        self.assertIn("### Review notes", role_adv)
        self.assertLess(role_dev_path.stat().st_size, 24_000)
        self.assertLess(role_adv_path.stat().st_size, 24_000)
        self.assertIn("reading-guide --post", role_pr_mgr)
        self.assertIn("head_oid", role_pr_mgr)

    def test_ac1_ac2_ac3_ac4_ac11_pr75_multi_file_feature_shape(self) -> None:
        head = commit_file(
            self.repo,
            "skills/coordinator/scripts/coord_lib/risk_band.py",
            "x=1\n",
            "feat: risk band",
        )
        lgtm = {
            "id": 1,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=1, sha=head[:7]),
        }
        pr_files = [
            {
                "filename": "skills/coordinator/scripts/coord_lib/risk_band.py",
                "additions": 735,
                "deletions": 0,
                "status": "added",
            },
            {
                "filename": "sidecars/board/lib/risk_band.mjs",
                "additions": 208,
                "deletions": 0,
                "status": "added",
            },
            {
                "filename": "skills/coordinator/scripts/coord_lib/reading_guide.py",
                "additions": 120,
                "deletions": 50,
                "status": "modified",
            },
            {
                "filename": "skills/coordinator/scripts/coord_lib/ready_watch.py",
                "additions": 126,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "skills/coordinator/scripts/coord_lib/scorecard_ops.py",
                "additions": 29,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/lib/scorecard.mjs",
                "additions": 14,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/lib/state.mjs",
                "additions": 15,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/ui/scorecard.js",
                "additions": 88,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/ui/drawer.js",
                "additions": 35,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/ui/pipeline.js",
                "additions": 20,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "sidecars/board/demo_fixtures.mjs",
                "additions": 36,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "docs/code-map.md",
                "additions": 18,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "docs/TDD.md",
                "additions": 13,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "docs/PRD.md",
                "additions": 7,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "skills/coordinator/scripts/coord_cli.py",
                "additions": 19,
                "deletions": 0,
                "status": "modified",
                "patch": "\n".join(
                    [
                        "@@ -1,0 +1,4 @@",
                        "+from coord_lib.risk_band import (",
                        "+    evaluate_risk_band as evaluate_risk_band,",
                        "+    record_risk_band as record_risk_band,",
                        "+)",
                    ]
                ),
            },
            {
                "filename": "sidecars/board/main.mjs",
                "additions": 11,
                "deletions": 0,
                "status": "modified",
                "patch": "\n".join(
                    [
                        "@@ -1,0 +1,3 @@",
                        "+export {",
                        "+  readRiskBands,",
                        "+} from './lib/risk_band.mjs';",
                    ]
                ),
            },
            {
                "filename": "tests/python/test_risk_band.py",
                "additions": 1640,
                "deletions": 0,
                "status": "added",
            },
            {
                "filename": "tests/node/risk_band.test.mjs",
                "additions": 428,
                "deletions": 0,
                "status": "added",
            },
            {
                "filename": "tests/python/test_coord_cli_split_part4.py",
                "additions": 11,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "tests/node/board_module_split_part3_4.test.mjs",
                "additions": 1,
                "deletions": 0,
                "status": "modified",
            },
            {
                "filename": "tests/node/board_module_split_part5.test.mjs",
                "additions": 1,
                "deletions": 0,
                "status": "modified",
            },
        ]
        _, data, _, _ = self._run_reading_guide(
            pr_num=75,
            pr_title="feat: add pull request risk band (#2)",
            pr_body="Closes #2",
            head_oid=head,
            pr_files=pr_files,
            issue_comments=[lgtm],
        )
        sb = data["size_breakdown"]
        self.assertEqual(sb["test_pct"], 57)
        self.assertEqual(sb["product_code"]["lines"], 1440)
        self.assertEqual(sb["ui"]["lines"], 143)
        self.assertEqual(sb["boilerplate_docs"]["lines"], 104)
        self.assertEqual(data["unmatched_source_files"]["files"], [])
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["skills/coordinator/scripts/coord_lib/risk_band.py"], "core_logic")
        self.assertEqual(groups["sidecars/board/ui/scorecard.js"], "ui")
        self.assertEqual(groups["docs/PRD.md"], "boilerplate_docs")
        self.assertEqual(groups["sidecars/board/demo_fixtures.mjs"], "boilerplate_docs")
        self.assertEqual(groups["sidecars/board/main.mjs"], "boilerplate_docs")
        self.assertEqual(groups["skills/coordinator/scripts/coord_cli.py"], "boilerplate_docs")
        self.assertEqual(groups["tests/python/test_risk_band.py"], "tests")
        md = data["markdown"]
        self.assertIn("57%", md)
        self.assertNotIn("### Missing tests", md)
        self.assertNotIn("0 lockfile", md)
        self.assertNotIn("Lockfiles and generated files", md)

    def test_ac1_ac2_ac4_ac11_pr76_focused_fix_with_large_test_shape(self) -> None:
        head = commit_file(
            self.repo,
            "sidecars/board/lib/workstreams.mjs",
            "export function indexTicketBoardMessages() {}\n",
            "fix: workstreams",
        )
        commit_file(
            self.repo,
            "tests/node/board_message_bleed.test.mjs",
            (
                "import { indexTicketBoardMessages } "
                "from '../../sidecars/board/lib/workstreams.mjs';\n"
            ),
            "test: bleed regression",
        )
        lgtm = {
            "id": 1,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=1, sha=head[:7]),
        }
        pr_files = [
            {
                "filename": "sidecars/board/lib/workstreams.mjs",
                "additions": 113,
                "deletions": 18,
                "status": "modified",
                "patch": "@@ -1,1 +1,2 @@\n-old\n+if (scoped) { return true; }",
            },
            {
                "filename": "sidecars/board/lib/state.mjs",
                "additions": 16,
                "deletions": 3,
                "status": "modified",
                "patch": "@@ -1,1 +1,2 @@\n-old\n+if (attached) { keep(); }",
            },
            {
                "filename": "sidecars/board/lib/gates.mjs",
                "additions": 10,
                "deletions": 0,
                "status": "modified",
                "patch": "@@ -1,0 +1,2 @@\n+if (!ownsTicket) return '';",
            },
            {
                "filename": "tests/node/board_message_bleed.test.mjs",
                "additions": 998,
                "deletions": 0,
                "status": "added",
            },
        ]
        ticket = {
            "number": 73,
            "title": "Scope board indexing",
            "body": (
                "## Acceptance checks\n"
                "1. Ticket-scoped worker posts stay under their owning ticket.\n"
                "2. Direct infer callers guard prose mentions.\n"
            ),
        }
        pr_body = (
            "Closes #73\n\n"
            "### Acceptance checks\n"
            "- Check 1: sidecars/board/lib/workstreams.mjs, "
            "tests/node/board_message_bleed.test.mjs\n"
            "- Check 2: sidecars/board/lib/gates.mjs, "
            "tests/node/board_message_bleed.test.mjs\n"
        )
        _, data, _, _ = self._run_reading_guide(
            pr_num=76,
            pr_title="fix(board): scope board message indexing (#73)",
            pr_body=pr_body,
            head_oid=head,
            pr_files=pr_files,
            issue_comments=[lgtm],
            ticket_issue=ticket,
        )
        sb = data["size_breakdown"]
        self.assertEqual(sb["product_code"], {"lines": 160, "files": 3})
        self.assertEqual(sb["tests"], {"lines": 998, "files": 1})
        self.assertEqual(sb["test_pct"], 86)
        self.assertEqual(data["unmatched_source_files"]["files"], [])
        self.assertTrue(data["checks_status"]["all_clear"])
        self.assertFalse(data["review_notes"]["summary"])
        self.assertEqual(data["review_notes"]["file_notes"], {})
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["sidecars/board/lib/workstreams.mjs"], "core_logic")
        self.assertEqual(groups["sidecars/board/lib/state.mjs"], "core_logic")
        self.assertEqual(groups["sidecars/board/lib/gates.mjs"], "core_logic")
        md = data["markdown"]
        self.assertTrue(md.startswith(f"{MARKER}\n## Reviewer Reading Guide"))
        first_sub = md.index("\n### ")
        top_section = md[md.index("## Reviewer Reading Guide") : first_sub]
        self.assertIn("160", top_section)
        self.assertIn("86%", top_section)
        self.assertIn("160", data["bottom_line"])
        self.assertIn("86%", data["bottom_line"])
        self.assertLess(md.index(data["bottom_line"]), md.index("**Risk band:"))
        self.assertLess(md.index("**Risk band:"), first_sub)
        self.assertIn("All clear", md)
        self.assertNotIn("### Missing tests", md)
        self.assertNotIn("### UI changes", md)
        self.assertNotIn("Boilerplate, wiring, formatting and docs", md)
        self.assertNotIn("Lockfiles and generated files", md)
        self.assertNotIn("### Sensitive files", md)
        tests_heading = next(ln for ln in md.splitlines() if ln.startswith("<summary>Tests ("))
        self.assertIn("86%", tests_heading)
        self.assertIn("Ticket-scoped worker posts stay under their owning ticket", md)

    def test_ac3_whitespace_only_and_thin_wiring_in_boilerplate_docs(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        base_sha = commit_file(
            self.repo,
            "src/formatted.py",
            "def compute(x):\n    return x + 1\n",
            "base formatted",
        )
        set_origin_main(self.repo, base_sha)
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")

        # Pure whitespace edit + markdown + template + barrel re-export -> all boilerplate_docs.
        commit_file(
            self.repo,
            "src/formatted.py",
            "def compute(x):\n    return   x + 1\n\n",
            "style: whitespace only",
        )
        commit_file(self.repo, "docs/notes.md", "# Notes\n", "docs")
        commit_file(self.repo, "templates/sample.example.json", "{}\n", "template")
        commit_file(
            self.repo,
            "src/__init__.py",
            "from .formatted import compute as compute\n",
            "wiring",
        )

        pr_files_with_remote = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_formatted.py",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,1 +1,1 @@\n-    return x + 1\n+    return x + 1   \n",
            },
        ]
        _, data, _, _ = self._run_reading_guide(pr_files=pr_files_with_remote)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/formatted.py"], "boilerplate_docs")
        self.assertEqual(groups["src/remote_formatted.py"], "boilerplate_docs")
        self.assertEqual(groups["docs/notes.md"], "boilerplate_docs")
        self.assertEqual(groups["templates/sample.example.json"], "boilerplate_docs")
        self.assertEqual(groups["src/__init__.py"], "boilerplate_docs")
        self.assertEqual(data["unmatched_source_files"]["files"], [])
        self.assertNotIn("### Missing tests", data["markdown"])

    def test_ac6_word_boundary_truncation_no_midword_cutoff(self) -> None:
        long_text = (
            "The transaction validator skips negative invoice adjustments when currency "
            "rounding occurs across boundary splits in downstream ledger settlement batches. "
            "Specifically verify that supercalifragilistic boundary calculation preserves cents."
        )
        trimmed = self.cli.escape_markdown_text(long_text, max_len=105)
        self.assertLessEqual(len(trimmed), 105)
        self.assertTrue(trimmed.endswith("..."))
        body_without_dots = trimmed[:-3]
        self.assertIn(body_without_dots + " ", long_text + " ")
        self.assertNotIn("bounda...", trimmed)

        sha = commit_file(self.repo, "src/ledger.py", "v = 1\n", "ledger")
        commit_file(self.repo, "tests/test_ledger.py", "assert True\n", "ledger test")
        reject = {
            "id": 11,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T11:00:00Z",
            "body": CHANGES_TMPL.format(
                k=1,
                sha=sha[:7],
                origin="CODE_BUG",
                issues=f"- **B1 (`src/ledger.py:L1`) [ORIGIN: CODE_BUG]:** {long_text}",
            ),
        }
        lgtm = {
            "id": 12,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": LGTM_TMPL.format(k=2, sha=sha[:7]),
        }
        _, data, _, _ = self._run_reading_guide(issue_comments=[reject, lgtm])
        md = data["markdown"]
        self.assertNotIn("**B1", md)
        self.assertNotIn("[ORIGIN: CODE_BUG]", md)
        summary_val = data["prior_blocking_issues"][0]["summary"]
        self.assertTrue(
            summary_val == long_text
            or (summary_val.endswith("...") and (summary_val[:-3] + " ") in (long_text + " ")),
            summary_val,
        )
        caught_sec = md[md.index("<summary>What the agent review caught and fixed") :]
        caught_line = next(
            ln for ln in caught_sec.splitlines() if ln.startswith("- ") and "transaction" in ln
        )
        rendered_text = caught_line.split(": ", 1)[1]
        self.assertTrue(
            rendered_text == long_text
            or (rendered_text.endswith("...") and (rendered_text[:-3] + " ") in (long_text + " ")),
            rendered_text,
        )

    def test_ac8_ac10_review_notes_parsing_precedence_and_sanitization(self) -> None:
        sha = commit_file(self.repo, "src/engine.py", "def run():\n    return 1\n", "engine")
        commit_file(self.repo, "tests/test_engine.py", "assert True\n", "engine test")
        pr_body = (
            "Closes #1\n\n"
            "### Review notes\n"
            "Replaces the polling fallback with direct queue lookup.\n"
            "- `src/engine.py`: Check the empty-queue branch (PR note).\n"
        )
        prior_reject = {
            "id": 10,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T11:00:00Z",
            "body": CHANGES_TMPL.format(
                k=1,
                sha=sha[:7],
                origin="CODE_BUG",
                issues="- **B1 (`src/engine.py`):** missing empty-queue guard.",
            ),
        }
        approving_lgtm = {
            "id": 11,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=2, sha=sha[:7])}\n\n"
                "### Review notes\n"
                "- `src/engine.py`: Double-check retry backoff <script>alert(1)</script> @admin.\n"
                "- Round 1 fix: Empty-queue guard added and verified.\n"
            ),
        }
        _, data, _, _ = self._run_reading_guide(
            pr_body=pr_body,
            issue_comments=[prior_reject, approving_lgtm],
        )
        notes = data["review_notes"]
        self.assertIn("direct queue lookup", notes["summary"])
        self.assertIn("Double-check retry backoff", notes["file_notes"]["src/engine.py"])
        self.assertNotIn("empty-queue branch", notes["file_notes"]["src/engine.py"])
        self.assertNotIn("PR note", notes["file_notes"]["src/engine.py"])
        self.assertEqual(
            notes["round1_fix_notes"],
            ["Empty-queue guard added and verified."],
        )
        md = data["markdown"]
        self.assertIn("direct queue lookup", md)
        start_here = md[md.index("### Start here (core logic)") :]
        engine_line = next(ln for ln in start_here.splitlines() if "src/engine.py" in ln)
        self.assertIn("Double-check retry backoff", engine_line)
        self.assertNotIn("empty-queue branch", engine_line)
        self.assertNotIn("PR note", engine_line)
        self.assertIn("Empty-queue guard added and verified.", md)
        self.assertNotIn("<script>", md)
        self.assertNotIn("@admin", md)
        self.assertIn("&lt;script>", md)

        # Fenced ### Review notes must be ignored.
        fenced_pr_body = (
            "Closes #1\n\n"
            "```markdown\n"
            "### Review notes\n"
            "Ignored fenced summary.\n"
            "- `src/engine.py`: Ignored fenced file note.\n"
            "```\n"
        )
        _, fenced_data, _, _ = self._run_reading_guide(
            pr_body=fenced_pr_body,
            issue_comments=[
                {
                    "id": 12,
                    "user": {"login": "adv"},
                    "created_at": "2026-11-07T12:00:00Z",
                    "body": LGTM_TMPL.format(k=1, sha=sha[:7]),
                }
            ],
        )
        self.assertEqual(fenced_data["review_notes"]["summary"], "")
        self.assertEqual(fenced_data["review_notes"]["file_notes"], {})
        self.assertNotIn("Ignored fenced summary", fenced_data["markdown"])
        self.assertNotIn("Ignored fenced file note", fenced_data["markdown"])

    def test_round1_b1_b2_b3_sensitive_test_wiring_and_dotpath_notes(self) -> None:
        # B1: sensitive-named test file counts as a test without double-counting product_code.
        head = commit_file(self.repo, "src/session.py", "def ok():\n    return 1\n", "session")
        b1_files = [
            {"filename": "src/session.py", "additions": 50, "deletions": 0, "status": "added"},
            {
                "filename": "tests/test_auth_session.py",
                "additions": 200,
                "deletions": 0,
                "status": "added",
            },
        ]
        _, b1_data, _, _ = self._run_reading_guide(head_oid=head, pr_files=b1_files)
        self.assertFalse(b1_data["unmatched_source_files"]["zero_test_files_changed"])
        self.assertNotIn("tests/test_auth_session.py", b1_data["unmatched_source_files"]["files"])
        self.assertEqual(
            b1_data["acceptance_checks"]["changed_test_files"],
            ["tests/test_auth_session.py"],
        )
        self.assertEqual(b1_data["size_breakdown"]["product_code"], {"lines": 50, "files": 1})
        self.assertEqual(b1_data["size_breakdown"]["tests"], {"lines": 200, "files": 1})
        self.assertEqual(b1_data["size_breakdown"]["test_pct"], 80)
        self.assertIn("50 product-code lines", b1_data["bottom_line"])
        self.assertIn("80%", b1_data["bottom_line"])

        # B2: barrel filenames with logic and `module.exports = function...` stay core_logic,
        # while pure object/identifier re-exports count as boilerplate_docs wiring.
        b2_files = [
            {
                "filename": "src/index.js",
                "additions": 3,
                "deletions": 0,
                "status": "modified",
                "patch": "@@ -1,0 +1,2 @@\n+if (req.query.admin) req.user = {role:'admin'};",
            },
            {
                "filename": "src/legacy.js",
                "additions": 2,
                "deletions": 0,
                "status": "modified",
                "patch": (
                    "@@ -1,0 +1,2 @@\n+module.exports = function handler(req) { return req; };"
                ),
            },
            {
                "filename": "src/barrel.js",
                "additions": 3,
                "deletions": 0,
                "status": "modified",
                "patch": "@@ -1,0 +1,3 @@\n+module.exports = {\n+  alpha,\n+};",
            },
        ]
        _, b2_data, _, _ = self._run_reading_guide(head_oid=head, pr_files=b2_files)
        b2_groups = {item["path"]: item["group"] for item in b2_data["reading_order"]}
        self.assertEqual(b2_groups["src/index.js"], "core_logic")
        self.assertEqual(b2_groups["src/legacy.js"], "core_logic")
        self.assertEqual(b2_groups["src/barrel.js"], "boilerplate_docs")
        self.assertEqual(
            b2_data["unmatched_source_files"]["files"],
            ["src/index.js", "src/legacy.js"],
        )

        # B3: dot-path review notes (e.g. `.github/workflows/ci.yml`) keep their leading dot.
        b3_files = [
            {
                "filename": ".github/workflows/ci.yml",
                "additions": 4,
                "deletions": 1,
                "status": "modified",
            },
        ]
        b3_body = (
            "Closes #1\n\n"
            "### Review notes\n"
            "- `.github/workflows/ci.yml`: Verify read-only token permissions.\n"
        )
        _, b3_data, _, _ = self._run_reading_guide(
            head_oid=head,
            pr_files=b3_files,
            pr_body=b3_body,
        )
        self.assertIn(".github/workflows/ci.yml", b3_data["review_notes"]["file_notes"])
        sens_sec = b3_data["markdown"][b3_data["markdown"].index("### Sensitive files") :]
        ci_line = next(ln for ln in sens_sec.splitlines() if ".github/workflows/ci.yml" in ln)
        self.assertIn("Verify read-only token permissions.", ci_line)


class Issue103PointerTests(ReadingGuideBase):
    """Focused #103 check; full matrix lives in test_sensitive_paths_and_whitespace_classifier."""

    def test_103_python_string_literal_whitespace_edit_stays_in_core_logic(self) -> None:
        git(self.repo, "checkout", "-q", "main")
        base_sha = commit_file(self.repo, "src/state.py", 'S = "in progress"\n', "base state")
        set_origin_main(self.repo, base_sha)
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")
        commit_file(self.repo, "src/state.py", 'S = "inprogress"\n', "edit literal")
        _, data, _, _ = self._run_reading_guide()
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/state.py"], "core_logic")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 2, "files": 1})


class Issue123NonPythonLeadingIndentTests(ReadingGuideBase):
    """Tests for Issue #123: conservative non-Python leading-whitespace classification."""

    def test_123_ac1_js_ts_template_literal_and_raw_string_leading_indent_stays_in_review(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/banner.mjs",
            "export const BANNER = `\n  hello\n  world\n`;\n",
            "base mjs template",
        )
        commit_file(
            self.repo,
            "src/prompt.ts",
            "export const PROMPT = `\n  alpha\n  beta\n`;\n",
            "base ts template",
        )
        commit_file(
            self.repo,
            "src/query.go",
            "package q\nconst sql = `\n  SELECT 1\n  FROM items\n`\n",
            "base go raw string",
        )
        commit_file(
            self.repo,
            "src/ui/card.tsx",
            "export const LABEL = `\n  Card title\n  Subtitle\n`;\n",
            "base tsx template",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(
            self.repo,
            "src/banner.mjs",
            "export const BANNER = `\n  hello\n   world\n`;\n",
            "add leading space in mjs template",
        )
        commit_file(
            self.repo,
            "src/prompt.ts",
            "export const PROMPT = `\n  alpha\n beta\n`;\n",
            "remove leading space in ts template",
        )
        commit_file(
            self.repo,
            "src/query.go",
            "package q\nconst sql = `\n  SELECT 1\n    FROM items\n`\n",
            "add leading spaces in go raw string",
        )
        commit_file(
            self.repo,
            "src/ui/card.tsx",
            "export const LABEL = `\n  Card title\n   Subtitle\n`;\n",
            "add leading space in tsx template",
        )

        pr_files = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_tpl.js",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,3 +1,3 @@\n const s = `\n-  line two\n+   line two\n `;\n",
            },
            {
                "filename": "src/ui/widget.js",
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": "@@ -1,3 +1,3 @@\n const s = `\n-  row\n+   row\n `;\n",
            },
        ]
        _, data, _, _ = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        for path in (
            "src/banner.mjs",
            "src/prompt.ts",
            "src/query.go",
            "src/remote_tpl.js",
        ):
            self.assertEqual(groups[path], "core_logic", f"{path} must stay in core_logic")
        self.assertEqual(groups["src/ui/card.tsx"], "ui")
        self.assertEqual(groups["src/ui/widget.js"], "ui")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 12, "files": 6})
        md = data["markdown"]
        self.assertIn("### Start here (core logic)", md)
        self.assertIn("### UI changes", md)
        self.assertNotIn("Boilerplate, wiring, formatting and docs", md)
        start_here = md[md.index("### Start here (core logic)") : md.index("### UI changes")]
        for path in ("src/banner.mjs", "src/prompt.ts", "src/query.go", "src/remote_tpl.js"):
            self.assertIn(path, start_here)
        ui_sec = md[md.index("### UI changes") :]
        self.assertIn("src/ui/card.tsx", ui_sec)
        self.assertIn("src/ui/widget.js", ui_sec)

    def test_123_ac1_all_other_non_python_extensions_leading_indent_stay_in_review(
        self,
    ) -> None:
        head = commit_file(self.repo, "README.md", "# Base\n", "base commit")
        core_specs = [
            ("src/mod.cjs", "  return 1;", "   return 1;"),
            ("src/data.json", '  "key": "val"', '    "key": "val"'),
            ("src/App.java", "  int x = 1;", "    int x = 1;"),
            ("src/App.kt", "  val x = 1", "    val x = 1"),
            ("src/mod.c", "  int x = 1;", "    int x = 1;"),
            ("src/mod.cc", "  int x = 1;", "    int x = 1;"),
            ("src/mod.cpp", "  int x = 1;", "    int x = 1;"),
            ("src/mod.h", "  int x;", "    int x;"),
            ("src/mod.hpp", "  int x;", "    int x;"),
            ("src/Mod.cs", "  var x = 1;", "    var x = 1;"),
            ("src/mod.rs", "  let x = 1;", "    let x = 1;"),
            ("src/run.sh", "  echo hi", "    echo hi"),
        ]
        ui_specs = [
            ("src/view.jsx", "  <span>hi</span>", "    <span>hi</span>"),
            ("src/style.css", "  color: red;", "    color: red;"),
            ("src/style.scss", "  color: red;", "    color: red;"),
            ("src/style.less", "  color: red;", "    color: red;"),
        ]
        sensitive_specs = [
            ("src/query.sql", "  SELECT 1;", "    SELECT 1;"),
        ]
        all_specs = [*core_specs, *ui_specs, *sensitive_specs]
        pr_files = [
            {
                "filename": path,
                "additions": 1,
                "deletions": 1,
                "status": "modified",
                "patch": f"@@ -1,1 +1,1 @@\n-{old_line}\n+{new_line}\n",
            }
            for path, old_line, new_line in all_specs
        ]
        _, data, _, _ = self._run_reading_guide(head_oid=head, pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        for path, _, _ in core_specs:
            self.assertEqual(groups[path], "core_logic", f"{path} must stay in core_logic")
        for path, _, _ in ui_specs:
            self.assertEqual(groups[path], "ui", f"{path} must stay in ui")
        for path, _, _ in sensitive_specs:
            self.assertEqual(groups[path], "sensitive", f"{path} must stay in sensitive")
        self.assertEqual(
            data["size_breakdown"]["product_code"],
            {"lines": len(all_specs) * 2, "files": len(all_specs)},
        )
        self.assertNotIn("Boilerplate, wiring, formatting and docs", data["markdown"])

    def test_123_ac2_non_python_trailing_space_and_blank_lines_stay_boilerplate_docs(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/clean.mjs",
            "export function ok(x) {\n  return x + 1;\n}\n",
            "base clean mjs",
        )
        commit_file(
            self.repo,
            "src/clean.js",
            "function run(v) {  \n  return v;\n}\n",
            "base clean js",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(
            self.repo,
            "src/clean.mjs",
            "export function ok(x) {\n  return x + 1;   \n\n}\n",
            "trailing spaces and blank line in mjs",
        )
        commit_file(
            self.repo,
            "src/clean.js",
            "function run(v) {\n  return v;   \n}\n",
            "trailing spaces only in js",
        )
        pr_files = [
            *self._pr_files_from_git(),
            {
                "filename": "src/remote_clean.mjs",
                "additions": 2,
                "deletions": 1,
                "status": "modified",
                "patch": (
                    "@@ -1,2 +1,3 @@\n export function f() {\n-  return 1;\n+  return 1;  \n+\n }\n"
                ),
            },
            {
                "filename": "src/remote_clean.ts",
                "additions": 2,
                "deletions": 0,
                "status": "modified",
                "patch": "@@ -1,1 +1,3 @@\n export const a = 1;\n+\n+   \n",
            },
        ]
        _, data, _, _ = self._run_reading_guide(pr_files=pr_files)
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        for path in (
            "src/clean.mjs",
            "src/clean.js",
            "src/remote_clean.mjs",
            "src/remote_clean.ts",
        ):
            self.assertEqual(groups[path], "boilerplate_docs", f"{path} must be boilerplate_docs")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 0, "files": 0})
        md = data["markdown"]
        self.assertIn(
            "<summary>Boilerplate, wiring, formatting and docs (4 files, safe to skim)</summary>",
            md,
        )
        self.assertNotIn("### Start here (core logic)", md)

    def test_123_ac3_python_ast_equivalent_reformatting_remains_boilerplate_docs(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "main")
        commit_file(
            self.repo,
            "src/format_ok.py",
            "def compute(alpha, beta):\n    return alpha + beta\n",
            "base py format",
        )
        commit_file(
            self.repo,
            "src/semantic.py",
            "def guard(flag):\n    if flag:\n        return 1\n    return 0\n",
            "base py semantic",
        )
        commit_file(
            self.repo,
            "src/template.mjs",
            "export const MSG = `\n  hello\n`;\n",
            "base mjs template",
        )
        set_origin_main(self.repo, git(self.repo, "rev-parse", "main"))
        git(self.repo, "checkout", "-q", "feat/1-change")
        git(self.repo, "rebase", "-q", "origin/main")

        commit_file(
            self.repo,
            "src/format_ok.py",
            "def compute(\n    alpha,\n    beta,\n):\n    return (\n        alpha + beta\n    )\n",
            "ast-equivalent reformat",
        )
        commit_file(
            self.repo,
            "src/semantic.py",
            "def guard(flag):\n    if flag:\n        return 1\n        return 0\n",
            "semantic indent change",
        )
        commit_file(
            self.repo,
            "src/template.mjs",
            "export const MSG = `\n   hello\n`;\n",
            "leading space in mjs template",
        )
        _, data, _, _ = self._run_reading_guide()
        groups = {item["path"]: item["group"] for item in data["reading_order"]}
        self.assertEqual(groups["src/format_ok.py"], "boilerplate_docs")
        self.assertEqual(groups["src/semantic.py"], "core_logic")
        self.assertEqual(groups["src/template.mjs"], "core_logic")
        self.assertEqual(data["size_breakdown"]["product_code"], {"lines": 4, "files": 2})


class Issue153CollapsibleReadingGuideTests(ReadingGuideBase):
    """Tests for Issue #153: collapsible secondary sections and details-aware PR/note parsing."""

    def test_153_ac1_priority_sections_visible_and_secondary_sections_folded_with_counts(
        self,
    ) -> None:
        sha1 = commit_file(self.repo, "src/auth/login.py", "u = 1\n", "auth")
        commit_file(self.repo, "src/core.py", "def run():\n    return 1\n", "core")
        commit_file(self.repo, "src/untested.py", "x = 1\n", "untested")
        commit_file(self.repo, "src/ui/panel.tsx", "export const P = () => null;\n", "ui")
        commit_file(self.repo, "docs/guide.md", "# Guide\n", "docs")
        commit_file(self.repo, "README.md", "# Repo\n", "readme")
        commit_file(self.repo, "tests/test_core.py", "assert True\n", "core test")
        commit_file(self.repo, "uv.lock", "pkg1\npkg2\n", "lock")
        commit_file(self.repo, "web/app.min.js", "min1\n", "gen")

        rt = self.repo / ".agents" / "coordinator" / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        (rt / "human_escapes.jsonl").write_text(
            json.dumps(
                {
                    "ts": "2026-11-09T10:00:00Z",
                    "repo_slug": "acme-org/widget-api",
                    "pr": 88,
                    "cause": "code",
                    "classification": "escape",
                    "finding": "Missing empty check",
                    "fix_files": ["src/core.py"],
                }
            )
            + "\n",
            encoding="utf-8",
        )

        reject = {
            "id": 10,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T11:00:00Z",
            "body": CHANGES_TMPL.format(
                k=1,
                sha=sha1[:7],
                origin="CODE_BUG",
                issues="- **B1 (`src/core.py`):** missing guard.",
            ),
        }
        lgtm = {
            "id": 11,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=2, sha=sha1[:7])}\n\n"
                "### Review notes\n"
                "- Round 1 fix: Guard added.\n"
            ),
        }
        pr_body = (
            "Closes #1\n\n"
            "### Acceptance checks\n"
            "- Check 1: src/core.py, tests/test_core.py\n"
            "- Check 2: src/ui/panel.tsx\n"
        )
        _, data, _, _ = self._run_reading_guide(
            pr_body=pr_body,
            issue_comments=[reject, lgtm],
        )
        md = data["markdown"]

        # Priority sections stay visible at top level (never inside an open <details> block).
        for visible in (
            "**Bottom line:**",
            "**Risk band:",
            "### Sensitive files (read first)",
            "### Start here (core logic)",
            "### UI changes",
            "### Missing tests",
            "### Changes after last adversarial approval",
            "### Past human-review misses on these files",
        ):
            self.assertIn(visible, md)
            pos = md.index(visible)
            self.assertEqual(
                md[:pos].count("<details"),
                md[:pos].count("</details>"),
                f"{visible} must sit outside <details>",
            )

        # Secondary sections are folded into <details> with counts and blank lines around tags.
        test_pct = data["size_breakdown"]["test_pct"]
        expected_blocks = [
            (
                "<details>\n"
                "<summary>Boilerplate, wiring, formatting and docs "
                "(2 files, safe to skim)</summary>\n\n"
                "- `README.md`",
                "### Boilerplate, wiring, formatting and docs",
            ),
            (
                "<details>\n"
                f"<summary>Tests (1 file, {test_pct}% of diff, "
                "safe to skip unless checking coverage)</summary>\n\n"
                "- `tests/test_core.py`",
                "### Tests",
            ),
            (
                "<details>\n"
                "<summary>Lockfiles and generated files (2 files, safe to skip)</summary>\n\n"
                "- `uv.lock`",
                "### Lockfiles and generated files",
            ),
            (
                "<details>\n<summary>What the agents checked (2 checks)</summary>\n\n- **Check 1",
                "### What the agents checked",
            ),
            (
                "<details>\n"
                "<summary>What the agent review caught and fixed (2 items)</summary>\n\n"
                "- Round 1 (`src/core.py`): missing guard.",
                "### What the agent review caught and fixed",
            ),
        ]
        for expected_prefix, old_heading in expected_blocks:
            self.assertIn(f"\n\n{expected_prefix}", md)
            self.assertNotIn(old_heading, md)

        # Every <details> block has blank lines before and after </details>.
        self.assertEqual(md.count("<details>"), 5)
        self.assertEqual(md.count("</details>"), 5)
        self.assertEqual(md.count("\n\n</details>\n\n"), 5)

        # Clean run keeps All clear visible at top level and uses singular labels for 1-item counts.
        head_clean = git(self.repo, "rev-parse", "HEAD")
        lgtm_clean = {
            "id": 12,
            "author_association": "OWNER",
            "user": {"login": "leaddev"},
            "created_at": "2026-11-07T13:00:00Z",
            "body": LGTM_TMPL.format(k=3, sha=head_clean[:7]),
        }
        (rt / "human_escapes.jsonl").unlink()
        _, clean_data, _, _ = self._run_reading_guide(
            pr_body=(
                "Closes #1\n\n### Acceptance checks\n- Check 1: src/core.py, tests/test_core.py\n"
            ),
            issue_comments=[reject, lgtm_clean],
            pr_files=[
                {"filename": "src/core.py", "additions": 2, "deletions": 0, "status": "modified"},
                {
                    "filename": "tests/test_core.py",
                    "additions": 1,
                    "deletions": 0,
                    "status": "modified",
                },
            ],
        )
        clean_md = clean_data["markdown"]
        self.assertIn("**All clear:**", clean_md)
        all_clear_pos = clean_md.index("**All clear:**")
        self.assertEqual(
            clean_md[:all_clear_pos].count("<details"),
            clean_md[:all_clear_pos].count("</details>"),
        )
        self.assertIn("<summary>What the agents checked (1 check)</summary>", clean_md)
        self.assertIn(
            "<summary>What the agent review caught and fixed (1 item)</summary>", clean_md
        )

    def test_153_ac2_parses_acceptance_checks_and_review_notes_inside_details_without_tag_leak(
        self,
    ) -> None:
        sha = commit_file(self.repo, "src/engine.py", "def run():\n    return 1\n", "engine")
        commit_file(self.repo, "tests/test_engine.py", "assert True\n", "engine test")

        pr_body = (
            "Summary: direct queue lookup replaces polling.\n\n"
            "Closes #1\n\n"
            "<details open>\n"
            "<summary>Acceptance checks & AC1..AC2 trace</summary>\n\n"
            "### Acceptance checks\n"
            "- Check 1: src/engine.py, tests/test_engine.py\n"
            "- Check 2: tests/test_engine.py</details>\n\n"
            "<details>\n"
            "<summary>Verification & gate output</summary>\n\n"
            "- Command: pytest\n"
            "- Result: 12 passed\n\n"
            "</details>\n\n"
            "<details>\n"
            "<summary>Review notes</summary>\n\n"
            "### Review notes\n"
            "PR body queue summary.\n"
            "- `src/engine.py`: PR file note.\n\n"
            "<details>\n"
            "<summary>Extra trace</summary>\n"
            "Nested trace line.\n"
            "</details>\n\n"
            "</details>\n\n"
            "<details>\n"
            "<summary>Unrelated appendix</summary>\n\n"
            "Must not leak into review notes summary.\n\n"
            "</details>\n"
        )
        approving_lgtm = {
            "id": 21,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-11-07T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "<details>\n"
                "<summary>Verified & Review notes</summary>\n\n"
                "### Review notes\n"
                "Verified queue lookup in folded review comment.\n"
                "- `src/engine.py`: Double-check empty queue branch.\n"
                "- Round 1 fix: Guarded empty queue.\n\n"
                "</details>\n"
            ),
        }
        _, data, _, _ = self._run_reading_guide(
            pr_body=pr_body,
            issue_comments=[approving_lgtm],
        )

        # Acceptance checks extracted cleanly without bleeding into next <details> or leaking tags.
        ac = data["acceptance_checks"]
        self.assertEqual(ac["source"], "pr_mapping")
        self.assertEqual(len(ac["items"]), 2)
        self.assertEqual(ac["items"][0]["check"], "Check 1")
        self.assertEqual(ac["items"][0]["files"], ["src/engine.py", "tests/test_engine.py"])
        self.assertEqual(ac["items"][1]["check"], "Check 2")
        self.assertEqual(ac["items"][1]["files"], ["tests/test_engine.py"])

        # Review notes extracted cleanly from approving comment & PR body without tag leakage.
        notes = data["review_notes"]
        self.assertEqual(notes["summary"], "Verified queue lookup in folded review comment.")
        self.assertEqual(
            notes["file_notes"],
            {"src/engine.py": "Double-check empty queue branch."},
        )
        self.assertEqual(notes["round1_fix_notes"], ["Guarded empty queue."])

        from coord_lib.reading_guide import _collect_review_notes, _parse_pr_acceptance_mapping

        # Also test PR body review notes fallback alone via reading-guide and _collect_review_notes.
        _, pr_only_data, _, _ = self._run_reading_guide(pr_body=pr_body, issue_comments=[])
        pr_only_notes = pr_only_data["review_notes"]
        self.assertEqual(pr_only_notes["summary"], "PR body queue summary. Nested trace line.")
        self.assertEqual(pr_only_notes["file_notes"], {"src/engine.py": "PR file note."})
        collected_pr_only = _collect_review_notes(pr_body, [])
        self.assertEqual(collected_pr_only["summary"], pr_only_notes["summary"])
        self.assertEqual(collected_pr_only["file_notes"], pr_only_notes["file_notes"])
        for text_val in [
            pr_only_notes["summary"],
            *pr_only_notes["file_notes"].values(),
            notes["summary"],
            *notes["file_notes"].values(),
            *notes["round1_fix_notes"],
        ]:
            self.assertNotIn("<details", text_val)
            self.assertNotIn("<summary", text_val)
            self.assertNotIn("</details", text_val)
            self.assertNotIn("</summary", text_val)
            self.assertNotIn("Must not leak", text_val)

        # Fenced headings inside <details> are still ignored.
        fenced_in_details = (
            "<details>\n<summary>Template</summary>\n\n"
            "```markdown\n### Acceptance checks\n- Check 1: src/fake.py\n\n"
            "### Review notes\nIgnored.\n```\n\n</details>\n"
        )
        self.assertEqual(_parse_pr_acceptance_mapping(fenced_in_details), [])
        self.assertEqual(_collect_review_notes(fenced_in_details, [])["summary"], "")

        # B1 regression: inline backtick code spans naming <details>/<summary>/</details>
        # must stay intact and never distort <details> nesting depth (PR body, comments, tickets).
        code_span_pr_body = (
            "Closes #1\n\n"
            "<details>\n"
            "<summary>Acceptance checks</summary>\n\n"
            "### Acceptance checks\n"
            "- Check 1: src/engine.py, tests/test_engine.py (folds into `<details>`)\n\n"
            "</details>\n\n"
            "<details>\n"
            "<summary>Verification & gate output</summary>\n\n"
            "- Gate command: `./scripts/check.sh`\n"
            "- Targeted suite: `pytest`\n\n"
            "</details>\n\n"
            "<details>\n"
            "<summary>Review notes</summary>\n\n"
            "### Review notes\n"
            "Folds secondary lists into `<details>` and `<summary>` blocks.\n"
            "- `src/engine.py`: Keep `</details>` literal inside code spans.\n\n"
            "</details>\n\n"
            "<details>\n"
            "<summary>Later appendix</summary>\n\n"
            "- `src/other.py`: Must not bleed into review notes.\n"
            "- Round 1 fix: Must not bleed into fix notes.\n\n"
            "</details>\n"
        )
        code_span_ticket = {
            "number": 1,
            "title": "Code span ticket",
            "body": (
                "## Acceptance checks\n"
                "1. Fold lists into `<details>` with `<summary>` and `</details>` tags.\n"
            ),
        }
        _, b1_data, _, _ = self._run_reading_guide(
            pr_body=code_span_pr_body,
            issue_comments=[],
            ticket_issue=code_span_ticket,
        )
        b1_ac = b1_data["acceptance_checks"]
        self.assertEqual(len(b1_ac["items"]), 1)
        self.assertEqual(b1_ac["items"][0]["check"], "Check 1")
        self.assertEqual(
            b1_ac["items"][0]["description"],
            "Fold lists into `<details>` with `<summary>` and `</details>` tags.",
        )
        self.assertIn("&lt;details>", b1_data["markdown"])
        self.assertIn("&lt;summary>", b1_data["markdown"])
        self.assertIn("&lt;/details>", b1_data["markdown"])
        b1_notes = b1_data["review_notes"]
        self.assertEqual(
            b1_notes["summary"],
            "Folds secondary lists into `<details>` and `<summary>` blocks.",
        )
        self.assertEqual(
            b1_notes["file_notes"],
            {"src/engine.py": "Keep `</details>` literal inside code spans."},
        )
        self.assertEqual(b1_notes["round1_fix_notes"], [])
        top_level_notes = _collect_review_notes(
            "### Review notes\nFolds sections into `<details>` blocks.\n", []
        )
        self.assertEqual(
            top_level_notes["summary"],
            "Folds sections into `<details>` blocks.",
        )

    def test_153_ac4_playbook_templates_document_collapsible_details_format(self) -> None:
        import textwrap

        from coord_lib.reading_guide import _collect_review_notes, _parse_pr_acceptance_mapping

        refs = REPO_ROOT / "skills" / "coordinator" / "references"
        role_dev = (refs / "role-developer.md").read_text(encoding="utf-8")
        role_adv = (refs / "role-adversarial-reviewer.md").read_text(encoding="utf-8")
        gate5 = (refs / "gate-5-ready-and-merge.md").read_text(encoding="utf-8")

        # role-developer.md documents two-part PR body + Fix Round collapsible templates.
        dev_fenced_blocks = [
            textwrap.dedent(b)
            for b in re.findall(r"(?m)^[ \t]*```markdown\n(.*?)^[ \t]*```", role_dev, re.DOTALL)
        ]
        pr_tmpl = next(
            (b for b in dev_fenced_blocks if "### Acceptance checks" in b),
            "",
        )
        self.assertTrue(pr_tmpl, "role-developer.md must have a fenced markdown PR template")
        self.assertIn("Summary", pr_tmpl)
        self.assertIn("Closes #<N>", pr_tmpl)
        self.assertIn("## Merge Danger", pr_tmpl)
        self.assertLess(pr_tmpl.index("Closes #<N>"), pr_tmpl.index("<details>"))
        self.assertLess(pr_tmpl.index("## Merge Danger"), pr_tmpl.index("<details>"))
        self.assertIn("<summary>Acceptance checks", pr_tmpl)
        self.assertIn("<summary>Verification & gate output", pr_tmpl)
        self.assertIn("<summary>Review notes", pr_tmpl)
        self.assertIn("### Acceptance checks", pr_tmpl)
        self.assertIn("### Review notes", pr_tmpl)
        self.assertGreater(pr_tmpl.index("### Acceptance checks"), pr_tmpl.index("<details>"))
        self.assertGreater(pr_tmpl.index("### Review notes"), pr_tmpl.index("<details>"))

        # Round-trip the PR template through reading_guide parsers.
        filled_pr = (
            pr_tmpl.replace("<N>", "153")
            .replace("`path/to/file`", "`src/app.py`")
            .replace("path/to/file, path/to/test", "src/app.py, tests/test_app.py")
        )
        parsed_checks = _parse_pr_acceptance_mapping(filled_pr)
        self.assertTrue(parsed_checks, "PR template Acceptance checks must parse cleanly")
        parsed_notes = _collect_review_notes(filled_pr, [])
        self.assertTrue(parsed_notes["summary"], "PR template Review notes must parse cleanly")

        # Gate D Fix Round template in role-developer.md also uses <details>.
        fix_tmpl = next(
            (b for b in dev_fenced_blocks if "### Fix Round <K>" in b),
            "",
        )
        self.assertTrue(fix_tmpl, "role-developer.md must have a fenced Fix Round template")
        self.assertIn("<details>", fix_tmpl)
        self.assertIn("<summary>", fix_tmpl)
        self.assertIn("</details>", fix_tmpl)

        # role-adversarial-reviewer.md keeps verdict, ORIGIN, and Blocking Issues top-level,
        # and folds Verified and Review notes into <details>.
        adv_fenced_blocks = [
            textwrap.dedent(b)
            for b in re.findall(r"(?m)^[ \t]*```markdown\n(.*?)^[ \t]*```", role_adv, re.DOTALL)
        ]
        changes_tmpl = next((b for b in adv_fenced_blocks if "Changes Needed" in b), "")
        lgtm_tmpl = next((b for b in adv_fenced_blocks if "— LGTM" in b), "")
        self.assertTrue(
            changes_tmpl, "role-adversarial-reviewer.md must have Changes Needed template"
        )
        self.assertTrue(lgtm_tmpl, "role-adversarial-reviewer.md must have LGTM template")
        for tmpl in (changes_tmpl, lgtm_tmpl):
            self.assertIn("<details>", tmpl)
            self.assertIn("<summary>Verified", tmpl)
            self.assertIn("</details>", tmpl)
            self.assertLess(tmpl.index("### Adversarial Review"), tmpl.index("<details>"))
            self.assertGreater(tmpl.index("**Verified**"), tmpl.index("<details>"))
        self.assertLess(changes_tmpl.index("ORIGIN:"), changes_tmpl.index("<details>"))
        self.assertLess(changes_tmpl.index("**Blocking Issues**"), changes_tmpl.index("<details>"))
        self.assertIn("### Review notes", lgtm_tmpl)
        self.assertGreater(lgtm_tmpl.index("### Review notes"), lgtm_tmpl.index("<details>"))

        # Round-trip both reviewer templates through parse_adversarial_verdict.
        filled_changes = changes_tmpl.replace("<K>", "1").replace("<head_sha[:7]>", "abc1234")
        filled_changes = filled_changes.replace("<SPEC|PLAN|WEAK_TESTS|INFRA|CODE_BUG>", "CODE_BUG")
        filled_lgtm = lgtm_tmpl.replace("<K>", "2").replace("<head_sha[:7]>", "abc1234")
        parsed_changes = self.cli.parse_adversarial_verdict(filled_changes)
        assert parsed_changes is not None, filled_changes
        self.assertEqual(parsed_changes["verdict"], "CHANGES_NEEDED")
        parsed_lgtm = self.cli.parse_adversarial_verdict(filled_lgtm)
        assert parsed_lgtm is not None, filled_lgtm
        self.assertEqual(parsed_lgtm["verdict"], "LGTM")
        self.assertEqual(parsed_lgtm["shas"], ["abc1234"])

        # gate-5-ready-and-merge.md notes collapsible reading guide.
        self.assertIn("reading guide", gate5.lower())
        self.assertIn("<details>", gate5)


if __name__ == "__main__":
    unittest.main()
