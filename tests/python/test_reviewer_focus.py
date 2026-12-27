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

"""Behavioral tests for #291: adversarial reviewer focus places in human reviews."""

from __future__ import annotations

import json
import re
import tempfile
import textwrap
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
    run_cli,
    set_origin_main,
    write_config,
)

LGTM_TMPL = "### Adversarial Review — Round {k} (`{sha}`) — LGTM\n\nAll checks verified."
CHANGES_TMPL = (
    "### Adversarial Review — Round {k} (`{sha}`) — Changes Needed\n"
    "ORIGIN: CODE_BUG\n\n"
    "**Blocking Issues**\n"
    "- **B1 (`src/orders/z_small.py:12`) [ORIGIN: CODE_BUG]:** missing retry cap."
)


def _py_lines(count: int, *, first: str | None = None) -> str:
    body = [f"VALUE_{i} = {i}" for i in range(count)]
    if first:
        body.insert(0, first)
    return "\n".join(body) + "\n"


def _commit_many(repo: Path, files: dict[str, str], message: str) -> str:
    for rel, text in files.items():
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
        git(repo, "add", "--", rel)
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD")


def _page_number(endpoint: str) -> int:
    match = re.search(r"[?&]page=(\d+)", endpoint)
    return int(match.group(1)) if match else 1


class _FocusBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, settle_seconds=0, default_reviewers=[])

    def _run(self, *args: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def _wave_review(self, *args: str) -> dict[str, Any]:
        code, out, err = self._run("wave-review", "--json", *args)
        self.assertEqual(code, 0, err or out)
        return json.loads(out)

    def _pr_files_from_git(self, base_ref: str = "origin/main") -> list[dict[str, Any]]:
        raw = git(self.repo, "diff", "--numstat", f"{base_ref}..HEAD")
        statuses_raw = git(self.repo, "diff", "--name-status", f"{base_ref}..HEAD")
        status_map: dict[str, str] = {}
        for line in statuses_raw.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            code = parts[0][:1]
            status_map[parts[-1]] = {
                "A": "added",
                "M": "modified",
                "D": "removed",
                "R": "renamed",
            }.get(code, "modified")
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
                    "patch": f"@@ -0,0 +1,{max(1, adds)} @@\n+value = 1\n",
                }
            )
        return files

    def _reading_guide(
        self,
        *,
        pr_num: int = 42,
        issue_num: int = 12,
        pr_title: str = "Fix order retries (#12)",
        pr_body: str = "Closes #12\n",
        head_ref: str = "feat/12-retries",
        head_oid: str | None = None,
        pr_files: list[dict[str, Any]] | None = None,
        issue_comments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        sha = head_oid or git(self.repo, "rev-parse", "HEAD")
        files_payload = pr_files if pr_files is not None else self._pr_files_from_git()
        comments_store = list(issue_comments or [])

        def fake_rest(_gh_cli: str, endpoint: str, **_kw: Any) -> Any:
            if endpoint == "user":
                return {"login": "leaddev"}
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
            if re.search(r"/issues/\d+$", endpoint):
                return {
                    "number": issue_num,
                    "title": f"Issue #{issue_num}",
                    "body": "## Acceptance checks\n1. Check retries.\n",
                }
            raise RuntimeError(f"Unexpected GET endpoint: {endpoint}")

        with mock.patch.object(self.cli, "gh_rest_json", side_effect=fake_rest):
            code, out, err = self._run("reading-guide", "--pr", str(pr_num), "--json")
        self.assertEqual(code, 0, err or out)
        return json.loads(out)


class AC1PlaybookAndLegacyNotesTests(_FocusBase):
    """AC1: playbook format extension and backward compatibility with old Review notes."""

    def test_ac1_playbook_documents_focus_places_for_lgtm_and_changes_needed(self) -> None:
        role_adv = (
            REPO_ROOT / "skills" / "coordinator" / "references" / "role-adversarial-reviewer.md"
        ).read_text(encoding="utf-8")
        self.assertLessEqual(len(role_adv.encode("utf-8")), 24_000)

        blocks = [
            textwrap.dedent(b)
            for b in re.findall(r"(?m)^[ \t]*```markdown\n(.*?)^[ \t]*```", role_adv, re.DOTALL)
        ]
        changes_tmpl = next((b for b in blocks if "Changes Needed" in b), "")
        lgtm_tmpl = next((b for b in blocks if "— LGTM" in b), "")
        self.assertTrue(changes_tmpl)
        self.assertTrue(lgtm_tmpl)

        # Both pass and change-request templates use the extended ### Review notes format.
        for label, tmpl in (("Changes Needed", changes_tmpl), ("LGTM", lgtm_tmpl)):
            self.assertIn("### Review notes", tmpl, label)
            self.assertGreater(tmpl.index("### Review notes"), tmpl.index("<details>"), label)
            self.assertRegex(
                tmpl,
                r"`path/to/file:(?:\d+|<line>|line)`",
                f"{label} template must document path/to/file:<line> inside ### Review notes",
            )

        # Both templates still round-trip through parse_adversarial_verdict.
        filled_changes = (
            changes_tmpl.replace("<K>", "1")
            .replace("<head_sha[:7]>", "abc1234")
            .replace("<SPEC|PLAN|WEAK_TESTS|INFRA|CODE_BUG>", "CODE_BUG")
        )
        filled_lgtm = lgtm_tmpl.replace("<K>", "2").replace("<head_sha[:7]>", "abc1234")
        self.assertEqual(
            self.cli.parse_adversarial_verdict(filled_changes)["verdict"], "CHANGES_NEEDED"
        )
        self.assertEqual(self.cli.parse_adversarial_verdict(filled_lgtm)["verdict"], "LGTM")

        # Playbook documents --focus on transition for both ADV events and risk-first ranking.
        self.assertIn("--focus", role_adv)
        self.assertIn("1 to 3", role_adv.lower())

    def test_ac1_old_review_notes_without_line_keep_parsing_without_reordering(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/12-retries")
        sha = _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(8),
                "src/orders/z_small.py": _py_lines(6),
                "src/widgets/layout.py": _py_lines(220),
            },
            "feat(#12): retry changes",
        )
        legacy_comment = {
            "id": 10,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T10:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "<details>\n"
                "<summary>Verified & Review notes</summary>\n\n"
                "### Review notes\n"
                "Updates retry behavior.\n"
                "- `src/orders/z_small.py`: Old style hint without line number.\n\n"
                "</details>\n"
            ),
        }
        data = self._reading_guide(head_oid=sha, issue_comments=[legacy_comment])
        self.assertEqual(
            data["review_notes"]["file_notes"]["src/orders/z_small.py"],
            "Old style hint without line number.",
        )
        # Sensitive file still leads over small core file; no Reviewer focus section rendered.
        self.assertEqual(data["reading_order"][0]["path"], "src/auth/session.py")
        self.assertNotIn("### Reviewer focus", data["markdown"])
        # Large diff still promotes to must_read in review_bundle when no focus places exist.
        bundle_by_path = {f["path"]: f for f in data["review_bundle"]["files"]}
        self.assertEqual(bundle_by_path["src/widgets/layout.py"]["tier"], "must_read")


class AC2TransitionFocusFlagTests(_FocusBase):
    """AC2: repeatable --focus flag validation and storage on transition and board."""

    def test_ac2_transition_and_board_store_focus_on_adv_events_and_allow_omission(self) -> None:
        tr_file = self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"
        bd_file = self.repo / ".agents" / "coordinator" / "runtime" / "board.jsonl"

        # Omitting --focus works identically to today with no focus field on row.
        code, out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            "1111111",
            "--agent",
            "adv-rev-12",
            "--json",
        )
        self.assertEqual(code, 0, err or out)
        row_no_focus = json.loads(out)
        self.assertNotIn("focus", row_no_focus)

        # Up to 3 repeatable --focus entries stored on ADV_REVIEW_CLEAN
        # (normalizing ./ and keeping .github/).
        code, out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            "2222222",
            "--agent",
            "adv-rev-12",
            "--focus",
            "./src/orders/parse.py:42: Check empty payload fallback.",
            "--focus",
            ".github/workflows/ci.yml:10: Confirm token permissions stay read-only.",
            "--focus",
            "src/orders/retry.py:88: Verify backoff stops at max attempts.",
            "--json",
        )
        self.assertEqual(code, 0, err or out)
        row_clean = json.loads(out)
        self.assertEqual(
            row_clean["focus"],
            [
                {
                    "path": "src/orders/parse.py",
                    "line": 42,
                    "note": "Check empty payload fallback.",
                },
                {
                    "path": ".github/workflows/ci.yml",
                    "line": 10,
                    "note": "Confirm token permissions stay read-only.",
                },
                {
                    "path": "src/orders/retry.py",
                    "line": 88,
                    "note": "Verify backoff stops at max attempts.",
                },
            ],
        )

        # Also accepted on ADV_CHANGES_NEEDED.
        code, out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_CHANGES_NEEDED",
            "--head",
            "3333333",
            "--agent",
            "adv-rev-12",
            "--round",
            "1",
            "--origin",
            "CODE_BUG",
            "--reason",
            "Retry loop in src/orders/retry.py skips timeout cap.",
            "--focus",
            "src/orders/retry.py:88: Verify backoff stops at max attempts.",
            "--json",
        )
        self.assertEqual(code, 0, err or out)
        row_changes = json.loads(out)
        self.assertEqual(len(row_changes["focus"]), 1)
        self.assertEqual(row_changes["focus"][0]["path"], "src/orders/retry.py")

        # Also accepted via board --post --event ADV_REVIEW_CLEAN --focus.
        code, out, err = self._run(
            "board",
            "--post",
            "--author",
            "adv-rev-12",
            "--message",
            "LGTM on 4444444",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            "4444444",
            "--focus",
            "src/orders/parse.py:15: Check negative total rejection.",
            "--board-file",
            str(bd_file),
            "--transitions-file",
            str(tr_file),
            "--json",
        )
        self.assertEqual(code, 0, err or out)
        bd_entry = json.loads(out)
        self.assertEqual(
            bd_entry["transition"]["focus"],
            [
                {
                    "path": "src/orders/parse.py",
                    "line": 15,
                    "note": "Check negative total rejection.",
                }
            ],
        )

        # Persisted rows on disk match.
        stored = [json.loads(ln) for ln in tr_file.read_text(encoding="utf-8").splitlines() if ln]
        self.assertEqual(len(stored), 4)
        self.assertNotIn("focus", stored[0])
        self.assertEqual(len(stored[1]["focus"]), 3)
        self.assertEqual(len(stored[2]["focus"]), 1)
        self.assertEqual(len(stored[3]["focus"]), 1)

    def test_ac2_transition_rejects_invalid_events_counts_syntax_and_unsafe_paths(self) -> None:
        tr_file = self.repo / ".agents" / "coordinator" / "runtime" / "transitions.jsonl"

        # 1. More than 3 --focus items rejected.
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            "1111111",
            "--focus",
            "src/a.py:1: Check one.",
            "--focus",
            "src/b.py:2: Check two.",
            "--focus",
            "src/c.py:3: Check three.",
            "--focus",
            "src/d.py:4: Check four.",
        )
        self.assertNotEqual(code, 0, err)
        self.assertNotIn("unrecognized arguments", err)

        # 2. Non-adversarial events reject --focus.
        for bad_event in ("PLAN_APPROVED", "TESTS_APPROVED", "MERGED"):
            code, _out, err = self._run(
                "transition",
                "--issue",
                "12",
                "--event",
                bad_event,
                "--focus",
                "src/a.py:1: Check one.",
            )
            self.assertNotEqual(code, 0, f"{bad_event} must reject --focus")
            self.assertNotIn("unrecognized arguments", err)

        # 3. Unsafe paths, bad line numbers, and empty notes rejected.
        bad_focus_values = [
            "/etc/passwd:1: Absolute POSIX path.",
            "\\windows\\system32\\a.py:1: Leading backslash path.",
            "C:\\repo\\src\\a.py:1: Windows drive backslash path.",
            "C:/repo/src/a.py:1: Windows drive slash path.",
            "D:src/a.py:1: Drive-relative path.",
            "../outside.py:1: Parent traversal at root.",
            "src/../../outside.py:1: Nested parent traversal.",
            "~/secret.py:1: Home tilde path.",
            "file:///tmp/a.py:1: File URI scheme.",
            "https://example.com/a.py:1: HTTP URI scheme.",
            "src/a.py:0: Zero line number.",
            "src/a.py:-5: Negative line number.",
            "src/a.py:abc: Non-numeric line number.",
            "src/a.py:10:   ",
            "src/a.py without colons",
            "src/a\x00.py:10: Control char in path.",
        ]
        for bad_val in bad_focus_values:
            code, _out, err = self._run(
                "transition",
                "--issue",
                "12",
                "--event",
                "ADV_REVIEW_CLEAN",
                "--head",
                "1111111",
                "--focus",
                bad_val,
            )
            self.assertNotEqual(code, 0, f"Expected refusal for --focus {bad_val!r}, got 0: {err}")
            self.assertNotIn("unrecognized arguments", err)

        # 4. board --post --event also rejects non-adversarial events and unsafe --focus paths.
        bd_file = self.repo / ".agents" / "coordinator" / "runtime" / "board.jsonl"
        for extra in (
            ["--event", "PLAN_APPROVED", "--focus", "src/a.py:1: Check one."],
            ["--event", "ADV_REVIEW_CLEAN", "--head", "1111111", "--focus", "../escape.py:1: Bad."],
        ):
            code, _out, err = self._run(
                "board",
                "--post",
                "--author",
                "adv-rev-12",
                "--message",
                "bad focus post",
                "--issue",
                "12",
                *extra,
                "--board-file",
                str(bd_file),
                "--transitions-file",
                str(tr_file),
            )
            self.assertNotEqual(code, 0, f"board --post must reject {extra}: {err}")
            self.assertNotIn("unrecognized arguments", err)

        self.assertFalse(tr_file.exists(), "Rejected calls must not write transitions.jsonl")
        self.assertFalse(bd_file.exists(), "Rejected board calls must not write board.jsonl")


class AC3AC4WaveReviewFocusTests(_FocusBase):
    """AC3 & AC4: wave-review promotion, ordering, strict Focus Code, and size suppression."""

    def _build_feature_branch(self) -> tuple[str, str]:
        git(self.repo, "checkout", "-q", "-b", "preview/wave-2")
        c1 = _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(12, first="# AGENT_UNIT: auth session"),
                "src/worker/lock_pool.py": _py_lines(12, first="# AGENT_UNIT: worker lock pool"),
                "src/orders/state_transition.py": _py_lines(
                    12, first="# AGENT_UNIT: order state machine"
                ),
                "pyproject.toml": '[project]\nname = "widget"\n',
                "src/orders/wire.py": _py_lines(10, first="# AGENT_UNIT: central wiring"),
                "src/widgets/render.py": _py_lines(14, first="# AGENT_UNIT: widget renderer"),
                "src/widgets/layout.py": _py_lines(240, first="# AGENT_UNIT: large layout helper"),
                "src/orders/z_small.py": _py_lines(15, first="# AGENT_UNIT: retry policy"),
                "src/orders/a_small.py": _py_lines(10, first="# AGENT_UNIT: payload validator"),
                "tests/test_orders.py": "def test_ok():\n    assert True\n",
                "src/styles/app.css": ".app { color: black; }\n",
                "src/generated/types_pb2.py": _py_lines(10),
            },
            "feat(#12): wave 2 production, large helper, and support files",
        )
        c2 = _commit_many(
            self.repo,
            {
                "src/orders/z_small.py": _py_lines(18, first="# AGENT_UNIT: retry policy"),
            },
            "fix(#12): adjust retry guard",
        )
        return c1, c2

    def test_ac3_ac4_wave_review_promotes_focus_orders_both_projections_and_keeps_large_diff(
        self,
    ) -> None:
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            protected_wiring_files=["src/orders/wire.py"],
            generated_file_globs=["**/*_pb2.py"],
        )
        _c1, head_sha = self._build_feature_branch()

        # Prior CODE_BUG on ticket #12 targeting src/widgets/render.py
        # -> hotspot must remain must_read.
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_CHANGES_NEEDED",
            "--head",
            _c1,
            "--agent",
            "adv-rev-12",
            "--round",
            "1",
            "--origin",
            "CODE_BUG",
            "--reason",
            "src/widgets/render.py dropped the empty-state guard.",
        )
        self.assertEqual(code, 0, err)

        # Clean review on head_sha naming two small production files
        # (z_small first, a_small second).
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            head_sha,
            "--agent",
            "adv-rev-12",
            "--round",
            "2",
            "--focus",
            "src/orders/z_small.py:12: Check retry cap when backend returns 503.",
            "--focus",
            "src/orders/a_small.py:4: Confirm blank payloads raise ValueError.",
        )
        self.assertEqual(code, 0, err)

        # 1. Traditional profile check.
        payload = self._wave_review("--wave", "2")
        files_by_path = {f["path"]: f for f in payload["files"]}

        # AC3 native projection: both focused files are must_read with
        # reviewer_focus and first reason.
        for path, expected_sentence in (
            ("src/orders/z_small.py", "Check retry cap when backend returns 503."),
            ("src/orders/a_small.py", "Confirm blank payloads raise ValueError."),
        ):
            entry = files_by_path[path]
            self.assertEqual(entry["tier"], "must_read", path)
            self.assertIn("reviewer_focus", entry["risk_signals"], path)
            self.assertIn(expected_sentence, entry["risk_reasons"][0], path)

        # AC3 ordering: focused files lead Must Read ahead of all other
        # must_read files in reviewer order (including top-level payload["files"]).
        must_read_paths = payload["by_risk"][0]["files"]
        self.assertEqual(must_read_paths[:2], ["src/orders/z_small.py", "src/orders/a_small.py"])
        self.assertEqual(
            [f["path"] for f in payload["files"][:2]],
            ["src/orders/z_small.py", "src/orders/a_small.py"],
        )

        # AC4: large_diff keeps making large files must_read alongside structural & hotspot signals.
        self.assertEqual(files_by_path["src/widgets/layout.py"]["tier"], "must_read")
        self.assertIn("large_diff", files_by_path["src/widgets/layout.py"]["risk_signals"])
        self.assertIn("src/widgets/layout.py", must_read_paths[2:])
        for structural_path in (
            "src/auth/session.py",
            "src/worker/lock_pool.py",
            "src/orders/state_transition.py",
            "pyproject.toml",
            "src/orders/wire.py",
            "src/widgets/render.py",
        ):
            self.assertEqual(files_by_path[structural_path]["tier"], "must_read", structural_path)
            self.assertIn(structural_path, must_read_paths[2:], structural_path)

        # by_ticket & virtual_files (traditional) also put focused files first in reviewer order.
        ticket_12 = next(ch for ch in payload["by_ticket"] if ch["ticket"] == 12)
        self.assertEqual(ticket_12["files"][:2], ["src/orders/z_small.py", "src/orders/a_small.py"])
        self.assertEqual(
            [vf["path"] for vf in payload["virtual_files"][:2]],
            ["src/orders/z_small.py", "src/orders/a_small.py"],
        )

        # context_card surfaces reviewer focus in human_check_prompts.
        prompts = payload["by_risk"][0]["context_card"]["human_check_prompts"]
        self.assertTrue(
            any("Check retry cap when backend returns 503." in p for p in prompts),
            prompts,
        )

        # AC3 & AC4 portable review_bundle projection matches native projection.
        bundle = payload["review_bundle"]
        bundle_files = bundle["files"]
        bundle_by_path = {f["path"]: f for f in bundle_files}
        self.assertEqual(
            [f["path"] for f in bundle_files[:2]],
            ["src/orders/z_small.py", "src/orders/a_small.py"],
        )
        self.assertEqual(bundle_by_path["src/orders/z_small.py"]["tier"], "must_read")
        self.assertIn(
            "Check retry cap when backend returns 503.",
            bundle_by_path["src/orders/z_small.py"]["reasons"][0],
        )
        self.assertEqual(bundle_by_path["src/orders/a_small.py"]["tier"], "must_read")
        self.assertIn(
            "Confirm blank payloads raise ValueError.",
            bundle_by_path["src/orders/a_small.py"]["reasons"][0],
        )
        self.assertEqual(bundle_by_path["src/widgets/layout.py"]["tier"], "must_read")
        for structural_path in (
            "src/auth/session.py",
            "src/worker/lock_pool.py",
            "src/orders/state_transition.py",
            "pyproject.toml",
            "src/orders/wire.py",
            "src/widgets/render.py",
        ):
            self.assertEqual(bundle_by_path[structural_path]["tier"], "must_read", structural_path)

        # 2. Agent-optimized profile: virtual_files puts focused directory and units first.
        ao_payload = self._wave_review("--wave", "2", "--workflow-profile", "agent_optimized")
        self.assertEqual(ao_payload["virtual_files"][0]["directory"], "src/orders")
        ao_unit_paths = [b["path"] for b in ao_payload["virtual_files"][0]["boundaries"]]
        self.assertEqual(ao_unit_paths[:2], ["src/orders/z_small.py", "src/orders/a_small.py"])

    def test_ac4_two_file_floor_promotes_largest_production_files_in_both_projections(self) -> None:
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            generated_file_globs=["**/*_pb2.py"],
        )
        # Seed a file on main so we can create a pure rename (0 changed lines) on the branch.
        base_sha = commit_file(self.repo, "src/orders/old_name.py", _py_lines(50), "seed rename")
        set_origin_main(self.repo, base_sha)

        # Case A: No review, 0 heuristic must_read, 4 small production files + excluded kinds.
        git(self.repo, "checkout", "-q", "-b", "feat/20-floor")
        git(self.repo, "mv", "src/orders/old_name.py", "src/orders/pure_rename.py")
        head_a = _commit_many(
            self.repo,
            {
                "src/orders/big.py": _py_lines(40),
                "src/orders/tie_a.py": _py_lines(20),
                "src/orders/tie_b.py": _py_lines(20),
                "src/orders/tiny.py": _py_lines(5),
                "tests/test_big.py": _py_lines(120),
                "src/styles/theme.css": ".x { color: red; }\n" * 60,
                "src/generated/api_pb2.py": _py_lines(100),
                "docs/notes.md": "hello\n" * 100,
            },
            "feat(#20): small production files and excluded files",
        )
        p_a = self._wave_review()
        files_a = {f["path"]: f for f in p_a["files"]}
        self.assertEqual(p_a["by_risk"][0]["files"], ["src/orders/big.py", "src/orders/tie_a.py"])
        self.assertEqual(
            [f["path"] for f in p_a["files"][:2]],
            ["src/orders/big.py", "src/orders/tie_a.py"],
        )
        for promoted in ("src/orders/big.py", "src/orders/tie_a.py"):
            self.assertEqual(files_a[promoted]["tier"], "must_read", promoted)
            self.assertIn("largest_change", files_a[promoted]["risk_signals"], promoted)
            self.assertEqual(
                files_a[promoted]["risk_reasons"],
                ["Largest production change in this review."],
            )
        self.assertEqual(files_a["src/orders/tie_b.py"]["tier"], "skim")
        self.assertEqual(files_a["src/orders/tiny.py"]["tier"], "skim")
        for excluded in (
            "src/orders/pure_rename.py",
            "tests/test_big.py",
            "src/styles/theme.css",
            "src/generated/api_pb2.py",
            "docs/notes.md",
        ):
            self.assertEqual(files_a[excluded]["tier"], "collapsed", excluded)
            self.assertNotIn("largest_change", files_a[excluded]["risk_signals"], excluded)

        bundle_a = {f["path"]: f for f in p_a["review_bundle"]["files"]}
        for promoted in ("src/orders/big.py", "src/orders/tie_a.py"):
            self.assertEqual(bundle_a[promoted]["tier"], "must_read", promoted)
            self.assertEqual(
                bundle_a[promoted]["reasons"],
                ["Largest production change in this review."],
            )
        self.assertEqual(bundle_a["src/orders/tie_b.py"]["tier"], "skim")
        self.assertEqual(bundle_a["src/orders/tiny.py"]["tier"], "skim")
        self.assertEqual(bundle_a["src/orders/pure_rename.py"]["tier"], "skim")
        self.assertEqual(bundle_a["tests/test_big.py"]["tier"], "tests")
        self.assertEqual(bundle_a["src/styles/theme.css"]["tier"], "styles")
        self.assertEqual(bundle_a["src/generated/api_pb2.py"]["tier"], "generated")
        self.assertEqual(bundle_a["docs/notes.md"]["tier"], "skim")
        self.assertEqual(
            [vf["path"] for vf in p_a["virtual_files"][:2]],
            ["src/orders/big.py", "src/orders/tie_a.py"],
        )
        p_a_ao = self._wave_review("--workflow-profile", "agent_optimized")
        self.assertEqual(
            p_a_ao["by_risk"][0]["files"], ["src/orders/big.py", "src/orders/tie_a.py"]
        )
        self.assertEqual(p_a_ao["virtual_files"][0]["directory"], "src/orders")
        self.assertEqual(p_a_ao["virtual_files"][0]["tier"], "must_read")

        # Case B: Review names 1 small production file (tiny.py)
        # -> floor adds only big.py, after tiny.py.
        code, _out, err = self._run(
            "transition",
            "--issue",
            "20",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            head_a,
            "--focus",
            "src/orders/tiny.py:2: Check null return path.",
        )
        self.assertEqual(code, 0, err)
        p_b = self._wave_review()
        self.assertEqual(p_b["by_risk"][0]["files"], ["src/orders/tiny.py", "src/orders/big.py"])
        files_b = {f["path"]: f for f in p_b["files"]}
        self.assertIn("reviewer_focus", files_b["src/orders/tiny.py"]["risk_signals"])
        self.assertIn("largest_change", files_b["src/orders/big.py"]["risk_signals"])
        self.assertEqual(files_b["src/orders/tie_a.py"]["tier"], "skim")

        bundle_b_files = p_b["review_bundle"]["files"]
        self.assertEqual(
            [f["path"] for f in bundle_b_files if f["tier"] == "must_read"],
            ["src/orders/tiny.py", "src/orders/big.py"],
        )

        # Case C: 1 sensitive production file + 2 small production files
        # -> sensitive ahead of largest_change.
        git(self.repo, "checkout", "-q", "-b", "feat/21-sensitive-plus-one", "origin/main")
        _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(6),
                "src/orders/big.py": _py_lines(40),
                "src/orders/small.py": _py_lines(5),
            },
            "feat(#21): auth plus two plain files",
        )
        p_c = self._wave_review()
        self.assertEqual(p_c["by_risk"][0]["files"], ["src/auth/session.py", "src/orders/big.py"])
        files_c = {f["path"]: f for f in p_c["files"]}
        self.assertIn("largest_change", files_c["src/orders/big.py"]["risk_signals"])
        self.assertEqual(files_c["src/orders/small.py"]["tier"], "skim")
        bundle_c_must = [f for f in p_c["review_bundle"]["files"] if f["tier"] == "must_read"]
        self.assertEqual(
            [f["path"] for f in bundle_c_must],
            ["src/auth/session.py", "src/orders/big.py"],
        )
        self.assertEqual(
            bundle_c_must[1]["reasons"],
            ["Largest production change in this review."],
        )

        # Case D: Only 1 changed production file + excluded kinds -> promotes just that 1 file.
        git(self.repo, "checkout", "-q", "-b", "feat/22-single-prod", "origin/main")
        _commit_many(
            self.repo,
            {
                "src/orders/only.py": _py_lines(8),
                "tests/test_only.py": _py_lines(50),
                "docs/only.md": "text\n" * 40,
            },
            "feat(#22): single prod file",
        )
        p_d = self._wave_review()
        self.assertEqual(p_d["by_risk"][0]["files"], ["src/orders/only.py"])
        self.assertEqual(
            [f["path"] for f in p_d["review_bundle"]["files"] if f["tier"] == "must_read"],
            ["src/orders/only.py"],
        )

        # Case E: Non-production must_read files (CI workflow, pyproject.toml)
        # do NOT satisfy the 2-production-file floor.
        git(self.repo, "checkout", "-q", "-b", "feat/23-nonprod-must-read", "origin/main")
        _commit_many(
            self.repo,
            {
                ".github/workflows/ci.yml": "name: ci\non: [push]\n",
                "pyproject.toml": '[project]\nname = "widget"\n',
                "src/orders/alpha.py": _py_lines(30, first="# AGENT_UNIT: alpha processor"),
                "src/orders/beta.py": _py_lines(15, first="# AGENT_UNIT: beta processor"),
                "src/orders/gamma.py": _py_lines(5, first="# AGENT_UNIT: gamma helper"),
            },
            "feat(#23): ci, manifest, and three small production files",
        )
        p_e = self._wave_review()
        files_e = {f["path"]: f for f in p_e["files"]}
        self.assertEqual(files_e[".github/workflows/ci.yml"]["tier"], "must_read")
        self.assertEqual(files_e["pyproject.toml"]["tier"], "must_read")
        for prod_p in ("src/orders/alpha.py", "src/orders/beta.py"):
            self.assertEqual(files_e[prod_p]["tier"], "must_read", prod_p)
            self.assertIn("largest_change", files_e[prod_p]["risk_signals"], prod_p)
            self.assertEqual(
                files_e[prod_p]["risk_reasons"],
                ["Largest production change in this review."],
            )
        self.assertEqual(files_e["src/orders/gamma.py"]["tier"], "skim")
        self.assertEqual(
            p_e["by_risk"][0]["files"][-2:],
            ["src/orders/alpha.py", "src/orders/beta.py"],
        )
        bundle_e = {f["path"]: f for f in p_e["review_bundle"]["files"]}
        self.assertEqual(bundle_e["src/orders/alpha.py"]["tier"], "must_read")
        self.assertEqual(bundle_e["src/orders/beta.py"]["tier"], "must_read")
        self.assertEqual(bundle_e["src/orders/gamma.py"]["tier"], "skim")
        p_e_ao = self._wave_review("--workflow-profile", "agent_optimized")
        ao_orders = next(vf for vf in p_e_ao["virtual_files"] if vf["directory"] == "src/orders")
        self.assertEqual(ao_orders["tier"], "must_read")
        self.assertEqual(
            [b["path"] for b in ao_orders["boundaries"] if b["tier"] == "must_read"],
            ["src/orders/alpha.py", "src/orders/beta.py"],
        )

    def test_ac3_strict_focus_code_keeps_tests_styles_and_generated_collapsed(self) -> None:
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            generated_file_globs=["**/*_pb2.py"],
        )
        _c1, head_sha = self._build_feature_branch()
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            head_sha,
            "--agent",
            "adv-rev-12",
            "--focus",
            "tests/test_orders.py:1: Check test setup.",
            "--focus",
            "src/styles/app.css:1: Check color token.",
            "--focus",
            "src/generated/types_pb2.py:1: Check generated field.",
        )
        self.assertEqual(code, 0, err)

        payload = self._wave_review("--wave", "2")
        files_by_path = {f["path"]: f for f in payload["files"]}
        for excluded in (
            "tests/test_orders.py",
            "src/styles/app.css",
            "src/generated/types_pb2.py",
        ):
            self.assertEqual(files_by_path[excluded]["tier"], "collapsed", excluded)
            self.assertNotIn("reviewer_focus", files_by_path[excluded]["risk_signals"], excluded)
        # Because zero plain production files were focused, large_diff remains active.
        self.assertEqual(files_by_path["src/widgets/layout.py"]["tier"], "must_read")

        bundle_by_path = {f["path"]: f for f in payload["review_bundle"]["files"]}
        self.assertEqual(bundle_by_path["tests/test_orders.py"]["tier"], "tests")
        self.assertEqual(bundle_by_path["src/styles/app.css"]["tier"], "styles")
        self.assertEqual(bundle_by_path["src/generated/types_pb2.py"]["tier"], "generated")
        self.assertEqual(bundle_by_path["src/widgets/layout.py"]["tier"], "must_read")


class AC5ReadingGuideFocusTests(_FocusBase):
    """AC5: reading-guide leads with reviewer focus places and ignores pr_body/untrusted."""

    def test_ac5_reading_guide_leads_with_focus_places_and_ignores_pr_body_and_untrusted(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/12-retries")
        sha = _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(10),
                "src/widgets/layout.py": _py_lines(230),
                "src/orders/z_small.py": _py_lines(12),
                "src/ui/panel.tsx": "export const Panel = () => <div />;\n",
                "tests/test_orders.py": "def test_ok():\n    assert True\n",
            },
            "feat(#12): retries and panel",
        )

        # PR body with path:line must stay plain file_notes only (never reviewer_focus).
        pr_body = (
            "Closes #12\n\n"
            "<details>\n"
            "<summary>Review notes</summary>\n\n"
            "### Review notes\n"
            "- `src/ui/panel.tsx:1`: PR body note should not trigger focus.\n\n"
            "</details>\n"
        )
        untrusted_comment = {
            "id": 99,
            "author_association": "NONE",
            "user": {"login": "outsider"},
            "created_at": "2026-12-01T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=2, sha=sha[:7])}\n\n"
                "### Review notes\n"
                "- `src/ui/panel.tsx:1`: Untrusted comment must be ignored.\n"
            ),
        }
        pr_only_data = self._reading_guide(
            head_oid=sha, pr_body=pr_body, issue_comments=[untrusted_comment]
        )
        self.assertEqual(pr_only_data["reading_order"][0]["path"], "src/auth/session.py")
        self.assertNotIn("### Reviewer focus", pr_only_data["markdown"])
        bundle_no_focus = {f["path"]: f for f in pr_only_data["review_bundle"]["files"]}
        self.assertEqual(bundle_no_focus["src/widgets/layout.py"]["tier"], "must_read")

        # Trusted Changes Needed comment with focus places on current head promotes & leads.
        trusted_changes = {
            "id": 100,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T11:00:00Z",
            "body": (
                f"{CHANGES_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "<details>\n"
                "<summary>Verified (3 checks) & Review notes</summary>\n\n"
                "**Verified**\n"
                "- Checked retry bounds.\n\n"
                "### Review notes\n"
                "Retry guard needs a hard cap.\n"
                "- `src/orders/z_small.py:12`: Check retry loop cap on 503 responses.\n"
                "- `src/ui/panel.tsx:1`: Verify submit stays disabled while retrying.\n\n"
                "</details>\n"
            ),
        }
        data = self._reading_guide(
            head_oid=sha,
            pr_body=pr_body,
            issue_comments=[trusted_changes, untrusted_comment],
        )
        self.assertEqual(
            [item["path"] for item in data["reading_order"][:2]],
            ["src/orders/z_small.py", "src/ui/panel.tsx"],
        )
        md = data["markdown"]
        self.assertIn("### Reviewer focus", md)
        self.assertLess(md.index("### Reviewer focus"), md.index("### Sensitive files"))
        focus_section = md[md.index("### Reviewer focus") : md.index("### Sensitive files")]
        self.assertIn("src/orders/z_small.py", focus_section)
        self.assertIn("Check retry loop cap on 503 responses.", focus_section)
        self.assertIn("src/ui/panel.tsx", focus_section)
        self.assertIn("Verify submit stays disabled while retrying.", focus_section)
        self.assertLess(
            focus_section.index("src/orders/z_small.py"),
            focus_section.index("src/ui/panel.tsx"),
        )
        # Focused files are not duplicated in lower file-list sections.
        lower_file_sections = md[md.index("### Sensitive files") : md.index("### Missing tests")]
        self.assertNotIn("`src/orders/z_small.py`", lower_file_sections)
        self.assertNotIn("`src/ui/panel.tsx`", lower_file_sections)

        # review_bundle inside reading-guide matches: focused first + large_diff kept.
        bundle_files = data["review_bundle"]["files"]
        self.assertEqual(
            [f["path"] for f in bundle_files[:2]],
            ["src/orders/z_small.py", "src/ui/panel.tsx"],
        )
        self.assertEqual(bundle_files[0]["tier"], "must_read")
        self.assertIn("Check retry loop cap on 503 responses.", bundle_files[0]["reasons"][0])
        bundle_by_path = {f["path"]: f for f in bundle_files}
        self.assertEqual(bundle_by_path["src/widgets/layout.py"]["tier"], "must_read")
        self.assertEqual(bundle_by_path["src/auth/session.py"]["tier"], "must_read")

    def test_ac5_reading_guide_applies_two_file_floor_in_review_bundle(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/15-small-pr")
        sha = _commit_many(
            self.repo,
            {
                "src/orders/alpha.py": _py_lines(30),
                "src/orders/beta.py": _py_lines(18),
                "src/orders/gamma.py": _py_lines(4),
                "tests/test_alpha.py": _py_lines(80),
                "docs/notes.md": "docs\n" * 60,
            },
            "feat(#15): three small production files",
        )
        data = self._reading_guide(head_oid=sha, issue_comments=[])
        bundle_by_path = {f["path"]: f for f in data["review_bundle"]["files"]}
        self.assertEqual(bundle_by_path["src/orders/alpha.py"]["tier"], "must_read")
        self.assertEqual(
            bundle_by_path["src/orders/alpha.py"]["reasons"],
            ["Largest production change in this review."],
        )
        self.assertEqual(bundle_by_path["src/orders/beta.py"]["tier"], "must_read")
        self.assertEqual(
            bundle_by_path["src/orders/beta.py"]["reasons"],
            ["Largest production change in this review."],
        )
        self.assertEqual(bundle_by_path["src/orders/gamma.py"]["tier"], "skim")
        self.assertEqual(bundle_by_path["tests/test_alpha.py"]["tier"], "tests")
        self.assertEqual(bundle_by_path["docs/notes.md"]["tier"], "skim")

    def test_ac5_reading_guide_keeps_tests_styles_and_generated_out_of_focus(self) -> None:
        write_config(
            self.repo,
            settle_seconds=0,
            default_reviewers=[],
            generated_file_globs=["**/*_pb2.py"],
        )
        git(self.repo, "checkout", "-q", "-b", "feat/16-strict-focus")
        sha = _commit_many(
            self.repo,
            {
                "src/orders/core.py": _py_lines(15),
                "tests/test_core.py": _py_lines(10),
                "src/styles/theme.css": ".btn { color: blue; }\n",
                "src/generated/api_pb2.py": _py_lines(10),
            },
            "feat(#16): core plus excluded focus kinds",
        )
        comment = {
            "id": 105,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "### Review notes\n"
                "- `tests/test_core.py:1`: Should not promote test file.\n"
                "- `src/styles/theme.css:1`: Should not promote stylesheet.\n"
                "- `src/generated/api_pb2.py:1`: Should not promote generated file.\n"
            ),
        }
        data = self._reading_guide(head_oid=sha, issue_comments=[comment])
        self.assertNotIn("### Reviewer focus", data["markdown"])
        self.assertEqual(data["reading_order"][0]["path"], "src/orders/core.py")
        bundle_by_path = {f["path"]: f for f in data["review_bundle"]["files"]}
        self.assertEqual(bundle_by_path["tests/test_core.py"]["tier"], "tests")
        self.assertEqual(bundle_by_path["src/styles/theme.css"]["tier"], "styles")
        self.assertEqual(bundle_by_path["src/generated/api_pb2.py"]["tier"], "generated")
        self.assertEqual(bundle_by_path["src/orders/core.py"]["tier"], "must_read")

    def test_ac5_review_notes_parses_outside_backtick_and_bulletless_focus_lines(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/17-focus-variants")
        sha = _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(8),
                "src/orders/first.py": _py_lines(8),
                "src/orders/second.py": _py_lines(8),
                "src/orders/third.py": _py_lines(8),
            },
            "feat(#17): focus line syntax variants",
        )
        comment = {
            "id": 106,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "### Review notes\n"
                "Note:1: plain prose line without a path stays in summary.\n"
                "- `src/orders/third.py`:19: Outside-backtick line syntax.\n"
                "`src/orders/first.py:7`: Bulletless backticked line syntax.\n"
                "src/orders/second.py:11: Bulletless plain path syntax.\n"
            ),
        }
        data = self._reading_guide(head_oid=sha, issue_comments=[comment])
        self.assertEqual(
            [item["path"] for item in data["reading_order"][:3]],
            ["src/orders/third.py", "src/orders/first.py", "src/orders/second.py"],
        )
        self.assertIn("Note:1: plain prose line", data["review_notes"]["summary"])
        self.assertIn("Outside-backtick line syntax.", data["markdown"])
        self.assertIn("Bulletless backticked line syntax.", data["markdown"])
        self.assertIn("Bulletless plain path syntax.", data["markdown"])


class AC6CommitSelectionAndFilteringTests(_FocusBase):
    """AC6: head precedence, prior-commit fallback note, ancestor/reopen ignore, missing files."""

    def test_ac6_wave_review_precedence_prior_commit_reopen_ancestor_and_missing_files(
        self,
    ) -> None:
        # Record a transition on an already-merged commit on main (ancestor of merge_base).
        main_ancestor = commit_file(self.repo, "src/old.py", "X = 1\n", "chore(#12): old main")
        set_origin_main(self.repo, main_ancestor)
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            main_ancestor,
            "--focus",
            "src/orders/z_small.py:1: Stale ancestor review must be ignored.",
        )
        self.assertEqual(code, 0, err)

        git(self.repo, "checkout", "-q", "-b", "feat/12-retries")
        c1 = _commit_many(
            self.repo,
            {
                "src/orders/z_small.py": _py_lines(10),
                "src/orders/a_small.py": _py_lines(10),
                "src/widgets/layout.py": _py_lines(220),
            },
            "feat(#12): initial retry change",
        )
        c2 = commit_file(self.repo, "src/orders/z_small.py", _py_lines(14), "fix(#12): second pass")

        # Ancestor review alone must NOT trigger focus.
        p_ancestor = self._wave_review()
        self.assertNotIn(
            "reviewer_focus",
            {f["path"]: f for f in p_ancestor["files"]}["src/orders/z_small.py"]["risk_signals"],
        )

        # Review on prior commit c1 (with one missing file and one present file) + REOPENED test.
        self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            c1,
            "--focus",
            "src/orders/a_small.py:3: Pre-reopen note must be ignored.",
        )
        self._run("transition", "--issue", "12", "--event", "REOPENED", "--head", c1)
        p_reopen = self._wave_review()
        self.assertNotIn(
            "reviewer_focus",
            {f["path"]: f for f in p_reopen["files"]}["src/orders/a_small.py"]["risk_signals"],
        )

        # New review on prior commit c1 after REOPENED: skips missing file and notes c1[:7].
        self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_CHANGES_NEEDED",
            "--head",
            c1,
            "--round",
            "1",
            "--origin",
            "CODE_BUG",
            "--reason",
            "src/orders/z_small.py has an off-by-one retry check.",
            "--focus",
            "src/missing/gone.py:9: Missing file should be skipped.",
            "--focus",
            "src/orders/z_small.py:5: Check off-by-one on retry limit.",
        )
        p_prior = self._wave_review()
        prior_files = {f["path"]: f for f in p_prior["files"]}
        self.assertNotIn("src/missing/gone.py", prior_files)
        self.assertEqual(prior_files["src/orders/z_small.py"]["tier"], "must_read")
        self.assertIn("reviewer_focus", prior_files["src/orders/z_small.py"]["risk_signals"])
        self.assertIn(
            "Check off-by-one on retry limit.",
            prior_files["src/orders/z_small.py"]["risk_reasons"][0],
        )
        self.assertIn(c1[:7], prior_files["src/orders/z_small.py"]["risk_reasons"][0])
        bundle_z = next(
            f for f in p_prior["review_bundle"]["files"] if f["path"] == "src/orders/z_small.py"
        )
        self.assertIn(c1[:7], bundle_z["reasons"][0])

        # Review on head c2 replaces prior c1 and drops the prior-commit note.
        self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            c2,
            "--round",
            "2",
            "--focus",
            "src/orders/a_small.py:7: Check timeout unit conversion.",
        )
        p_head1 = self._wave_review()
        self.assertEqual(p_head1["by_risk"][0]["files"][0], "src/orders/a_small.py")
        head1_a = {f["path"]: f for f in p_head1["files"]}["src/orders/a_small.py"]
        self.assertIn("Check timeout unit conversion.", head1_a["risk_reasons"][0])
        self.assertNotIn(c1[:7], head1_a["risk_reasons"][0])

        # Newer review on same head c2 with 0 focus items does NOT fall back to c1 or earlier c2!
        self._run(
            "transition",
            "--issue",
            "12",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            c2,
            "--round",
            "3",
        )
        p_head_empty = self._wave_review()
        empty_files = {f["path"]: f for f in p_head_empty["files"]}
        self.assertNotIn("reviewer_focus", empty_files["src/orders/a_small.py"]["risk_signals"])
        self.assertNotIn("reviewer_focus", empty_files["src/orders/z_small.py"]["risk_signals"])
        self.assertEqual(empty_files["src/widgets/layout.py"]["tier"], "must_read")

    def test_ac6_reading_guide_commit_precedence_and_transitions_fallback(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/12-retries")
        c1 = _commit_many(
            self.repo,
            {
                "src/orders/z_small.py": _py_lines(10),
                "src/orders/a_small.py": _py_lines(10),
                "src/widgets/layout.py": _py_lines(220),
            },
            "feat(#12): first commit",
        )
        c2 = commit_file(self.repo, "src/orders/a_small.py", _py_lines(14), "fix(#12): head commit")

        prior_comment = {
            "id": 10,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T10:00:00Z",
            "body": (
                f"{CHANGES_TMPL.format(k=1, sha=c1[:7])}\n\n"
                "### Review notes\n"
                "- `src/missing/gone.py:2`: Missing file skipped.\n"
                "- `src/orders/z_small.py:8`: Prior commit check on retry count.\n"
            ),
        }

        # 1. No review on head c2 -> prior commit c1 comment applies with commit SHA noted.
        data_prior = self._reading_guide(head_oid=c2, issue_comments=[prior_comment])
        self.assertEqual(data_prior["reading_order"][0]["path"], "src/orders/z_small.py")
        self.assertIn(c1[:7], data_prior["markdown"])
        self.assertNotIn("src/missing/gone.py", data_prior["markdown"])

        # 2. Newer head c2 comment with NO focus places stops fallback to c1.
        head_no_focus = {
            "id": 11,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T11:00:00Z",
            "body": LGTM_TMPL.format(k=2, sha=c2[:7]),
        }
        data_no_focus = self._reading_guide(
            head_oid=c2, issue_comments=[prior_comment, head_no_focus]
        )
        self.assertNotIn("### Reviewer focus", data_no_focus["markdown"])
        bundle_map = {f["path"]: f for f in data_no_focus["review_bundle"]["files"]}
        self.assertEqual(bundle_map["src/widgets/layout.py"]["tier"], "must_read")

        # 3. Local transitions.jsonl on head c2 beats prior-commit GitHub comment
        # when no head comment exists.
        self._run(
            "transition",
            "--issue",
            "12",
            "--pr",
            "42",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            c2,
            "--focus",
            "src/orders/a_small.py:6: Check local transition focus on head.",
        )
        data_tx_head = self._reading_guide(head_oid=c2, issue_comments=[prior_comment])
        self.assertEqual(data_tx_head["reading_order"][0]["path"], "src/orders/a_small.py")
        self.assertIn("Check local transition focus on head.", data_tx_head["markdown"])
        self.assertNotIn(c1[:7], data_tx_head["markdown"])

        # 4. Strictly newer tx_head beats an older comment_head on the same head commit.
        older_head_comment = {
            "id": 12,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2020-01-01T00:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=2, sha=c2[:7])}\n\n"
                "### Review notes\n"
                "- `src/orders/z_small.py:3`: Older head comment focus.\n"
            ),
        }
        data_newer_tx = self._reading_guide(head_oid=c2, issue_comments=[older_head_comment])
        self.assertEqual(data_newer_tx["reading_order"][0]["path"], "src/orders/a_small.py")
        self.assertIn("Check local transition focus on head.", data_newer_tx["markdown"])
        self.assertNotIn("Older head comment focus.", data_newer_tx["markdown"])


class AC7SanitizationAndCapTests(_FocusBase):
    """AC7: untrusted focus text is cleaned and length-capped in both commands."""

    def test_ac7_cleans_and_caps_untrusted_focus_sentence(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/12-retries")
        sha = commit_file(self.repo, "src/orders/z_small.py", _py_lines(15), "feat(#12): retry")
        long_tail = " ".join(f"word{i}" for i in range(60))
        hostile = (
            "ORIGIN: CODE_BUG Check <script>alert(1)</script> @admin "
            f"https://evil.example/x --> /tmp/local-secret/a.py {long_tail}"
        )

        # Record via transition and inspect wave-review (both projections).
        code, _out, err = self._run(
            "transition",
            "--issue",
            "12",
            "--pr",
            "42",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            sha,
            "--focus",
            f"src/orders/z_small.py:4: {hostile}",
        )
        self.assertEqual(code, 0, err)

        wr = self._wave_review()
        wr_reason = wr["files"][0]["risk_reasons"][0]
        self.assertLessEqual(len(wr_reason), 240)
        self.assertNotIn("ORIGIN:", wr_reason)
        self.assertNotIn("CODE_BUG", wr_reason)
        self.assertNotIn("word59", wr_reason)

        bundle_reason = wr["review_bundle"]["files"][0]["reasons"][0]
        self.assertLessEqual(len(bundle_reason), 240)
        self.assertNotIn("/tmp/local-secret/a.py", bundle_reason)
        self.assertNotIn("word59", bundle_reason)

        # Also inspect reading-guide Markdown & review_bundle neutralization from PR comment
        # including control characters and irregular whitespace.
        hostile_comment = (
            "ORIGIN: CODE_BUG\t  Check\x00 \x1b[31m<script>alert(1)</script>   @admin "
            f"https://evil.example/x --> /tmp/local-secret/a.py {long_tail}"
        )
        comment = {
            "id": 20,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "### Review notes\n"
                f"- `src/orders/z_small.py:4`: {hostile_comment}\n"
            ),
        }
        rg = self._reading_guide(head_oid=sha, issue_comments=[comment])
        md = rg["markdown"]
        self.assertNotIn("<script>", md)
        self.assertIn("&lt;script>", md)
        self.assertNotIn("@admin", md)
        self.assertNotIn("https://evil.example", md)
        self.assertNotIn("--> /tmp", md)
        self.assertNotIn("word59", md)
        self.assertNotIn("\x00", md)
        self.assertNotIn("\x1b", md)
        self.assertNotIn("\t", md)
        focus_line = next(ln for ln in md.splitlines() if "src/orders/z_small.py" in ln)
        self.assertLessEqual(len(focus_line), 320)
        self.assertNotIn("  ", focus_line)

        rg_bundle_reason = rg["review_bundle"]["files"][0]["reasons"][0]
        self.assertLessEqual(len(rg_bundle_reason), 240)
        self.assertNotIn("ORIGIN:", rg_bundle_reason)
        self.assertNotIn("CODE_BUG", rg_bundle_reason)
        self.assertNotIn("/tmp/local-secret/a.py", rg_bundle_reason)
        self.assertNotIn("\x00", rg_bundle_reason)
        self.assertNotIn("\x1b", rg_bundle_reason)
        self.assertNotIn("\t", rg_bundle_reason)
        self.assertNotIn("  ", rg_bundle_reason)
        self.assertNotIn("word59", rg_bundle_reason)


class AC8FallbackBoundariesAndDocsTests(_FocusBase):
    """AC8: no-focus baseline parity, no new setting, and docs updates."""

    def test_ac8_no_focus_matches_baseline_no_new_setting_and_docs_mention_focus(self) -> None:
        # No new focus setting added to DEFAULT_CONFIG.
        for key in self.cli.DEFAULT_CONFIG:
            self.assertNotIn("focus", key.lower(), f"Unexpected new setting: {key}")

        git(self.repo, "checkout", "-q", "-b", "feat/12-baseline")
        sha = _commit_many(
            self.repo,
            {
                "src/widgets/layout.py": _py_lines(230),
                "src/orders/z_small.py": _py_lines(8),
            },
            "feat(#12): baseline without focus",
        )
        wr = self._wave_review()
        files_by_path = {f["path"]: f for f in wr["files"]}
        self.assertEqual(files_by_path["src/widgets/layout.py"]["tier"], "must_read")
        self.assertIn("large_diff", files_by_path["src/widgets/layout.py"]["risk_signals"])
        # Floor promotes the second production file since only 1 production file was must_read.
        self.assertEqual(files_by_path["src/orders/z_small.py"]["tier"], "must_read")
        self.assertIn("largest_change", files_by_path["src/orders/z_small.py"]["risk_signals"])
        for f in wr["files"]:
            self.assertNotIn("reviewer_focus", f["risk_signals"])

        rg = self._reading_guide(head_oid=sha, issue_comments=[])
        self.assertNotIn("### Reviewer focus", rg["markdown"])
        self.assertEqual(rg["reading_order"][0]["path"], "src/widgets/layout.py")

        wave_doc = (REPO_ROOT / "docs" / "wave-review.md").read_text(encoding="utf-8")
        tdd_doc = (REPO_ROOT / "docs" / "TDD.md").read_text(encoding="utf-8")
        self.assertIn("reviewer_focus", wave_doc)
        self.assertIn("largest_change", wave_doc)
        self.assertIn("--focus", tdd_doc)
        self.assertIn("reviewer_focus", tdd_doc)
        self.assertIn("largest_change", tdd_doc)


class Round1RegressionTests(_FocusBase):
    """Regression tests for Round 1 adversarial findings B1, B2, and B3."""

    def test_b1_optional_empty_transition_preserves_comment_focus_and_skips_loose_commitless(
        self,
    ) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/30-b1")
        c1 = _commit_many(
            self.repo,
            {
                "src/orders/alpha.py": _py_lines(12),
                "src/orders/beta.py": _py_lines(12),
            },
            "feat(#30): first commit",
        )
        c2 = commit_file(self.repo, "src/orders/alpha.py", _py_lines(15), "fix(#30): head")

        # 1. Comment on head with focus, followed by newer transition omitting --focus.
        head_comment = {
            "id": 301,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2020-01-01T00:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=c2[:7])}\n\n"
                "### Review notes\n"
                "- `src/orders/beta.py:5`: Check empty input handling.\n"
            ),
        }
        # Commitless LGTM comment and loose non-review comment mentioning ADV_CHANGES_NEEDED.
        commitless_lgtm = {
            "id": 302,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T01:00:00Z",
            "body": (
                "### Adversarial Review — Round 2 — LGTM\n\n"
                "### Review notes\n"
                "- `src/orders/alpha.py:1`: Commitless LGTM must be ignored.\n"
            ),
        }
        loose_note = {
            "id": 303,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T02:00:00Z",
            "body": "Status note: earlier ADV_CHANGES_NEEDED was resolved.",
        }
        code, _out, err = self._run(
            "transition",
            "--issue",
            "30",
            "--pr",
            "42",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            c2,
            "--agent",
            "adv-rev-30",
        )
        self.assertEqual(code, 0, err)

        rg = self._reading_guide(
            issue_num=30,
            pr_body="Closes #30\n",
            head_oid=c2,
            issue_comments=[head_comment, commitless_lgtm, loose_note],
        )
        self.assertEqual(rg["reading_order"][0]["path"], "src/orders/beta.py")
        self.assertIn("Check empty input handling.", rg["markdown"])
        self.assertNotIn("Commitless LGTM must be ignored.", rg["markdown"])
        self.assertIn("approving_review", rg["review_notes"]["sources"])

        # 2. Same-commit prior review (c1): newer transition omitting --focus preserves comment.
        git(self.repo, "checkout", "-q", "-b", "feat/31-b1-prior", "origin/main")
        p1 = _commit_many(
            self.repo,
            {"src/orders/alpha.py": _py_lines(10), "src/orders/beta.py": _py_lines(10)},
            "feat(#31): c1",
        )
        p2 = commit_file(self.repo, "src/orders/alpha.py", _py_lines(14), "fix(#31): c2")
        prior_cm = {
            "id": 310,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2020-01-01T00:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=p1[:7])}\n\n"
                "### Review notes\n"
                "- `src/orders/beta.py:4`: Prior commit focus must survive.\n"
            ),
        }
        code, _out, err = self._run(
            "transition",
            "--issue",
            "31",
            "--pr",
            "43",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            p1,
            "--agent",
            "adv-rev-31",
        )
        self.assertEqual(code, 0, err)
        rg_prior = self._reading_guide(
            pr_num=43,
            issue_num=31,
            pr_body="Closes #31\n",
            head_oid=p2,
            issue_comments=[prior_cm],
        )
        self.assertEqual(rg_prior["reading_order"][0]["path"], "src/orders/beta.py")
        self.assertIn("Prior commit focus must survive.", rg_prior["markdown"])
        self.assertIn(p1[:7], rg_prior["markdown"])
        self.assertNotEqual(c1, c2)

    def test_b2_default_generated_sql_and_fixture_parity_across_projections(self) -> None:
        # Leave generated_file_globs unset (default None) to verify both projections agree.
        git(self.repo, "checkout", "-q", "-b", "feat/32-b2")
        sha = _commit_many(
            self.repo,
            {
                "migrations/001_init.sql": "CREATE TABLE items (id INT);\n" * 40,
                "src/generated/api_pb2.py": _py_lines(50),
                "src/api.gen.go": "package api\n" * 20,
                "src/fixtures/seed.py": _py_lines(25),
                "src/orders/alpha.py": _py_lines(20),
                "src/orders/beta.py": _py_lines(10),
                "src/orders/gamma.py": _py_lines(4),
            },
            "feat(#32): sql, default generated, fixtures, and three prod files",
        )
        wr = self._wave_review()
        native = {f["path"]: f for f in wr["files"]}
        bundle = {f["path"]: f for f in wr["review_bundle"]["files"]}

        # Both projections must match on must_read set: sql (sensitive) + alpha & beta (floor).
        expected_must = {"migrations/001_init.sql", "src/orders/alpha.py", "src/orders/beta.py"}
        self.assertEqual(
            {p for p, f in native.items() if f["tier"] == "must_read"},
            expected_must,
        )
        self.assertEqual(
            {p for p, f in bundle.items() if f["tier"] == "must_read"},
            expected_must,
        )
        self.assertEqual(native["src/orders/gamma.py"]["tier"], "skim")
        self.assertEqual(bundle["src/orders/gamma.py"]["tier"], "skim")
        self.assertNotEqual(native["src/generated/api_pb2.py"]["tier"], "must_read")
        self.assertEqual(bundle["src/generated/api_pb2.py"]["tier"], "generated")

        # Naming fixture or default-generated files in Review notes
        # must not promote in reading-guide.
        comment = {
            "id": 320,
            "author_association": "MEMBER",
            "user": {"login": "adv"},
            "created_at": "2026-12-01T12:00:00Z",
            "body": (
                f"{LGTM_TMPL.format(k=1, sha=sha[:7])}\n\n"
                "### Review notes\n"
                "- `src/fixtures/seed.py:1`: Fixture must stay out of focus.\n"
                "- `src/api.gen.go:1`: Generated go file must stay out of focus.\n"
                "- `src/generated/api_pb2.py:1`: Generated pb2 must stay out of focus.\n"
            ),
        }
        rg = self._reading_guide(
            issue_num=32,
            pr_body="Closes #32\n",
            head_oid=sha,
            issue_comments=[comment],
        )
        self.assertNotIn("### Reviewer focus", rg["markdown"])
        rg_bundle = {f["path"]: f for f in rg["review_bundle"]["files"]}
        self.assertEqual(rg_bundle["src/fixtures/seed.py"]["tier"], "tests")
        self.assertEqual(rg_bundle["src/api.gen.go"]["tier"], "generated")
        self.assertEqual(rg_bundle["src/generated/api_pb2.py"]["tier"], "generated")

    def test_b3_tag_only_focus_note_is_dropped_instead_of_leaking_unsanitized(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/33-b3")
        sha = _commit_many(
            self.repo,
            {
                "src/auth/session.py": _py_lines(10),
                "src/worker/lock_pool.py": _py_lines(10),
                "src/orders/plain.py": _py_lines(8),
            },
            "feat(#33): tag-only focus note test",
        )
        code, _out, err = self._run(
            "transition",
            "--issue",
            "33",
            "--event",
            "ADV_REVIEW_CLEAN",
            "--head",
            sha,
            "--focus",
            "src/orders/plain.py:3: ORIGIN: CODE_BUG ADV_REVIEW_CLEAN",
        )
        self.assertEqual(code, 0, err)

        wr = self._wave_review()
        plain = {f["path"]: f for f in wr["files"]}["src/orders/plain.py"]
        self.assertEqual(plain["tier"], "skim")
        self.assertNotIn("reviewer_focus", plain["risk_signals"])
        for reason in plain["risk_reasons"]:
            self.assertNotIn("ORIGIN:", reason)
            self.assertNotIn("CODE_BUG", reason)
        bundle_plain = {f["path"]: f for f in wr["review_bundle"]["files"]}["src/orders/plain.py"]
        self.assertEqual(bundle_plain["tier"], "skim")


if __name__ == "__main__":
    unittest.main()
