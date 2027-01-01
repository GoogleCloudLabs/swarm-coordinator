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

"""Exercise overlap modes through the public CLI with real Git refs and ticket files."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import (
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


class OverlappingTicketsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.scratch = Path(scratch)
        self.repo = make_repo(self.scratch / "repo")
        commit_file(self.repo, "src/app.py", "value = 1\n", "add app")
        set_origin_main(self.repo)

    def command(self, command: str, *flags: str, expected: int = 0) -> Any:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), command, "--json", *flags]
        )
        self.assertEqual(code, expected, err or out)
        return json.loads(out)

    def config(self, **settings: Any) -> None:
        settings = {"auto_merge": True, **settings}
        write_config(self.repo, backlog_source="local", gate_command="true", **settings)

    def tickets(self, *entries: tuple[int, str]) -> None:
        directory = self.repo / ".agents/coordinator/tickets"
        directory.mkdir(parents=True, exist_ok=True)
        for issue, body in entries:
            (directory / f"{issue}.md").write_text(
                f"# Ticket {issue}\n\n{body}\n", encoding="utf-8"
            )

    def branch(self, path: str = "src/app.py") -> Path:
        worktree = self.scratch / "lane"
        git(self.repo, "worktree", "add", "-b", "feat/10-lane", str(worktree))
        commit_file(worktree, path, "value = 2\n", "change lane file")
        return worktree

    def gate(self, worktree: Path, *flags: str, expected: int = 0) -> dict[str, Any]:
        return self.command(
            "verify-gate", "--issue", "10", "--worktree", str(worktree), *flags, expected=expected
        )

    def test_config_reports_default_and_invalid_fallback(self) -> None:
        for settings in ({}, {"overlapping_tickets": "parallel"}, {"overlapping_tickets": None}):
            with self.subTest(settings=settings):
                self.config(**settings)
                for cmd in ("info", "backlog"):
                    out = self.command(cmd)
                    self.assertEqual(out["overlapping_tickets"], "wait")
                    warnings = out.get("config_warnings", [])
                    self.assertEqual(
                        any("overlapping_tickets" in w for w in warnings), bool(settings)
                    )

    def test_together_falls_back_when_automatic_merges_are_disabled(self) -> None:
        for options in ({"auto_merge": False}, {"auto_merge": True, "dry_run": True}):
            with self.subTest(options=options):
                self.config(overlapping_tickets="together", **options)
                for cmd in ("info", "backlog"):
                    out = self.command(cmd)
                    self.assertEqual(out["overlapping_tickets"], "wait")
                    self.assertTrue(
                        any("auto_merge" in warning for warning in out["config_warnings"])
                    )

    def test_published_head_is_held_when_host_base_moves_past_its_receipt(self) -> None:
        bare = self.scratch / "remote.git"
        git(self.repo, "init", "--bare", str(bare))
        git(self.repo, "remote", "set-url", "origin", str(bare))
        git(self.repo, "push", "origin", "main")
        worktree = self.branch()
        head = git(worktree, "rev-parse", "HEAD")
        record_gate_pass(self.repo, head, issue=10)
        self.tickets((10, "Edit `src/app.py`."))
        self.config(
            overlapping_tickets="together",
            settle_seconds=0,
            owner_login="leaddev",
            human_review_labels=[],
        )
        comment = review_comment(
            f"### Adversarial Review \N{EM DASH} Round 1 (`{head[:7]}`) \N{EM DASH} LGTM",
            at="2026-11-07T11:06:00Z",
        )
        node = pr_node(
            10, head, is_draft=False, comments=[comment], extra={"mergeable": "MERGEABLE"}
        )
        with mock.patch.object(
            self.cli, "_fetch_open_prs_with_fallback", return_value=([node], None)
        ):
            self.assertEqual("READY_TO_MERGE", self.command("prs", "--no-fetch")[0]["next_action"])
            previous = git(self.repo, "rev-parse", "main")
            commit_file(self.repo, "src/sibling.py", "value = 3\n", "advance host base")
            git(self.repo, "push", "origin", "main")
            set_origin_main(self.repo, previous)
            out = self.command("prs", "--no-fetch")[0]
            self.assertTrue(out["verified_local_gate_on_head"])
            self.assertEqual("STALE_BASE_NEEDS_MERGE", out["next_action"])
            out = self.command("promote-ready", "--pr", "10", "--no-fetch", expected=1)
            self.assertIn(
                "STALE_BASE_NEEDS_MERGE", {blocker["code"] for blocker in out["blockers"]}
            )

    def test_backlog_releases_only_same_wave_non_sensitive_locks(self) -> None:
        self.tickets(
            (10, "Edit `src/app.py` and `src/restricted.py`."),
            (11, "Edit `src/app.py` and `src/restricted.py`."),
            (12, "Depends on: #10\nEdit `src/app.py`."),
            (13, "Blocked by #10\nEdit `src/app.py`."),
            (14, "**Labels:** human-only\nEdit `src/app.py`."),
            (15, "The alert first appeared after #10. Edit `src/app.py`."),
        )
        worktree = self.branch()
        commit_file(worktree, "src/restricted.py", "value = 1\n", "add sensitive file")
        for mode in ("wait", "together"):
            with self.subTest(mode=mode):
                self.config(overlapping_tickets=mode, sensitive_paths=["src/restricted.py"])
                out = self.command("backlog", "--wave-issues", "10")
                self.assertEqual(out["overlapping_tickets"], mode)
                self.assertEqual([14], [row["number"] for row in out["human_only"]])
                rows = {row["number"]: row for row in out["dispatchable_ready"]}
                expected = (
                    ["src/app.py", "src/restricted.py"] if mode == "wait" else ["src/restricted.py"]
                )
                self.assertEqual(
                    expected, sorted(hit["path"] for hit in rows[11]["mentioned_active_edit_files"])
                )
                if mode == "together":
                    self.assertEqual({12, 13}, {row["number"] for row in out["blocked"]})
                    self.assertIn(15, rows)
                    for other_wave in ((), ("--wave-issues", "20")):
                        out = self.command("backlog", *other_wave)
                        rows = {row["number"]: row for row in out["dispatchable_ready"]}
                        hits = rows[11]["mentioned_active_edit_files"]
                        self.assertIn("src/app.py", [hit["path"] for hit in hits])

    def test_backlog_only_wait_offers_bundles(self) -> None:
        self.tickets((10, "Edit `src/app.py`."), (11, "Edit `src/app.py`."))
        self.config(overlapping_tickets="wait")
        self.assertTrue(self.command("backlog")["bundle_candidates"])
        self.config(overlapping_tickets="together")
        self.assertEqual([], self.command("backlog")["bundle_candidates"])

    def test_gate_releases_peer_lock_but_rejects_other_paths(self) -> None:
        worktree = self.branch()
        peer_lock = ("--locked-files", "src/app.py")
        self.config(overlapping_tickets="wait")
        out = self.gate(worktree, "--assigned-files", "src/app.py", *peer_lock, expected=1)
        self.assertEqual(["src/app.py"], out["locked_file_collisions"])
        self.config(overlapping_tickets="together")
        out = self.gate(worktree, "--assigned-files", "src/app.py", *peer_lock)
        self.assertTrue(out["receipt_recorded"])
        out = self.gate(worktree, "--assigned-files", "src/other.py", *peer_lock, expected=1)
        self.assertEqual(["src/app.py"], out["assigned_file_drift"])
        out = self.gate(worktree, "--exclusive-locked-files", "src/app.py", expected=1)
        self.assertEqual(["src/app.py"], out["locked_file_collisions"])
        self.config(overlapping_tickets="together", sensitive_paths=["src/app.py"])
        out = self.gate(worktree, *peer_lock, expected=1)
        self.assertEqual(["src/app.py"], out["locked_file_collisions"])

    def test_gate_requires_current_base_in_each_delivery_mode(self) -> None:
        worktree = self.branch()
        prior_base = git(self.repo, "rev-parse", "main")
        current_base = commit_file(self.repo, "src/other.py", "value = 3\n", "merge sibling")
        for mode in ("local_branch", "github_pr", "wave_preview"):
            with self.subTest(mode=mode):
                set_origin_main(self.repo, prior_base if mode == "local_branch" else current_base)
                self.config(delivery_mode=mode, overlapping_tickets="together")
                out = self.gate(worktree, "--base", prior_base, expected=1)
                self.assertFalse(out["receipt_recorded"])
                self.assertIn("base", out["base_error"])
        git(worktree, "merge", "--no-edit", "main")
        self.assertTrue(self.gate(worktree)["receipt_recorded"])

    def test_gate_uses_remote_base_for_preview_when_local_base_is_behind(self) -> None:
        initial = git(self.repo, "rev-parse", "main")
        commit_file(self.repo, "src/base.py", "value = 3\n", "advance remote base")
        set_origin_main(self.repo)
        worktree = self.branch()
        git(self.repo, "update-ref", "refs/heads/main", initial)
        self.config(delivery_mode="wave_preview", overlapping_tickets="together")
        out = self.gate(worktree, "--assigned-files", "src/app.py")
        self.assertEqual(["src/app.py"], out["changed_files"])

    def test_gate_reports_missing_preview_ref_without_a_traceback(self) -> None:
        self.config(delivery_mode="wave_preview", overlapping_tickets="together")
        worktree = self.branch()
        out = self.gate(worktree, "--base", "preview/wave-999", expected=1)
        self.assertFalse(out["receipt_recorded"])
        self.assertIn("preview/wave-999", out["base_error"])

    def test_gate_requires_current_preview_tip_when_integrating_a_lane(self) -> None:
        preview = self.scratch / "preview"
        git(self.repo, "worktree", "add", "-b", "preview/wave-1", str(preview))
        worktree = self.branch()
        self.config(delivery_mode="wave_preview", overlapping_tickets="together")
        commit_file(preview, "src/other.py", "value = 3\n", "merge sibling")
        out = self.gate(worktree, "--base", "preview/wave-1", expected=1)
        self.assertIn("preview/wave-1", out["base_error"])
        git(worktree, "merge", "--no-edit", "preview/wave-1")
        out = self.gate(worktree, "--base", "preview/wave-1", "--assigned-files", "src/app.py")
        self.assertEqual(["src/app.py"], out["changed_files"])
        self.assertTrue(out["receipt_recorded"])
