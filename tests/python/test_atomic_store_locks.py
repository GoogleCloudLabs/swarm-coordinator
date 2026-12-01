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

"""Crash-safe atomic writes and dedicated locks for escapes, CI failures, and members (#101)."""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from _support import load_cli, make_repo, run_cli, write_config

REPO_ROOT = Path(__file__).resolve().parents[2]
COORD_LIB = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_lib"
UTC = timezone.utc


class _SimulatedDiskError(OSError):
    """Distinct OSError raised by crash-simulation hooks."""


class AtomicStoreLockTests(unittest.TestCase):
    """AC1..AC5 tests for #101 atomic writes, fsync, temp cleanup, and dedicated lockfiles."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = make_repo(Path(tmp.name) / "repo")
        write_config(self.repo, merged_retention_hours=24)
        self.runtime = self.repo / ".agents" / "coordinator" / "runtime"
        self.runtime.mkdir(parents=True, exist_ok=True)

    def _run(self, *args: str) -> tuple[int, str, str]:
        return run_cli(self.cli, ["--repo-dir", str(self.repo), *args])

    def test_ac1_zero_truncate_calls_in_escapes_ci_failures_models(self) -> None:
        """AC1: escapes.py, ci_failures.py, and models.py contain zero fh.truncate() calls."""
        for fname in ("escapes.py", "ci_failures.py", "models.py"):
            path = COORD_LIB / fname
            src = path.read_text(encoding="utf-8")
            tree = ast.parse(src, filename=str(path))
            truncate_calls: list[int] = []
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "truncate"
                ):
                    truncate_calls.append(node.lineno)
            self.assertEqual(
                truncate_calls,
                [],
                f"{fname} still calls .truncate() at lines {truncate_calls}",
            )

    def test_ac2_atomic_write_text_fsyncs_and_removes_temp_on_failure(self) -> None:
        """AC2/AC3: _atomic_write_text fsyncs before os.replace and cleans temp on failure."""
        from coord_lib.transitions import _atomic_write_text

        target = self.runtime / "sample.json"
        original = b'{"initial": true}\n'
        target.write_bytes(original)

        fsync_fds: list[int] = []
        orig_fsync = os.fsync
        orig_replace = os.replace
        call_order: list[str] = []

        def tracked_fsync(fd: int) -> None:
            fsync_fds.append(fd)
            call_order.append("fsync")
            orig_fsync(fd)

        def tracked_replace(src: Any, dst: Any) -> None:
            call_order.append("replace")
            orig_replace(src, dst)

        with (
            mock.patch("os.fsync", side_effect=tracked_fsync),
            mock.patch("os.replace", side_effect=tracked_replace),
        ):
            _atomic_write_text(target, '{"initial": false}\n')

        self.assertEqual(call_order, ["fsync", "replace", "fsync"])
        self.assertEqual(len(fsync_fds), 2)
        self.assertEqual(target.read_text(encoding="utf-8"), '{"initial": false}\n')
        self.assertEqual(sorted(p.name for p in self.runtime.iterdir()), ["sample.json"])

        # Reset and fail inside os.fsync -> original bytes preserved, zero stray temp files.
        target.write_bytes(original)
        with mock.patch("os.fsync", side_effect=_SimulatedDiskError("fsync failed")):
            with self.assertRaises(_SimulatedDiskError):
                _atomic_write_text(target, '{"corrupt": true}\n')
        self.assertEqual(target.read_bytes(), original)
        self.assertEqual(sorted(p.name for p in self.runtime.iterdir()), ["sample.json"])

        # Fail inside os.replace -> original bytes preserved, zero stray temp files.
        with mock.patch("os.replace", side_effect=_SimulatedDiskError("replace failed")):
            with self.assertRaises(_SimulatedDiskError):
                _atomic_write_text(target, '{"corrupt": true}\n')
        self.assertEqual(target.read_bytes(), original)
        self.assertEqual(sorted(p.name for p in self.runtime.iterdir()), ["sample.json"])

    def test_ac2_atomic_write_text_parent_dir_fsync_closes_fd_and_handles_oserror(self) -> None:
        """_atomic_write_text fsyncs parent dir, closes dir_fd on error, and ignores OSError."""
        import errno

        from coord_lib.transitions import _atomic_write_text

        target = self.runtime / "dirsync.json"
        target.write_text('{"v": 0}\n', encoding="utf-8")

        orig_open = os.open
        orig_fsync = os.fsync
        orig_close = os.close
        orig_replace = os.replace
        sentinel_dir_fd = 98765
        events: list[str] = []
        o_accmode = getattr(os, "O_ACCMODE", 3)
        o_rdonly = getattr(os, "O_RDONLY", 0)

        def fake_open(path: Any, flags: int, mode: int = 0o777, *args: Any, **kwargs: Any) -> int:
            if Path(path) == self.runtime:
                self.assertEqual(flags & o_accmode, o_rdonly)
                events.append("open_dir")
                return sentinel_dir_fd
            return orig_open(path, flags, mode, *args, **kwargs)

        def fake_fsync(fd: int) -> None:
            if fd == sentinel_dir_fd:
                events.append("fsync_dir")
                return
            orig_fsync(fd)

        def fake_close(fd: int) -> None:
            if fd == sentinel_dir_fd:
                events.append("close_dir")
                return
            orig_close(fd)

        def fake_replace(src: Any, dst: Any) -> None:
            events.append("replace")
            orig_replace(src, dst)

        with (
            mock.patch("os.open", side_effect=fake_open),
            mock.patch("os.fsync", side_effect=fake_fsync),
            mock.patch("os.close", side_effect=fake_close),
            mock.patch("os.replace", side_effect=fake_replace),
        ):
            _atomic_write_text(target, '{"v": 1}\n')

        self.assertEqual(events, ["replace", "open_dir", "fsync_dir", "close_dir"])
        self.assertEqual(target.read_text(encoding="utf-8"), '{"v": 1}\n')

        # Dir fsync raising EINVAL still closes dir_fd and succeeds cleanly.
        events.clear()

        def failing_dir_fsync(fd: int) -> None:
            if fd == sentinel_dir_fd:
                events.append("fsync_dir_einval")
                raise OSError(errno.EINVAL, "Invalid argument")
            orig_fsync(fd)

        with (
            mock.patch("os.open", side_effect=fake_open),
            mock.patch("os.fsync", side_effect=failing_dir_fsync),
            mock.patch("os.close", side_effect=fake_close),
            mock.patch("os.replace", side_effect=fake_replace),
        ):
            _atomic_write_text(target, '{"v": 2}\n')

        self.assertEqual(events, ["replace", "open_dir", "fsync_dir_einval", "close_dir"])
        self.assertEqual(target.read_text(encoding="utf-8"), '{"v": 2}\n')

        # Dir open raising EACCES degrades cleanly without error.
        events.clear()

        def failing_dir_open(
            path: Any, flags: int, mode: int = 0o777, *args: Any, **kwargs: Any
        ) -> int:
            if Path(path) == self.runtime:
                self.assertEqual(flags & o_accmode, o_rdonly)
                events.append("open_dir_eacces")
                raise OSError(errno.EACCES, "Permission denied")
            return orig_open(path, flags, mode, *args, **kwargs)

        with (
            mock.patch("os.open", side_effect=failing_dir_open),
            mock.patch("os.fsync", side_effect=fake_fsync),
            mock.patch("os.close", side_effect=fake_close),
            mock.patch("os.replace", side_effect=fake_replace),
        ):
            _atomic_write_text(target, '{"v": 3}\n')

        self.assertEqual(events, ["replace", "open_dir_eacces"])
        self.assertEqual(target.read_text(encoding="utf-8"), '{"v": 3}\n')
        self.assertEqual(sorted(p.name for p in self.runtime.iterdir()), ["dirsync.json"])

        # Unexpected hardware OSError (e.g. EIO) on dir fsync closes dir_fd and propagates.
        events.clear()

        def eio_dir_fsync(fd: int) -> None:
            if fd == sentinel_dir_fd:
                events.append("fsync_dir_eio")
                raise OSError(errno.EIO, "I/O error")
            orig_fsync(fd)

        with (
            mock.patch("os.open", side_effect=fake_open),
            mock.patch("os.fsync", side_effect=eio_dir_fsync),
            mock.patch("os.close", side_effect=fake_close),
            mock.patch("os.replace", side_effect=fake_replace),
        ):
            with self.assertRaises(OSError) as ctx:
                _atomic_write_text(target, '{"v": 4}\n')
        self.assertEqual(ctx.exception.errno, errno.EIO)
        self.assertEqual(events, ["replace", "open_dir", "fsync_dir_eio", "close_dir"])
        self.assertEqual(sorted(p.name for p in self.runtime.iterdir()), ["dirsync.json"])

    def _seed_escapes_file(self) -> tuple[Path, bytes]:
        escapes_path = self.runtime / "human_escapes.jsonl"
        row_other = {
            "ts": "2026-11-05T10:00:00Z",
            "repo_slug": "acme-org/other-service",
            "pr": 999,
            "issue": 999,
            "classification": "escape",
            "distilled": False,
        }
        row_mine = {
            "ts": "2026-11-06T12:00:00Z",
            "updated_at": "2026-11-06T12:00:00Z",
            "repo_slug": "acme-org/widget-api",
            "pr": 55,
            "issue": 55,
            "title": "Fix widget",
            "area": "area:cli",
            "human_reviewers": ["alice"],
            "adv_lgtm_oid": "0000000000000001",
            "merged_head_oid": "0000000000000002",
            "reviewer_comments": [
                {"author": "alice", "path": "src/a.py", "line": 1, "body": "Approved."}
            ],
            "fix_files": ["src/a.py"],
            "distilled": False,
            "auto_detected": True,
            "detection": "action_phrase",
            "classification": "escape",
            "rule": "action_phrase",
        }
        raw = (
            json.dumps(row_other) + "\n" + "{malformed-escape-line\n" + json.dumps(row_mine) + "\n"
        ).encode("utf-8")
        escapes_path.write_bytes(raw)
        return escapes_path, raw

    def _assert_only_expected_runtime_files(
        self, pre_names: set[str], lock_name: str, *, allow_reclassify_bak: bool = False
    ) -> None:
        post_names = {p.name for p in self.runtime.iterdir()}
        self.assertIn(lock_name, post_names)
        added = sorted(post_names - pre_names - {lock_name, ".gitignore"})
        if allow_reclassify_bak:
            self.assertEqual(len(added), 1, f"Unexpected runtime files added: {added}")
            self.assertRegex(added[0], r"^human_escapes\.jsonl\.before-reclassify\..+\.bak$")
        else:
            self.assertEqual(added, [], f"Unexpected stray runtime files added: {added}")

    def test_ac2_ac3_escapes_all_rewrites_crash_safe_and_hold_dedicated_lock(self) -> None:
        """AC2/AC3: All 4 escapes.py rewrite paths survive fsync/replace faults intact."""
        escapes_path, orig_bytes = self._seed_escapes_file()
        lock_path = escapes_path.with_name(f"{escapes_path.name}.lock")

        # 1. cmd_escapes (--mark-distilled)
        for patch_target in ("os.fsync", "os.replace"):
            pre_names = {p.name for p in self.runtime.iterdir()}
            with mock.patch(patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")):
                with self.assertRaises(_SimulatedDiskError):
                    self._run("escapes", "--mark-distilled", "55", "--cause", "code")
            self.assertEqual(escapes_path.read_bytes(), orig_bytes)
            self._assert_only_expected_runtime_files(pre_names, lock_path.name)

        # 2. auto_record_human_escape
        for patch_target in ("os.fsync", "os.replace"):
            pre_names = {p.name for p in self.runtime.iterdir()}
            with mock.patch(patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")):
                with self.assertRaises(_SimulatedDiskError):
                    self.cli.auto_record_human_escape(
                        self.repo,
                        "acme-org/widget-api",
                        pr_num=56,
                        issue_num=56,
                        title="New escape",
                        area="area:cli",
                        head_oid="0000000000000003",
                        adv_lgtm_oid="0000000000000001",
                        reviewers=["bob"],
                        comments=[{"author": "bob", "path": "x.py", "line": 2, "body": "Fix it."}],
                        fix_files=["x.py"],
                        detection="changes_requested",
                    )
            self.assertEqual(escapes_path.read_bytes(), orig_bytes)
            self._assert_only_expected_runtime_files(pre_names, lock_path.name)

        # 3. reclassify_escapes (--offline reclassifies row 55 from escape -> not_escape)
        for patch_target in ("os.fsync", "os.replace"):
            escapes_path.write_bytes(orig_bytes)
            pre_names = {p.name for p in self.runtime.iterdir()}
            with mock.patch(patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")):
                with self.assertRaises(_SimulatedDiskError):
                    self._run("escapes", "--reclassify", "--offline")
            self.assertEqual(
                escapes_path.read_bytes(),
                orig_bytes,
                f"reclassify_escapes corrupted human_escapes.jsonl when {patch_target} failed",
            )
            self._assert_only_expected_runtime_files(
                pre_names, lock_path.name, allow_reclassify_bak=True
            )

        # 4. cmd_record_escape
        escapes_path.write_bytes(orig_bytes)
        pr_gql = {
            "data": {
                "repository": {
                    "pullRequest": {
                        "number": 77,
                        "title": "PR 77",
                        "body": "Closes #77",
                        "headRefName": "feat/77-test",
                        "headRefOid": "0000000000000007",
                        "mergeCommit": {"oid": "0000000000000008"},
                        "author": {"login": "dev-bot"},
                        "reviews": {
                            "nodes": [
                                {
                                    "authorAssociation": "COLLABORATOR",
                                    "author": {"login": "alice"},
                                    "state": "CHANGES_REQUESTED",
                                    "submittedAt": "2026-11-07T12:15:00Z",
                                    "commit": {"oid": "0000000000000005"},
                                    "body": "Missing check.",
                                }
                            ]
                        },
                        "comments": {"nodes": []},
                        "reviewThreads": {"nodes": []},
                        "commits": {"nodes": []},
                        "files": {"nodes": [{"path": "src/a.py"}]},
                    }
                }
            }
        }
        iss_gql = {
            "data": {
                "repository": {"issue": {"number": 77, "labels": {"nodes": [{"name": "area:cli"}]}}}
            }
        }
        with (
            mock.patch.object(self.cli, "gql", side_effect=[pr_gql, iss_gql, pr_gql, iss_gql]),
            mock.patch.object(
                self.cli,
                "summarize_adversarial_reviews",
                return_value={
                    "had_prior_adv_lgtm": True,
                    "first_adv_lgtm_dt": datetime(2026, 11, 7, 12, 0, tzinfo=UTC),
                    "adv_lgtm_short_oids": ["0000000"],
                },
            ),
        ):
            for patch_target in ("os.fsync", "os.replace"):
                pre_names = {p.name for p in self.runtime.iterdir()}
                with mock.patch(
                    patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")
                ):
                    with self.assertRaises(_SimulatedDiskError):
                        self._run("record-escape", "--pr", "77", "--issue", "77")
                self.assertEqual(escapes_path.read_bytes(), orig_bytes)
                self._assert_only_expected_runtime_files(pre_names, lock_path.name)

    def test_ac2_ac3_ci_failures_all_rewrites_crash_safe_and_hold_dedicated_lock(self) -> None:
        """AC2/AC3: Both ci_failures.py rewrite paths survive fsync/replace faults intact."""
        ci_path = self.runtime / "ci_failures.jsonl"
        lock_path = ci_path.with_name(f"{ci_path.name}.lock")
        orig_row = {
            "id": "40:0000001:unit-tests",
            "recorded_at": "2026-11-07T12:00:00Z",
            "repo_slug": "acme-org/widget-api",
            "pr": 40,
            "issue": 40,
            "signature": "test:tests/test_a.py::test_x",
            "occurrences": 1,
            "category": "REPEATABLE_PITFALL",
            "recommended_action": "ADD_PITFALL",
            "resolved": False,
        }
        orig_bytes = (json.dumps(orig_row) + "\n").encode("utf-8")
        ci_path.write_bytes(orig_bytes)

        # 1. cmd_ci_failures --mark-resolved
        for patch_target in ("os.fsync", "os.replace"):
            pre_names = {p.name for p in self.runtime.iterdir()}
            with mock.patch(patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")):
                with self.assertRaises(_SimulatedDiskError):
                    self._run(
                        "ci-failures",
                        "--mark-resolved",
                        "40:0000001:unit-tests",
                        "--resolution-kind",
                        "pitfall",
                        "--resolution-ref",
                        "added rule",
                    )
            self.assertEqual(ci_path.read_bytes(), orig_bytes)
            self._assert_only_expected_runtime_files(pre_names, lock_path.name)

        # 2. _ingest_pr_ci_failures / record-ci-failure
        pr_node = {
            "number": 41,
            "title": "Fix bug (#41)",
            "headRefName": "feat/41-bug",
            "headRefOid": "0000000000000009",
            "files": [{"path": "src/a.py"}],
            "labels": [{"name": "area:cli"}],
            "statusCheckRollup": [
                {
                    "__typename": "CheckRun",
                    "name": "lint",
                    "workflowName": "ci",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "detailsUrl": "https://example.invalid/actions/runs/1001",
                }
            ],
        }
        remote = self.cli.RemoteRepoInfo(host="github.com", owner="acme-org", name="widget-api")
        with mock.patch.object(
            self.cli,
            "_fetch_pr_ci_failure_details",
            return_value=(pr_node, {"lint": "ruff failed"}),
        ):
            for patch_target in ("os.fsync", "os.replace"):
                pre_names = {p.name for p in self.runtime.iterdir()}
                with mock.patch(
                    patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")
                ):
                    with self.assertRaises(_SimulatedDiskError):
                        self.cli._ingest_pr_ci_failures(
                            self.repo, remote, 41, gh_cli="gh", issue_num=41
                        )
                self.assertEqual(ci_path.read_bytes(), orig_bytes)
                self._assert_only_expected_runtime_files(pre_names, lock_path.name)

    def test_ac2_ac3_models_members_rewrite_crash_safe_and_hold_dedicated_lock(self) -> None:
        """AC2/AC3: _upsert_runtime_member / register-worker survives fsync/replace faults."""
        members_path = self.runtime / "members.json"
        lock_path = members_path.with_name(f"{members_path.name}.lock")
        orig_doc = {
            "title": "Wave",
            "members": {
                "dev-1": {
                    "conversation_id": "11111111-1111-4111-8111-111111111111",
                    "role": "worker",
                    "model": "model-a",
                    "killed": False,
                    "wake_mode": "working",
                    "updated_at": "2026-11-07T12:00:00Z",
                }
            },
        }
        orig_bytes = (json.dumps(orig_doc, indent=2) + "\n").encode("utf-8")
        members_path.write_bytes(orig_bytes)

        for patch_target in ("os.fsync", "os.replace"):
            pre_names = {p.name for p in self.runtime.iterdir()}
            with mock.patch(patch_target, side_effect=_SimulatedDiskError(f"fail {patch_target}")):
                with self.assertRaises(_SimulatedDiskError):
                    self._run(
                        "register-worker",
                        "--name",
                        "dev-2",
                        "--model",
                        "model-b",
                        "--role",
                        "worker",
                        "--state",
                        "working",
                    )
            self.assertEqual(members_path.read_bytes(), orig_bytes)
            self._assert_only_expected_runtime_files(pre_names, lock_path.name)

    def test_ac4_ac5_mid_write_reader_visibility_and_concurrent_readers(self) -> None:
        """AC4/AC5: Readers never observe empty or truncated files during atomic rewrites."""
        escapes_path, orig_escapes = self._seed_escapes_file()
        ci_path = self.runtime / "ci_failures.jsonl"
        orig_ci = (
            json.dumps(
                {
                    "id": "40:0000001:unit-tests",
                    "repo_slug": "acme-org/widget-api",
                    "pr": 40,
                    "issue": 40,
                    "signature": "test:a",
                    "occurrences": 1,
                    "category": "REPEATABLE_PITFALL",
                    "recommended_action": "ADD_PITFALL",
                    "resolved": False,
                }
            )
            + "\n"
        ).encode("utf-8")
        ci_path.write_bytes(orig_ci)
        members_path = self.runtime / "members.json"
        orig_members = (
            json.dumps(
                {
                    "title": "Wave",
                    "members": {
                        "dev-1": {
                            "conversation_id": "11111111-1111-4111-8111-111111111111",
                            "role": "worker",
                            "model": "model-a",
                            "killed": False,
                            "wake_mode": "working",
                        }
                    },
                },
                indent=2,
            )
            + "\n"
        ).encode("utf-8")
        members_path.write_bytes(orig_members)

        # Part A: Deterministic pause at os.fsync (temp file written, not yet replaced).
        # Concurrent reader on disk must still observe complete pre-write bytes.
        cases = [
            (
                escapes_path,
                orig_escapes,
                lambda: self._run("escapes", "--mark-distilled", "55", "--cause", "code"),
            ),
            (
                ci_path,
                orig_ci,
                lambda: self._run(
                    "ci-failures",
                    "--mark-resolved",
                    "40:0000001:unit-tests",
                    "--resolution-kind",
                    "pitfall",
                    "--resolution-ref",
                    "added",
                ),
            ),
            (
                members_path,
                orig_members,
                lambda: self._run(
                    "register-worker",
                    "--name",
                    "dev-2",
                    "--model",
                    "model-b",
                    "--role",
                    "worker",
                    "--state",
                    "working",
                ),
            ),
        ]
        orig_fsync = os.fsync

        def run_paused_fsync_case(
            target_path: Path, expected_orig_bytes: bytes, run_write: Any
        ) -> None:
            in_fsync = threading.Event()
            release = threading.Event()
            writer_err: list[BaseException] = []

            def paused_fsync(fd: int) -> None:
                in_fsync.set()
                release.wait(timeout=5)
                orig_fsync(fd)

            def do_write() -> None:
                try:
                    run_write()
                except BaseException as exc:  # pragma: no cover
                    writer_err.append(exc)

            with mock.patch("os.fsync", side_effect=paused_fsync):
                wt = threading.Thread(target=do_write, daemon=True)
                wt.start()
                self.assertTrue(
                    in_fsync.wait(timeout=5),
                    f"os.fsync was never invoked while rewriting {target_path.name}",
                )
                try:
                    # Reader observes complete original content while temp write is in flight.
                    self.assertEqual(target_path.read_bytes(), expected_orig_bytes)
                finally:
                    release.set()
                    wt.join(timeout=5)
            self.assertEqual(writer_err, [])

        for target_path, expected_orig_bytes, run_write in cases:
            run_paused_fsync_case(target_path, expected_orig_bytes, run_write)

        # Part B: Concurrent writer + unlocked reader threads over multi-KB payloads.
        # Seed ~20KB of records in each store so in-place truncate+write would expose partial reads.
        many_escapes = "".join(
            json.dumps(
                {
                    "pr": 1000 + i,
                    "repo_slug": "acme-org/widget-api",
                    "distilled": False,
                    "classification": "escape",
                    "pad": "x" * 200,
                }
            )
            + "\n"
            for i in range(60)
        )
        escapes_path.write_text(many_escapes, encoding="utf-8")

        many_ci = "".join(
            json.dumps(
                {
                    "id": f"{200 + i}:0000001:ci",
                    "repo_slug": "acme-org/widget-api",
                    "pr": 200 + i,
                    "resolved": False,
                    "pad": "y" * 200,
                }
            )
            + "\n"
            for i in range(60)
        )
        ci_path.write_text(many_ci, encoding="utf-8")

        many_members = {
            "title": "Wave",
            "members": {
                f"dev-{i}": {
                    "conversation_id": f"11111111-1111-4111-8111-{i:012d}",
                    "role": "worker",
                    "model": "model-a",
                    "killed": False,
                    "wake_mode": "working",
                    "note": "z" * 150,
                }
                for i in range(60)
            },
        }
        members_path.write_text(json.dumps(many_members, indent=2) + "\n", encoding="utf-8")

        def run_concurrent_reader_stress(
            store_path: Path, is_jsonl: bool, writer_step: Any
        ) -> None:
            stop = threading.Event()
            read_errors: list[str] = []
            read_count = 0

            def reader() -> None:
                nonlocal read_count
                while not stop.is_set():
                    raw = store_path.read_text(encoding="utf-8")
                    if not raw.strip():
                        read_errors.append(f"empty read on {store_path.name}")
                        return
                    try:
                        if is_jsonl:
                            lines = [ln for ln in raw.splitlines() if ln.strip()]
                            if len(lines) < 50:
                                read_errors.append(
                                    f"truncated line count {len(lines)} on {store_path.name}"
                                )
                                return
                            for ln in lines:
                                json.loads(ln)
                        else:
                            doc = json.loads(raw)
                            if len(doc.get("members", {})) < 50:
                                read_errors.append("truncated members dict")
                                return
                    except json.JSONDecodeError as exc:
                        read_errors.append(f"corrupt JSON on {store_path.name}: {exc}")
                        return
                    read_count += 1

            rt = threading.Thread(target=reader, daemon=True)
            rt.start()
            try:
                for i in range(25):
                    writer_step(i)
            finally:
                stop.set()
                rt.join(timeout=5)
            self.assertEqual(read_errors, [])
            self.assertGreater(read_count, 10)

        for store_path, is_jsonl, writer_step in [
            (
                escapes_path,
                True,
                lambda idx: self.cli.auto_record_human_escape(
                    self.repo,
                    "acme-org/widget-api",
                    pr_num=1000 + (idx % 10),
                    issue_num=1000 + (idx % 10),
                    title=f"PR {idx}",
                    area="area:cli",
                    head_oid=f"{idx:016d}",
                    adv_lgtm_oid="0000000000000001",
                    reviewers=[f"rev-{idx}"],
                    comments=[
                        {"author": f"rev-{idx}", "path": "a.py", "line": 1, "body": f"fix {idx}"}
                    ],
                    fix_files=["a.py"],
                    detection="changes_requested",
                ),
            ),
            (
                ci_path,
                True,
                lambda idx: self._run(
                    "ci-failures",
                    "--mark-resolved",
                    f"{200 + (idx % 20)}:0000001:ci",
                    "--resolution-kind",
                    "pitfall",
                    "--resolution-ref",
                    f"rule-{idx}",
                ),
            ),
            (
                members_path,
                False,
                lambda idx: self.cli._upsert_runtime_member(
                    self.repo,
                    title="Wave",
                    name=f"dev-{idx % 15}",
                    model=f"model-{idx}",
                    role="worker",
                    state="working",
                ),
            ),
        ]:
            run_concurrent_reader_stress(store_path, is_jsonl, writer_step)

        # Part C: External flock on dedicated lockfile in another python3 process blocks each
        # writer until released, keeping store bytes unchanged while held.
        holder_py = (
            "import fcntl, pathlib, sys\n"
            "p = pathlib.Path(sys.argv[1])\n"
            "with p.open('a+', encoding='utf-8') as fh:\n"
            "    fcntl.flock(fh.fileno(), fcntl.LOCK_EX)\n"
            "    print('LOCKED', flush=True)\n"
            "    sys.stdin.read()\n"
        )

        def assert_external_lock_blocks(store_path: Path, run_write: Any) -> None:
            lock_path = store_path.with_name(f"{store_path.name}.lock")
            pre_bytes = store_path.read_bytes()
            with subprocess.Popen(
                [sys.executable, "-c", holder_py, str(lock_path)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            ) as holder:
                try:
                    assert holder.stdout is not None and holder.stdin is not None
                    ready = holder.stdout.readline()
                    self.assertEqual(ready.strip(), "LOCKED")
                    finished = threading.Event()
                    writer_err: list[BaseException] = []

                    def locked_writer() -> None:
                        try:
                            run_write()
                        except BaseException as exc:  # pragma: no cover
                            writer_err.append(exc)
                        finally:
                            finished.set()

                    wt = threading.Thread(target=locked_writer, daemon=True)
                    wt.start()
                    time.sleep(0.15)
                    self.assertFalse(
                        finished.is_set(),
                        f"Writer did not block while external holder held {lock_path.name}",
                    )
                    self.assertEqual(
                        store_path.read_bytes(),
                        pre_bytes,
                        f"{store_path.name} changed while external {lock_path.name} was held",
                    )
                    holder.stdin.close()
                    holder.wait(timeout=5)
                    wt.join(timeout=5)
                    self.assertTrue(finished.is_set())
                    self.assertEqual(writer_err, [])
                    self.assertNotEqual(store_path.read_bytes(), pre_bytes)
                finally:
                    if holder.poll() is None:
                        holder.kill()
                        holder.wait(timeout=5)

        assert_external_lock_blocks(
            escapes_path,
            lambda: self.cli.auto_record_human_escape(
                self.repo,
                "acme-org/widget-api",
                pr_num=1999,
                issue_num=1999,
                title="Locked escape",
                area="area:cli",
                head_oid="0000000000000099",
                adv_lgtm_oid="0000000000000001",
                reviewers=["locked-rev"],
                comments=[{"author": "locked-rev", "path": "a.py", "line": 1, "body": "Fix."}],
                fix_files=["a.py"],
                detection="changes_requested",
            ),
        )
        assert_external_lock_blocks(
            ci_path,
            lambda: self._run(
                "ci-failures",
                "--mark-resolved",
                "200:0000001:ci",
                "--resolution-kind",
                "pitfall",
                "--resolution-ref",
                "locked-rule-update",
            ),
        )
        assert_external_lock_blocks(
            members_path,
            lambda: self.cli._upsert_runtime_member(
                self.repo,
                title="Wave",
                name="dev-locked",
                model="model-lock",
                role="worker",
                state="working",
            ),
        )


if __name__ == "__main__":
    unittest.main()
