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

"""Acceptance tests for Issue #263: bounded, non-blocking operational telemetry."""

from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from _support import REPO_ROOT, load_cli

_SCRIPTS_DIR = REPO_ROOT / "skills" / "coordinator" / "scripts"


def _closed_git_env(home_dir: Path) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in {
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_PREFIX",
            "COORD_VIEW_ONLY",
        }
    }
    env["HOME"] = str(home_dir)
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_TEMPLATE_DIR"] = ""
    env["GIT_AUTHOR_NAME"] = "Test User"
    env["GIT_AUTHOR_EMAIL"] = "test@example.com"
    env["GIT_COMMITTER_NAME"] = "Test User"
    env["GIT_COMMITTER_EMAIL"] = "test@example.com"
    return env


def _init_git_repo(repo_dir: Path, home_dir: Path) -> dict[str, str]:
    repo_dir.mkdir(parents=True, exist_ok=True)
    home_dir.mkdir(parents=True, exist_ok=True)
    env = _closed_git_env(home_dir)

    def run(*args: str) -> None:
        subprocess.run(
            ["git", "-C", str(repo_dir), *args], check=True, env=env, capture_output=True
        )

    run("init", "-b", "main")
    run("config", "commit.gpgsign", "false")
    run("config", "push.gpgSign", "false")
    run("remote", "add", "origin", "https://github.com/acme-org/widget-api.git")
    (repo_dir / "README.md").write_text("# demo\n", encoding="utf-8")
    run("add", "README.md")
    run("commit", "-m", "initial")
    run("update-ref", "refs/remotes/origin/main", "HEAD")
    return env


def _hold_lock_subprocess(lock_path: Path) -> subprocess.Popen[str]:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    code = (
        "import fcntl, sys, time\n"
        "fh = open(sys.argv[1], 'a+', encoding='utf-8')\n"
        "fcntl.flock(fh.fileno(), fcntl.LOCK_EX)\n"
        "print('LOCKED', flush=True)\n"
        "sys.stdin.readline()\n"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", code, str(lock_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    line = proc.stdout.readline().strip()
    if line != "LOCKED":
        proc.kill()
        raise AssertionError(f"Lock holder failed to start: {line!r}")
    return proc


def _release_lock_subprocess(proc: subprocess.Popen[str]) -> None:
    try:
        if proc.stdin:
            proc.stdin.write("\n")
            proc.stdin.flush()
    except OSError:
        pass
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=3)
    finally:
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


class TelemetryCoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        (self.repo / ".agents" / "coordinator").mkdir(parents=True)

    def test_ac1_envelope_validation_and_separate_from_transitions(self) -> None:
        self.assertNotIn("WORKSPACE_READY", self.cli.TRANSITION_EVENTS)
        self.assertNotIn("CI_CHECKS_SNAPSHOT", self.cli.TRANSITION_EVENTS)
        with self.assertRaises(ValueError):
            self.cli.append_telemetry_event(self.repo, "NOT_A_KIND", evidence_class="observed")
        with self.assertRaises(ValueError):
            self.cli.append_telemetry_event(self.repo, "WORKSPACE_READY", evidence_class="guessed")

        res = self.cli.append_telemetry_event(
            self.repo,
            "WORKSPACE_READY",
            evidence_class="observed",
            issue=7,
            payload={"branch": "feat/7-demo"},
            idempotency_key="k1",
            correlation_id="corr-1",
        )
        self.assertTrue(res["written"])
        rec = res["record"]
        for field in (
            "schema_version",
            "event_id",
            "idempotency_key",
            "correlation_id",
            "ts",
            "kind",
            "evidence_class",
            "issue",
            "pr",
            "wave",
            "agent",
            "payload",
        ):
            self.assertIn(field, rec)
        self.assertEqual(rec["schema_version"], 1)
        self.assertEqual(rec["evidence_class"], "observed")
        self.assertTrue(rec["ts"].endswith("Z"))
        self.assertFalse((self.repo / ".agents/coordinator/runtime/transitions.jsonl").exists())

    def test_ac2_contended_lock_drops_within_bounded_timeout(self) -> None:
        t_path = self.cli.telemetry_file_path(self.repo, ensure_dir=True)
        lock_path = t_path.with_name(f"{t_path.name}.lock")
        holder = _hold_lock_subprocess(lock_path)
        self.addCleanup(_release_lock_subprocess, holder)

        t0 = time.monotonic()
        res = self.cli.append_telemetry_event(
            self.repo,
            "WORKSPACE_READY",
            evidence_class="observed",
            lock_timeout_s=0.05,
        )
        elapsed = time.monotonic() - t0
        self.assertEqual(res, {"written": False, "dropped": True, "reason": "lock_timeout"})
        self.assertLess(elapsed, 0.5)

        # Zero timeout returns immediately on contention.
        t1 = time.monotonic()
        res0 = self.cli.append_telemetry_event(
            self.repo,
            "WORKSPACE_READY",
            evidence_class="observed",
            lock_timeout_s=0.0,
        )
        self.assertTrue(res0["dropped"])
        self.assertLess(time.monotonic() - t1, 0.2)

    def test_ac4_multiprocess_concurrency_rotation_and_dedup_cap(self) -> None:
        t_path = self.cli.telemetry_file_path(self.repo, ensure_dir=True)
        worker_code = (
            "import sys\n"
            "from pathlib import Path\n"
            f"sys.path.insert(0, {str(_SCRIPTS_DIR)!r})\n"
            "import coord_cli\n"
            "repo = Path(sys.argv[1])\n"
            "wid = int(sys.argv[2])\n"
            "for i in range(10):\n"
            "    coord_cli.append_telemetry_event(\n"
            "        repo, 'WORKSPACE_READY', evidence_class='observed',\n"
            "        issue=wid, payload={'wid': wid, 'i': i, 'pad': 'x' * 120},\n"
            "        idempotency_key=f'w{wid}-i{i}',\n"
            "        lock_timeout_s=3.0, max_bytes=1200, max_rotations=3, max_dedup_keys=12,\n"
            "    )\n"
        )
        procs = [
            subprocess.Popen(
                [sys.executable, "-c", worker_code, str(self.repo), str(wid)],
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            )
            for wid in range(6)
        ]
        for proc in procs:
            self.assertEqual(proc.wait(timeout=15), 0)

        events, skipped = self.cli.read_telemetry_events(self.repo, max_rotations=3)
        self.assertEqual(skipped, 0)
        self.assertGreater(len(events), 0)
        self.assertFalse(t_path.with_name("telemetry.4.jsonl").exists())
        state = json.loads(self.cli.telemetry_state_path(t_path).read_text(encoding="utf-8"))
        self.assertLessEqual(len(state["idempotency_keys"]), 12)
        self.assertEqual(len(state["idempotency_keys"]), 12)

    def test_ac5_and_ac6_dedup_partial_line_and_corrupt_state_recovery(self) -> None:
        self.assertEqual(self.cli.read_telemetry_events(self.repo), ([], 0))
        t_path = self.cli.telemetry_file_path(self.repo, ensure_dir=True)
        s_path = self.cli.telemetry_state_path(t_path)
        t_path.write_text('{"truncated": true', encoding="utf-8")
        s_path.write_text("{corrupt json", encoding="utf-8")

        r1 = self.cli.append_telemetry_event(
            self.repo, "WORKSPACE_READY", evidence_class="observed", idempotency_key="dup-1"
        )
        self.assertTrue(r1["written"])
        r2 = self.cli.append_telemetry_event(
            self.repo, "WORKSPACE_READY", evidence_class="observed", idempotency_key="dup-1"
        )
        self.assertEqual(r2, {"written": False, "duplicate": True, "idempotency_key": "dup-1"})

        events, skipped = self.cli.read_telemetry_events(self.repo)
        self.assertEqual(skipped, 1)
        self.assertEqual(len(events), 1)

    def test_ac7_view_only_and_uninitialized_plugin_checkout_skip(self) -> None:
        fresh = self.base / "fresh"
        fresh.mkdir()
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            res = self.cli.append_telemetry_event(
                fresh, "WORKSPACE_READY", evidence_class="observed"
            )
        self.assertEqual(res, {"written": False, "skipped": True, "reason": "view_only"})
        self.assertFalse((fresh / ".agents").exists())

        with mock.patch.object(self.cli, "_view_only", return_value=False):
            if not (REPO_ROOT / ".agents" / "coordinator").exists():
                res_root = self.cli.append_telemetry_event(
                    REPO_ROOT, "WORKSPACE_READY", evidence_class="observed"
                )
                self.assertEqual(res_root["reason"], "uninitialized_plugin_checkout")

    def test_ac3_unwritable_storage_is_non_fatal(self) -> None:
        rt_dir = self.repo / ".agents" / "coordinator" / "runtime"
        rt_dir.mkdir(parents=True)
        # Turn telemetry.jsonl into a directory so append fails even as root.
        (rt_dir / "telemetry.jsonl").mkdir()
        err_buf = io.StringIO()
        with redirect_stderr(err_buf):
            res = self.cli.emit_telemetry_best_effort(
                self.repo, "WORKSPACE_READY", evidence_class="observed"
            )
        self.assertIsNone(res)
        self.assertIn("telemetry write failed", err_buf.getvalue())

        if os.geteuid() != 0:
            ro_repo = self.base / "ro"
            ro_rt = ro_repo / ".agents" / "coordinator" / "runtime"
            ro_rt.mkdir(parents=True)
            os.chmod(ro_rt, stat.S_IRUSR | stat.S_IXUSR)
            self.addCleanup(os.chmod, ro_rt, 0o755)
            with redirect_stderr(io.StringIO()):
                res_ro = self.cli.emit_telemetry_best_effort(
                    ro_repo, "WORKSPACE_READY", evidence_class="observed"
                )
            self.assertIsNone(res_ro)

    def test_ac8_provenance_and_no_quota_rpc_on_hooks(self) -> None:
        self.cli.update_gh_meta_cache(
            self.repo,
            open_prs=[
                {
                    "number": 42,
                    "head_oid": "abc1234",
                    "changed_files": ["src/app.py"],
                    "checks_unknown": False,
                    "check_run_timings": [
                        {
                            "kind": "CheckRun",
                            "name": "verify",
                            "workflow": "CI",
                            "status": "COMPLETED",
                            "conclusion": "SUCCESS",
                            "created_at": None,
                            "check_suite_created_at": "2026-12-23T01:00:00Z",
                            "started_at": "2026-12-23T01:01:00Z",
                            "completed_at": "2026-12-23T01:02:00Z",
                        }
                    ],
                }
            ],
        )
        with mock.patch.object(
            self.cli, "discover_available_models", side_effect=AssertionError("no RPC on hooks")
        ):
            self.cli.record_workspace_pruned(
                self.repo,
                {"branch": "feat/9-demo", "head": "deadbee", "verdict": "SAFE_TO_REMOVE"},
            )
            self.cli.record_ci_checks_snapshot(
                self.repo, pr_num=42, issue_num=9, head_oid="abc1234", trigger_event="TAKEOVER"
            )
            # Repeat TAKEOVER for the same PR and SHA is deduplicated.
            self.cli.record_ci_checks_snapshot(
                self.repo, pr_num=42, issue_num=9, head_oid="abc1234", trigger_event="TAKEOVER"
            )
            # Stale head SHA yields fetch_gap=True and checks=None.
            self.cli.record_ci_checks_snapshot(
                self.repo, pr_num=42, issue_num=9, head_oid="9999999", trigger_event="MERGED"
            )
            self.cli.record_transition_lock_released(
                self.repo, {"event": "MERGED", "issue": 9, "pr": 42, "seq": 3}
            )

        events, _ = self.cli.read_telemetry_events(self.repo)
        by_kind = [(e["kind"], e["evidence_class"]) for e in events]
        self.assertEqual(
            by_kind,
            [
                ("WORKSPACE_PRUNED", "observed"),
                ("LOCK_RELEASED", "inferred"),
                ("CI_CHECKS_SNAPSHOT", "observed"),
                ("CI_CHECKS_SNAPSHOT", "observed"),
                ("LOCK_RELEASED", "inferred"),
            ],
        )
        self.assertFalse(events[2]["payload"]["fetch_gap"])
        self.assertEqual(len(events[2]["payload"]["checks"]), 1)
        self.assertIsNone(events[2]["payload"]["checks"][0]["created_at"])
        self.assertEqual(
            events[2]["payload"]["checks"][0]["check_suite_created_at"], "2026-12-23T01:00:00Z"
        )
        self.assertTrue(events[3]["payload"]["fetch_gap"])
        self.assertIsNone(events[3]["payload"]["checks"])
        self.assertEqual(events[4]["payload"]["files"], ["src/app.py"])

    def test_ci_checks_snapshot_head_provenance_and_gaps(self) -> None:
        sample_checks = [
            {
                "kind": "CheckRun",
                "name": "verify",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "created_at": None,
                "check_suite_created_at": "2026-12-23T01:00:00Z",
                "started_at": "2026-12-23T01:00:10Z",
                "completed_at": "2026-12-23T01:01:00Z",
            }
        ]
        full_sha = "abc1234" + "0" * 33
        self.cli.update_gh_meta_cache(
            self.repo,
            open_prs=[
                {
                    "number": 70,
                    "head_oid": full_sha,
                    "checks_unknown": False,
                    "check_run_timings": sample_checks,
                },
                {
                    "number": 71,
                    "head_oid": "",
                    "checks_unknown": False,
                    "check_run_timings": sample_checks,
                },
                {
                    "number": 72,
                    "head_oid": full_sha,
                    "checks_unknown": True,
                    "check_run_timings": sample_checks,
                },
            ],
            sync_ok=True,
        )

        # Missing caller head_oid must stay unknown and never borrow cached checks or row SHA.
        r_missing_caller = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=70, issue_num=1, head_oid="", trigger_event="MERGED"
        )
        p = r_missing_caller["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "missing_head_oid")
        self.assertIsNone(p["head_oid"])
        self.assertEqual(p["row_head_oid"], full_sha)
        self.assertIsNone(p["head_matches"])
        self.assertEqual(p["source"], "gh_meta_cache")
        self.assertIsNotNone(p["cache_fetched_at"])
        self.assertIsNone(p["checks"])

        # Missing cached row head_oid must stay unknown.
        r_missing_row_head = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=71, issue_num=2, head_oid="abc1234", trigger_event="MERGED"
        )
        p = r_missing_row_head["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "missing_row_head_oid")
        self.assertIsNone(p["row_head_oid"])
        self.assertIsNone(p["head_matches"])
        self.assertIsNone(p["checks"])

        # Too-short prefix cannot establish a revision match.
        r_short = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=70, issue_num=1, head_oid="abc", trigger_event="MERGED"
        )
        p = r_short["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "ambiguous_head_prefix")
        self.assertIsNone(p["head_matches"])
        self.assertIsNone(p["checks"])

        # Stale/mismatched cached revision must not attach timings.
        r_mismatch = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=70, issue_num=1, head_oid="deadbeef99", trigger_event="MERGED"
        )
        p = r_mismatch["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "head_mismatch")
        self.assertFalse(p["head_matches"])
        self.assertEqual(p["row_head_oid"], full_sha)
        self.assertIsNone(p["checks"])

        # Missing PR row in cache.
        r_no_row = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=999, issue_num=9, head_oid="abc1234", trigger_event="MERGED"
        )
        p = r_no_row["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "missing_pr_row")
        self.assertEqual(p["source"], "none")
        self.assertIsNone(p["checks"])

        # Matching head with checks_unknown=True keeps fetch_gap=True.
        r_unknown = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=72, issue_num=3, head_oid=full_sha, trigger_event="TAKEOVER"
        )
        p = r_unknown["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "checks_unknown")
        self.assertTrue(p["head_matches"])
        self.assertIsNone(p["checks"])

        # Valid 7-char uppercase prefix matches full lowercase cached SHA; not blocked by earlier
        # empty-head MERGED key because head_oid was never backfilled.
        r_valid_prefix = self.cli.record_ci_checks_snapshot(
            self.repo, pr_num=70, issue_num=1, head_oid="ABC1234", trigger_event="MERGED"
        )
        self.assertTrue(r_valid_prefix["written"])
        p = r_valid_prefix["record"]["payload"]
        self.assertFalse(p["fetch_gap"])
        self.assertIsNone(p["fetch_gap_reason"])
        self.assertTrue(p["head_matches"])
        self.assertEqual(p["head_oid"], "abc1234")
        self.assertEqual(len(p["checks"]), 1)

        # Valid caller-supplied row omits cache timestamp and tags source=caller_row.
        r_caller = self.cli.record_ci_checks_snapshot(
            self.repo,
            pr_num=70,
            issue_num=1,
            head_oid=full_sha,
            trigger_event="TAKEOVER",
            row={
                "number": 70,
                "head_oid": full_sha,
                "checks_unknown": False,
                "check_run_timings": sample_checks,
            },
        )
        p = r_caller["record"]["payload"]
        self.assertFalse(p["fetch_gap"])
        self.assertEqual(p["source"], "caller_row")
        self.assertIsNone(p["cache_fetched_at"])
        self.assertEqual(len(p["checks"]), 1)

        # Caller-supplied row with omitted checks_unknown stays unknown.
        r_caller_incomplete = self.cli.record_ci_checks_snapshot(
            self.repo,
            pr_num=73,
            issue_num=4,
            head_oid=full_sha,
            trigger_event="TAKEOVER",
            row={"number": 73, "head_oid": full_sha, "check_run_timings": sample_checks},
        )
        p = r_caller_incomplete["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "checks_unknown")
        self.assertIsNone(p["checks"])

        # Missing check_run_timings list on a matching head stays a fetch gap.
        r_no_timings = self.cli.record_ci_checks_snapshot(
            self.repo,
            pr_num=74,
            issue_num=5,
            head_oid=full_sha,
            trigger_event="TAKEOVER",
            row={"number": 74, "head_oid": full_sha, "checks_unknown": False},
        )
        p = r_no_timings["record"]["payload"]
        self.assertTrue(p["fetch_gap"])
        self.assertEqual(p["fetch_gap_reason"], "missing_check_run_timings")
        self.assertTrue(p["head_matches"])
        self.assertIsNone(p["checks"])


class TelemetryHookIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.repo = self.base / "repo"
        self.home = self.base / "home"
        self.env = _init_git_repo(self.repo, self.home)
        (self.repo / ".agents" / "coordinator").mkdir(parents=True)

    def test_worktrees_create_and_list_only_and_lock_contention(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            # List-only worktrees writes zero telemetry.
            with redirect_stdout(io.StringIO()):
                rc_list = self.cli.main(
                    ["--repo-dir", str(self.repo), "worktrees", "--offline", "--skip-sizes"]
                )
            self.assertEqual(rc_list, 0)
            t_path = self.cli.telemetry_file_path(self.repo)
            self.assertFalse(t_path.exists())

            # Creating a worktree emits WORKSPACE_READY (observed).
            wt_root = self.base / "wts"
            with redirect_stdout(io.StringIO()):
                rc_create = self.cli.main(
                    [
                        "--repo-dir",
                        str(self.repo),
                        "worktrees",
                        "--offline",
                        "--no-install-hooks",
                        "--worktree-root",
                        str(wt_root),
                        "--create",
                        "14",
                        "sample",
                    ]
                )
            self.assertEqual(rc_create, 0)
            events, _ = self.cli.read_telemetry_events(self.repo)
            self.assertEqual([e["kind"] for e in events], ["WORKSPACE_READY"])
            self.assertEqual(events[0]["evidence_class"], "observed")
            self.assertEqual(events[0]["payload"]["action"], "created")
            self.assertGreaterEqual(events[0]["payload"]["duration_ms"], 0)

            # Holding the telemetry lock never stalls or fails worktrees --create.
            lock_path = t_path.with_name(f"{t_path.name}.lock")
            holder = _hold_lock_subprocess(lock_path)
            self.addCleanup(_release_lock_subprocess, holder)
            t0 = time.monotonic()
            with redirect_stdout(io.StringIO()):
                rc_create2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(self.repo),
                        "worktrees",
                        "--offline",
                        "--no-install-hooks",
                        "--worktree-root",
                        str(wt_root),
                        "--create",
                        "15",
                        "contended",
                    ]
                )
            self.assertEqual(rc_create2, 0)
            self.assertLess(time.monotonic() - t0, 5.0)
            self.assertTrue((wt_root / "repo-15-contended").is_dir())

    def test_transition_merged_and_blocked_promote_ready_under_corrupt_telemetry(self) -> None:
        t_path = self.cli.telemetry_file_path(self.repo, ensure_dir=True)
        t_path.write_text("{corrupt\n", encoding="utf-8")
        # Seed a cached PR #101 with checks to prove `transition MERGED` without --head does
        # not attach cached timings or backfill head_oid.
        self.cli.update_gh_meta_cache(
            self.repo,
            open_prs=[
                {"number": "not-an-int", "head_oid": "bad1234"},
                {
                    "number": 101,
                    "head_oid": "abc1234",
                    "checks_unknown": False,
                    "check_run_timings": [{"name": "verify", "conclusion": "SUCCESS"}],
                },
            ],
            sync_ok=True,
        )

        with mock.patch.dict(os.environ, self.env, clear=True):
            with redirect_stdout(io.StringIO()):
                rc_m = self.cli.main(
                    [
                        "--repo-dir",
                        str(self.repo),
                        "transition",
                        "--issue",
                        "21",
                        "--pr",
                        "101",
                        "--event",
                        "MERGED",
                        "--agent",
                        "pr-mgr",
                    ]
                )
            self.assertEqual(rc_m, 0)
            events, skipped = self.cli.read_telemetry_events(self.repo)
            self.assertEqual(skipped, 1)
            self.assertEqual(
                [(e["kind"], e["evidence_class"]) for e in events],
                [("CI_CHECKS_SNAPSHOT", "observed"), ("LOCK_RELEASED", "inferred")],
            )
            self.assertTrue(events[0]["payload"]["fetch_gap"])
            self.assertEqual(events[0]["payload"]["fetch_gap_reason"], "missing_head_oid")
            self.assertIsNone(events[0]["payload"]["head_oid"])
            self.assertIsNone(events[0]["payload"]["checks"])

            # Corrupt telemetry never authorizes a blocked promote-ready.
            t_path.write_text("{corrupt-again", encoding="utf-8")
            with (
                mock.patch(
                    "coord_lib.ready_watch.run_ready_check",
                    return_value=(
                        {"head_oid": "abc1234", "is_draft": True},
                        [{"code": "CI_RED", "detail": "failing check"}],
                    ),
                ),
                redirect_stdout(io.StringIO()),
            ):
                rc_pr = self.cli.main(
                    ["--repo-dir", str(self.repo), "promote-ready", "--pr", "101", "--no-fetch"]
                )
            self.assertEqual(rc_pr, 1)

            # Holding telemetry lock never blocks transition MERGED or changes its outcome.
            lock_path = t_path.with_name(f"{t_path.name}.lock")
            holder = _hold_lock_subprocess(lock_path)
            self.addCleanup(_release_lock_subprocess, holder)
            t0 = time.monotonic()
            with redirect_stdout(io.StringIO()):
                rc_m2 = self.cli.main(
                    [
                        "--repo-dir",
                        str(self.repo),
                        "transition",
                        "--issue",
                        "22",
                        "--pr",
                        "102",
                        "--event",
                        "MERGED",
                        "--agent",
                        "pr-mgr",
                    ]
                )
            self.assertEqual(rc_m2, 0)
            self.assertLess(time.monotonic() - t0, 2.0)
            tr_lines = (
                (self.repo / ".agents/coordinator/runtime/transitions.jsonl")
                .read_text(encoding="utf-8")
                .splitlines()
            )
            self.assertEqual(len(tr_lines), 2)

    def test_check_run_timings_schema_and_zero_timestamp(self) -> None:
        from coord_lib import pr_queries

        self.assertIsNone(pr_queries._normalize_github_timestamp("0001-01-01T00:00:00Z"))
        self.assertIsNone(pr_queries._normalize_github_timestamp(""))
        self.assertIsNone(pr_queries._normalize_github_timestamp(None))
        self.assertEqual(
            pr_queries._normalize_github_timestamp("2026-12-23T01:02:03Z"),
            "2026-12-23T01:02:03Z",
        )
        src = (_SCRIPTS_DIR / "coord_lib" / "pr_queries.py").read_text(encoding="utf-8")
        self.assertIn("checkSuite { createdAt workflowRun", src)

        # Read-only `info` writes zero telemetry.
        fresh = self.base / "info_repo"
        env_fresh = _init_git_repo(fresh, self.base / "home2")
        with mock.patch.dict(os.environ, env_fresh, clear=True), redirect_stdout(io.StringIO()):
            rc_info = self.cli.main(["--repo-dir", str(fresh), "info", "--json"])
        self.assertEqual(rc_info, 0)
        self.assertFalse(self.cli.telemetry_file_path(fresh).exists())

    def test_pr_enrichment_normalizes_check_run_timings(self) -> None:
        from coord_lib.pr_enrichment import _enrich_open_pr_node

        remote = self.cli.RemoteRepoInfo(owner="acme-org", name="widget-api", host="github.com")
        pr = {
            "number": 55,
            "title": "Demo PR",
            "isDraft": True,
            "headRefName": "feat/55-demo",
            "baseRefName": "main",
            "headRefOid": "1111111",
            "author": {"login": "octocat"},
            "commits": {
                "nodes": [
                    {
                        "commit": {
                            "oid": "1111111",
                            "committedDate": "2026-12-23T01:00:00Z",
                            "statusCheckRollup": {
                                "contexts": {
                                    "nodes": [
                                        {
                                            "__typename": "CheckRun",
                                            "name": "verify",
                                            "status": "QUEUED",
                                            "conclusion": None,
                                            "startedAt": "0001-01-01T00:00:00Z",
                                            "completedAt": None,
                                            "checkSuite": {
                                                "createdAt": "2026-12-23T01:00:05Z",
                                                "workflowRun": {"workflow": {"name": "CI"}},
                                            },
                                        },
                                        {
                                            "__typename": "StatusContext",
                                            "context": "cla",
                                            "state": "SUCCESS",
                                            "createdAt": "2026-12-23T01:00:10Z",
                                        },
                                    ]
                                }
                            },
                        }
                    }
                ]
            },
            "files": {"pageInfo": {"hasNextPage": False}, "nodes": []},
            "closingIssuesReferences": {"nodes": []},
            "comments": {"pageInfo": {"hasNextPage": False}, "nodes": []},
            "reviews": {"pageInfo": {"hasNextPage": False}, "nodes": []},
            "reviewThreads": {"pageInfo": {"hasNextPage": False}, "nodes": []},
            "reviewRequests": {"nodes": []},
        }
        with mock.patch.dict(os.environ, self.env, clear=True):
            row = _enrich_open_pr_node(
                pr,
                repo_root=self.repo,
                repo_dir=self.repo,
                remote=remote,
                gh_cli="gh",
                now=self.cli._utc_now(),
                bot_logins=set(),
                configured_reviewers=[],
                ignored_checks=set(),
                shared_patterns=[],
                nit_nums=set(),
                base_branch="main",
                dry_run=False,
                auto_merge=False,
                settle_target=0,
                gate_receipt_map={},
                verified_gate_shas=set(),
                existing_ci_ids=set(),
                allow_ci_ingest=False,
                owner_login="",
                workers_share_owner_login=False,
                ci_required=True,
                trusted_logins=set(),
            )
        timings = row["check_run_timings"]
        self.assertEqual(len(timings), 2)
        cr = timings[0]
        self.assertEqual(cr["kind"], "CheckRun")
        self.assertIsNone(cr["created_at"])
        self.assertEqual(cr["check_suite_created_at"], "2026-12-23T01:00:05Z")
        self.assertIsNone(cr["started_at"])
        sc = timings[1]
        self.assertEqual(sc["kind"], "StatusContext")
        self.assertEqual(sc["created_at"], "2026-12-23T01:00:10Z")
        self.assertIsNone(sc["check_suite_created_at"])


class TelemetryCliTests(unittest.TestCase):
    """Acceptance tests for Issue #264: coord_cli.py telemetry and cache enrichment."""

    def setUp(self) -> None:
        self.cli = load_cli()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.repo = self.base / "repo"
        self.home = self.base / "home"
        self.env = _init_git_repo(self.repo, self.home)
        (self.repo / ".agents" / "coordinator").mkdir(parents=True)

    def _run_tel(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, self.env, clear=True),
            redirect_stdout(out),
            redirect_stderr(err),
        ):
            rc = self.cli.main(["--repo-dir", str(self.repo), "telemetry", *args])
        return rc, out.getvalue(), err.getvalue()

    def test_ac1_ac2_ac3_dispatch_provenance_and_quota_discovery(self) -> None:
        self.cli.update_gh_meta_cache(
            self.repo,
            issues={
                "1": {
                    "number": 1,
                    "title": "First",
                    "state": "OPEN",
                    "createdAt": "2026-12-23T01:00:00Z",
                    "native_open_blockers": [],
                    "text_open_blockers": [],
                    "depends_on_refs": [],
                },
                "2": {
                    "number": 2,
                    "title": "Second",
                    "state": "OPEN",
                    "createdAt": "0001-01-01T00:00:00Z",
                    "native_open_blockers": [1],
                    "text_open_blockers": [3],
                    "depends_on_refs": [1],
                },
                "3": {
                    "number": 3,
                    "title": "Legacy cached row",
                    "state": "OPEN",
                    "open_blockers": [9],
                },
            },
            open_prs=[{"number": 50, "changed_files": ["src/in_flight.py"]}],
        )
        fake_models = [
            {
                "catalog_id": "model-alpha",
                "vendor_family": "Alpha",
                "pct": 80,
                "quota_pool": "pool-a",
                "quota_source": "quota_summary",
            },
            {
                "catalog_id": "model-beta",
                "vendor_family": "Beta",
                "pct": None,
                "quota_pool": "",
                "quota_source": "model_config",
            },
        ]
        with (
            mock.patch.object(self.cli, "discover_available_models", return_value=fake_models),
            mock.patch.object(self.cli, "run_gh_cli", side_effect=AssertionError("no gh calls")),
            mock.patch.object(self.cli, "gql", side_effect=AssertionError("no gql calls")),
        ):
            rc, out, _ = self._run_tel(
                "dispatch",
                "--wave",
                "1",
                "--ready",
                "1,2,3",
                "--chosen",
                "1",
                "--held-json",
                '[{"issue":2,"reason":"blocked","blockers":[1]}]',
                "--tie-break",
                "lowest_issue",
                "--active-lanes",
                "2",
                "--files",
                "src/a.py,src/b.py",
                "--correlation-id",
                "corr-dispatch-1",
                "--json",
            )
        self.assertEqual(rc, 0)
        summary = json.loads(out)
        self.assertTrue(summary["written"])

        events, skipped = self.cli.read_telemetry_events(self.repo)
        self.assertEqual(skipped, 0)
        self.assertEqual(
            [(e["kind"], e["evidence_class"]) for e in events],
            [
                ("CAPACITY_SNAPSHOT", "observed"),
                ("DEPENDENCY_SNAPSHOT", "observed"),
                ("DEPENDENCY_REFS", "inferred"),
                ("DISPATCH_DECISION", "agent_reported"),
                ("LOCK_ACQUIRED", "agent_reported"),
            ],
        )
        self.assertTrue(all(e["correlation_id"] == "corr-dispatch-1" for e in events))

        cap = events[0]["payload"]
        self.assertTrue(cap["quota_available"])
        self.assertEqual(cap["quota_pct_by_model"]["model-alpha"]["pct"], 80)
        self.assertIsNone(cap["quota_pct_by_model"]["model-beta"]["pct"])

        dep_obs = {r["issue"]: r for r in events[1]["payload"]["issues"]}
        self.assertEqual(dep_obs[1]["native_open_blockers"], [])
        self.assertEqual(dep_obs[1]["created_at"], "2026-12-23T01:00:00Z")
        self.assertIsNone(dep_obs[1]["ready_labeled_at"])
        self.assertEqual(dep_obs[2]["native_open_blockers"], [1])
        self.assertIsNone(dep_obs[2]["created_at"])
        # Legacy combined open_blockers must not be promoted into observed native_open_blockers.
        self.assertIsNone(dep_obs[3]["native_open_blockers"])
        for row in dep_obs.values():
            self.assertNotIn("text_open_blockers", row)
            self.assertNotIn("depends_on_refs", row)

        dep_inf = {r["issue"]: r for r in events[2]["payload"]["issues"]}
        self.assertEqual(dep_inf[2]["text_open_blockers"], [3])
        self.assertEqual(dep_inf[2]["depends_on_refs"], [1])
        self.assertEqual(dep_inf[3]["legacy_open_blockers"], [9])
        # Minimal cache without sync_ok=True or settlement fields leaves reservations unknown.
        self.assertEqual(events[1]["payload"]["reservation_status"], "unknown")
        self.assertIsNone(events[1]["payload"]["active_edit_files"])
        self.assertIsNone(events[1]["payload"]["settled_review_files"])

    def test_ac2_manual_quota_and_no_probe_and_backlog_json(self) -> None:
        bl_path = self.base / "backlog.json"
        bl_path.write_text(
            json.dumps(
                {
                    "dispatchable_ready": [
                        {"number": 4, "open_blockers": [], "depends_on_refs": [1]}
                    ],
                    "active_edit_files": {"src/x.py": [4]},
                }
            ),
            encoding="utf-8",
        )
        with mock.patch.object(
            self.cli, "discover_available_models", side_effect=AssertionError("must skip probe")
        ):
            rc, out, _ = self._run_tel(
                "dispatch",
                "--ready",
                "4",
                "--chosen",
                "4",
                "--quota-json",
                '{"model-alpha": 42}',
                "--backlog-json",
                str(bl_path),
                "--json",
            )
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["written"])
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap = events[0]["payload"]
        self.assertFalse(cap["quota_available"])
        self.assertIsNone(cap["quota_pct_by_model"])
        self.assertEqual(cap["quota_source"], "agent_reported_separate")
        self.assertEqual(events[1]["evidence_class"], "agent_reported")
        self.assertEqual(events[1]["payload"]["active_edit_files"], ["src/x.py"])
        self.assertIsNone(events[1]["payload"]["settled_review_files"])
        self.assertEqual(events[1]["payload"]["reservation_status"], "unknown")
        self.assertEqual(
            events[1]["payload"]["reservation_unknown_reason"],
            "missing_backlog_json_reservation_fields",
        )
        self.assertEqual(events[3]["payload"]["quota_reported"], {"model-alpha": 42})

        # --no-quota-probe also skips RPC and keeps quota null.
        with mock.patch.object(
            self.cli, "discover_available_models", side_effect=AssertionError("must skip probe")
        ):
            rc2, _, _ = self._run_tel("dispatch", "--no-quota-probe", "--json")
        self.assertEqual(rc2, 0)
        events2, _ = self.cli.read_telemetry_events(self.repo)
        self.assertEqual(events2[4]["payload"]["quota_source"], "skipped")
        self.assertIsNone(events2[4]["payload"]["quota_pct_by_model"])

        # Empty catalog sets quota_available=False and quota_pct_by_model=None.
        with mock.patch.object(self.cli, "discover_available_models", return_value=[]):
            rc3, _, _ = self._run_tel("dispatch", "--json")
        self.assertEqual(rc3, 0)
        events3, _ = self.cli.read_telemetry_events(self.repo)
        self.assertEqual(events3[8]["payload"]["quota_source"], "unavailable")
        self.assertIsNone(events3[8]["payload"]["quota_pct_by_model"])

        # spawn-reviewer helper reuses passed models without calling discover_available_models.
        with mock.patch.object(
            self.cli, "discover_available_models", side_effect=AssertionError("no extra RPC")
        ):
            self.cli.record_spawn_capacity_snapshot(
                self.repo,
                {},
                models=[{"catalog_id": "m1", "vendor_family": "Alpha", "pct": 70}],
                issue_num=4,
                worker_name="adv-rev-4",
                role="adv-rev",
                selected_model="m1",
                conversation_id="conv-spawn-1",
            )
        events4, _ = self.cli.read_telemetry_events(self.repo)
        self.assertEqual(events4[-1]["kind"], "CAPACITY_SNAPSHOT")
        self.assertEqual(events4[-1]["payload"]["quota_pct_by_model"]["m1"]["pct"], 70)

    def test_ac4_ac6_reservations_secondary_errors_and_lock_timeout(self) -> None:
        rc1, out1, _ = self._run_tel(
            "lock-acquired",
            "--issue",
            "8",
            "--files",
            "a.py,b.py",
            "--mode",
            "exclusive",
            "--idempotency-key",
            "lock-8",
            "--json",
        )
        self.assertEqual(rc1, 0)
        self.assertTrue(json.loads(out1)["written"])
        rc_dup, out_dup, _ = self._run_tel(
            "lock-acquired",
            "--issue",
            "8",
            "--files",
            "a.py,b.py",
            "--idempotency-key",
            "lock-8",
            "--json",
        )
        self.assertEqual(rc_dup, 0)
        self.assertFalse(json.loads(out_dup)["written"])
        rc_rel, _, _ = self._run_tel("lock-released", "--issue", "8", "--files", "a.py", "--json")
        self.assertEqual(rc_rel, 0)
        rc_pm, _, _ = self._run_tel(
            "preview-merged", "--branch", "feat/8", "--target-branch", "preview/wave-1", "--json"
        )
        rc_cf, _, _ = self._run_tel("conflict", "--files", "a.py", "--hunk-count", "2", "--json")
        rc_rs, _, _ = self._run_tel("rebase-start", "--base-oid", "aaa", "--head-oid", "bbb")
        rc_rd, _, _ = self._run_tel("rebase-done", "--outcome", "clean", "--duration-ms", "12")
        self.assertEqual((rc_pm, rc_cf, rc_rs, rc_rd), (0, 0, 0, 0))

        # Invalid JSON / args exit 2.
        rc_bad1, _, _ = self._run_tel("dispatch", "--held-json", "{bad")
        rc_bad2, _, _ = self._run_tel("dispatch", "--ready", "abc")
        self.assertEqual((rc_bad1, rc_bad2), (2, 2))

        # Contended lock exits 0 with written=false inside bounded timeout.
        t_path = self.cli.telemetry_file_path(self.repo, ensure_dir=True)
        holder = _hold_lock_subprocess(t_path.with_name(f"{t_path.name}.lock"))
        self.addCleanup(_release_lock_subprocess, holder)
        t0 = time.monotonic()
        rc_lk, out_lk, _ = self._run_tel(
            "dispatch", "--no-quota-probe", "--lock-timeout-ms", "30", "--json"
        )
        self.assertEqual(rc_lk, 0)
        self.assertLess(time.monotonic() - t0, 1.0)
        body = json.loads(out_lk)
        self.assertFalse(body["written"])
        self.assertTrue(body.get("dropped"))

        # View-only writes nothing.
        self.env["COORD_VIEW_ONLY"] = "1"
        fresh_tel = self.base / "vo_tel.jsonl"
        rc_vo, out_vo, _ = self._run_tel(
            "lock-acquired", "--files", "a.py", "--telemetry-file", str(fresh_tel), "--json"
        )
        self.assertEqual(rc_vo, 0)
        self.assertFalse(json.loads(out_vo)["written"])
        self.assertFalse(fresh_tel.exists())

    def test_ac5_rest_issue_normalization_and_backlog_cache_queries(self) -> None:
        from coord_lib import pr_queries

        remote = self.cli.RemoteRepoInfo(owner="acme-org", name="widget-api", host="github.com")
        node = pr_queries._normalize_rest_issue_to_gql_node(
            {"number": 5, "title": "Demo", "created_at": "2026-12-23T02:00:00Z"}, remote
        )
        self.assertEqual(node["createdAt"], "2026-12-23T02:00:00Z")
        bl_src = (_SCRIPTS_DIR / "coord_lib" / "backlog.py").read_text(encoding="utf-8")
        self.assertIn("native_open_blockers", bl_src)
        self.assertIn("text_open_blockers", bl_src)
        self.assertIn("locked createdAt updatedAt", bl_src)

    def _run_info_json(self, extra_env: dict[str, str] | None = None) -> dict[str, object]:
        out = io.StringIO()
        env = {**self.env, **(extra_env or {})}
        with mock.patch.dict(os.environ, env, clear=True), redirect_stdout(out):
            rc = self.cli.main(["--repo-dir", str(self.repo), "info", "--json"])
        self.assertEqual(rc, 0)
        return json.loads(out.getvalue())

    def test_capacity_resolution_matches_cmd_info_and_detects_once(self) -> None:
        base_env = {
            "COORD_HOST_CPUS": "32",
            "COORD_HOST_RAM_GB": "128",
            "COORD_HOST_AVAIL_RAM_GB": "128",
        }
        # Auto sizing matches cmd_info and invokes detect_host_capacity exactly once.
        info_auto = self._run_info_json(base_env)
        real_detect = self.cli.detect_host_capacity
        with (
            mock.patch.dict(os.environ, {**self.env, **base_env}, clear=True),
            mock.patch.object(self.cli, "detect_host_capacity", wraps=real_detect) as spy_detect,
            redirect_stdout(io.StringIO()),
        ):
            rc = self.cli.main(
                ["--repo-dir", str(self.repo), "telemetry", "dispatch", "--no-quota-probe"]
            )
        self.assertEqual(rc, 0)
        spy_detect.assert_called_once_with()
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap_auto = [e for e in events if e["kind"] == "CAPACITY_SNAPSHOT"][-1]["payload"]
        self.assertEqual(
            cap_auto["recommended_wave_lanes"],
            info_auto["host_capacity"]["recommended_wave_lanes"],
        )
        self.assertEqual(cap_auto["recommended_wave_lanes_source"], "auto")
        self.assertEqual(cap_auto["max_parallel_gates"], info_auto["max_parallel_gates"])
        self.assertEqual(cap_auto["max_parallel_gates_source"], "auto")

        # Config overrides match cmd_info.
        cfg_path = self.repo / ".agents" / "coordinator" / "coordinator.json"
        cfg_path.write_text(
            json.dumps({"max_wave_lanes": 5, "max_parallel_gates": 2}), encoding="utf-8"
        )
        info_cfg = self._run_info_json(base_env)
        with (
            mock.patch.dict(os.environ, {**self.env, **base_env}, clear=True),
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(
                self.cli.main(
                    ["--repo-dir", str(self.repo), "telemetry", "dispatch", "--no-quota-probe"]
                ),
                0,
            )
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap_cfg = [e for e in events if e["kind"] == "CAPACITY_SNAPSHOT"][-1]["payload"]
        self.assertEqual(cap_cfg["recommended_wave_lanes"], 5)
        self.assertEqual(cap_cfg["recommended_wave_lanes_source"], "config")
        self.assertEqual(
            cap_cfg["recommended_wave_lanes"],
            info_cfg["host_capacity"]["recommended_wave_lanes"],
        )
        self.assertEqual(cap_cfg["max_parallel_gates"], 2)
        self.assertEqual(cap_cfg["max_parallel_gates_source"], "config")

        # Environment overrides beat config and match cmd_info.
        env_ovr = {**base_env, "COORD_MAX_WAVE_LANES": "7", "COORD_MAX_PARALLEL_GATES": "3"}
        info_env = self._run_info_json(env_ovr)
        with (
            mock.patch.dict(os.environ, {**self.env, **env_ovr}, clear=True),
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(
                self.cli.main(
                    ["--repo-dir", str(self.repo), "telemetry", "dispatch", "--no-quota-probe"]
                ),
                0,
            )
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap_env = [e for e in events if e["kind"] == "CAPACITY_SNAPSHOT"][-1]["payload"]
        self.assertEqual(cap_env["recommended_wave_lanes"], 7)
        self.assertEqual(cap_env["recommended_wave_lanes_source"], "env")
        self.assertEqual(
            cap_env["recommended_wave_lanes"],
            info_env["host_capacity"]["recommended_wave_lanes"],
        )
        self.assertEqual(cap_env["max_parallel_gates"], 3)
        self.assertEqual(cap_env["max_parallel_gates_source"], "env")

        # Failing host-capacity detection stays unavailable and is called only once.
        with (
            mock.patch.dict(os.environ, {**self.env, **base_env}, clear=True),
            mock.patch.object(
                self.cli, "detect_host_capacity", side_effect=RuntimeError("boom")
            ) as fail_detect,
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(
                self.cli.main(
                    ["--repo-dir", str(self.repo), "telemetry", "dispatch", "--no-quota-probe"]
                ),
                0,
            )
        fail_detect.assert_called_once_with()
        events, _ = self.cli.read_telemetry_events(self.repo)
        cap_fail = [e for e in events if e["kind"] == "CAPACITY_SNAPSHOT"][-1]["payload"]
        self.assertIsNone(cap_fail["host_capacity"])
        self.assertIsNone(cap_fail["recommended_wave_lanes"])
        self.assertEqual(cap_fail["recommended_wave_lanes_source"], "unavailable")
        self.assertIsNone(cap_fail["max_parallel_gates"])
        self.assertEqual(cap_fail["max_parallel_gates_source"], "unavailable")

    def test_worker_roster_status_and_population(self) -> None:
        from coord_lib import telemetry

        m_path = self.cli._members_file_path(self.repo, ensure_dir=True)
        # Missing members.json -> unknown (None), never 0.
        r_missing = telemetry._summarize_worker_roster(self.repo)
        self.assertEqual(r_missing["worker_roster_status"], "missing")
        for key in ("active_workers", "working_workers", "waiting_workers", "active_daemons"):
            self.assertIsNone(r_missing[key])

        # Corrupt JSON, missing members dict, and non-dict member entry -> corrupt (None).
        for bad in ("{not-json", "[]", '{"title": "x"}', '{"members": {"dev-1": "bad"}}'):
            m_path.write_text(bad, encoding="utf-8")
            r_bad = telemetry._summarize_worker_roster(self.repo)
            self.assertEqual(r_bad["worker_roster_status"], "corrupt", bad)
            self.assertIsNone(r_bad["active_workers"])

        # Unreadable (directory in place of file) -> unreadable (None).
        m_path.unlink()
        m_path.mkdir()
        r_dir = telemetry._summarize_worker_roster(self.repo)
        self.assertEqual(r_dir["worker_roster_status"], "unreadable")
        self.assertIsNone(r_dir["active_workers"])
        m_path.rmdir()

        # Legitimately empty roster -> ok with 0 counts.
        m_path.write_text(json.dumps({"members": {}}), encoding="utf-8")
        r_empty = telemetry._summarize_worker_roster(self.repo)
        self.assertEqual(
            r_empty,
            {
                "worker_roster_status": "ok",
                "active_workers": 0,
                "working_workers": 0,
                "waiting_workers": 0,
                "active_daemons": 0,
            },
        )

        # Mixed roster excludes killed entries and separates standing daemons from task workers.
        m_path.write_text(
            json.dumps(
                {
                    "members": {
                        "dev-1": {"role": "dev", "killed": False, "wake_mode": "working"},
                        "dev-2": {"role": "dev", "killed": False, "wake_mode": "waiting"},
                        "dev-3": {"role": "dev", "killed": True, "wake_mode": "working"},
                        "adv-rev-1": {"role": "adv-rev", "killed": False, "wake_mode": "working"},
                        "dev-4": {"role": "worker", "state": "killed"},
                        "coordinator": {
                            "role": "coordinator",
                            "killed": False,
                            "wake_mode": "working",
                        },
                        "pr-mgr": {"role": "worker", "killed": False, "wake_mode": "waiting"},
                        "monitor": {"role": "monitor", "killed": True, "wake_mode": "waiting"},
                    }
                }
            ),
            encoding="utf-8",
        )
        r_mix = telemetry._summarize_worker_roster(self.repo)
        self.assertEqual(
            r_mix,
            {
                "worker_roster_status": "ok",
                "active_workers": 3,
                "working_workers": 2,
                "waiting_workers": 1,
                "active_daemons": 2,
            },
        )

    def test_reservation_classification_active_settled_overlap_missing_and_stale(self) -> None:
        from coord_lib import telemetry

        fixed_now = datetime(2026, 12, 23, 12, 0, 0, tzinfo=timezone.utc)
        fresh_ts = (fixed_now - timedelta(seconds=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        stale_ts = (fixed_now - timedelta(seconds=120)).strftime("%Y-%m-%dT%H:%M:%SZ")
        cache_path, _ = self.cli._gh_meta_cache_paths(self.repo, ensure_dir=True)
        cfg: dict[str, object] = {}

        def snap() -> dict[str, object]:
            with (
                mock.patch.object(self.cli, "_utc_now", return_value=fixed_now),
                mock.patch.object(
                    self.cli, "run_gh_cli", side_effect=AssertionError("no gh calls")
                ),
                mock.patch.object(self.cli, "gql", side_effect=AssertionError("no gql calls")),
                mock.patch.object(
                    self.cli,
                    "collect_local_worktree_locks",
                    return_value=({12: [12]}, {"src/settled_only.py": [12], "src/local.py": [99]}),
                ),
            ):
                dep, ev_cls, _ = telemetry._build_dependency_payloads(
                    self.repo, cfg, scope_issues=set(), backlog_data=None
                )
            self.assertEqual(ev_cls, "observed")
            return dep

        # Missing cache.
        d = snap()
        self.assertEqual(d["reservation_status"], "unknown")
        self.assertEqual(d["reservation_unknown_reason"], "cache_missing")
        self.assertIsNone(d["active_edit_files"])
        self.assertIsNone(d["settled_review_files"])
        self.assertEqual(d["local_worktree_files"], ["src/local.py", "src/settled_only.py"])

        # Corrupt cache.
        cache_path.write_text("{corrupt", encoding="utf-8")
        d = snap()
        self.assertEqual(d["reservation_unknown_reason"], "cache_corrupt")
        self.assertIsNone(d["active_edit_files"])
        self.assertIsNone(d["settled_review_files"])

        # Missing open_prs list.
        cache_path.write_text(json.dumps({"last_good_sync_utc": fresh_ts}), encoding="utf-8")
        self.assertEqual(snap()["reservation_unknown_reason"], "missing_open_prs")

        # Missing last_good_sync_utc (even when open_prs_raw_fetched_at is present).
        cache_path.write_text(
            json.dumps({"open_prs": [], "open_prs_raw_fetched_at": fixed_now.timestamp()}),
            encoding="utf-8",
        )
        self.assertEqual(snap()["reservation_unknown_reason"], "missing_cache_timestamp")

        # Malformed or far-future last_good_sync_utc degrades to invalid_cache_timestamp.
        future_ts = (fixed_now + timedelta(seconds=60)).strftime("%Y-%m-%dT%H:%M:%SZ")
        for bad_ts in ("not-a-timestamp", future_ts):
            cache_path.write_text(
                json.dumps({"open_prs": [], "last_good_sync_utc": bad_ts}), encoding="utf-8"
            )
            d_bad_ts = snap()
            self.assertEqual(d_bad_ts["reservation_status"], "unknown", bad_ts)
            self.assertEqual(d_bad_ts["reservation_unknown_reason"], "invalid_cache_timestamp")
            self.assertIsNone(d_bad_ts["cache_age_seconds"])
            self.assertIsNone(d_bad_ts["active_edit_files"])
            self.assertIsNone(d_bad_ts["settled_review_files"])

        # Stale cache (> DEFAULT_PRS_SNAPSHOT_TTL_SECONDS).
        cache_path.write_text(
            json.dumps({"open_prs": [], "last_good_sync_utc": stale_ts}), encoding="utf-8"
        )
        d_stale = snap()
        self.assertEqual(d_stale["reservation_unknown_reason"], "cache_stale")
        self.assertEqual(d_stale["cache_age_seconds"], 120.0)
        self.assertIsNone(d_stale["active_edit_files"])
        self.assertIsNone(d_stale["settled_review_files"])

        # Incomplete PR metadata stays unknown instead of defaulting all files to active.
        incomplete_rows = [
            (
                {"number": 20, "changed_files": ["a.py"], "is_draft": False},
                "missing_pr_settlement_fields",
            ),
            (
                {
                    "number": 21,
                    "changed_files": ["a.py"],
                    "is_draft": False,
                    "checks_unknown": True,
                    "ci_settled_5m": False,
                    "effective_adv_lgtm": False,
                    "next_action": "WAIT_CI",
                },
                "checks_unknown",
            ),
            (
                {
                    "number": 22,
                    "changed_files": ["a.py"],
                    "changed_files_truncated": True,
                    "is_draft": True,
                },
                "changed_files_truncated",
            ),
            (
                {"number": 23, "changed_files": ["a.py"]},
                "missing_pr_draft_state",
            ),
        ]
        for row, expected_reason in incomplete_rows:
            cache_path.write_text(
                json.dumps({"open_prs": [row], "last_good_sync_utc": fresh_ts}), encoding="utf-8"
            )
            d_inc = snap()
            self.assertEqual(d_inc["reservation_unknown_reason"], expected_reason, row)
            self.assertIsNone(d_inc["active_edit_files"])
            self.assertIsNone(d_inc["settled_review_files"])

        # Freshly synced empty open_prs -> ok with empty lists.
        cache_path.write_text(
            json.dumps({"open_prs": [], "last_good_sync_utc": fresh_ts}), encoding="utf-8"
        )
        d_empty = snap()
        self.assertEqual(d_empty["reservation_status"], "ok")
        self.assertEqual(d_empty["active_edit_files"], [])
        self.assertEqual(d_empty["settled_review_files"], [])

        # Active, settled, and overlapping PRs match _classify_open_pr_file_locks and cmd_backlog;
        # an unpruned local worktree for PR #12 must not reclassify src/settled_only.py as active.
        open_prs = [
            {
                "number": 10,
                "head_branch": "feat/10-draft",
                "head_oid": "1111111",
                "is_draft": True,
                "checks_unknown": True,
                "changed_files": ["src/draft.py"],
                "related_issues": [10],
            },
            {
                "number": 11,
                "head_branch": "feat/11-unsettled",
                "head_oid": "2222222",
                "is_draft": False,
                "checks_unknown": False,
                "ci_settled_5m": False,
                "effective_adv_lgtm": True,
                "next_action": "WAITING_CI_SETTLE",
                "changed_files": ["src/unsettled.py"],
                "related_issues": [11],
            },
            {
                "number": 12,
                "head_branch": "feat/12-settled",
                "head_oid": "3333333",
                "is_draft": False,
                "checks_unknown": False,
                "ci_settled_5m": True,
                "effective_adv_lgtm": True,
                "next_action": "WAITING_HUMAN_REVIEW",
                "changed_files": ["src/settled_only.py", "src/overlap_settled.py"],
                "related_issues": [12],
            },
            {
                "number": 13,
                "head_branch": "feat/13-settled-overlap",
                "head_oid": "4444444",
                "is_draft": False,
                "checks_unknown": False,
                "ci_settled_5m": True,
                "effective_adv_lgtm": True,
                "next_action": "READY_FOR_MANUAL_MERGE",
                "changed_files": ["src/overlap_settled.py"],
                "related_issues": [13],
            },
        ]
        cache_path.write_text(
            json.dumps({"open_prs": open_prs, "last_good_sync_utc": fresh_ts}), encoding="utf-8"
        )
        d_ok = snap()
        self.assertEqual(d_ok["reservation_status"], "ok")
        self.assertIsNone(d_ok["reservation_unknown_reason"])
        self.assertEqual(
            d_ok["active_edit_files"],
            ["src/draft.py", "src/overlap_settled.py", "src/unsettled.py"],
        )
        self.assertEqual(d_ok["settled_review_files"], ["src/settled_only.py"])
        self.assertEqual(d_ok["local_worktree_files"], ["src/local.py", "src/settled_only.py"])

        # Confirm exact parity with cmd_backlog --json using the same enriched rows.
        bl_out = io.StringIO()
        with (
            mock.patch.dict(os.environ, self.env, clear=True),
            mock.patch.object(
                self.cli, "_fetch_open_prs_with_fallback", return_value=(open_prs, None)
            ),
            mock.patch.object(
                self.cli, "_enrich_open_pr_node", side_effect=lambda pr, **_kw: dict(pr)
            ),
            mock.patch.object(
                self.cli, "_fetch_open_issues_via_rest_with_meta", return_value=([], True)
            ),
            mock.patch.object(
                self.cli, "_probe_graphql_budget_if_needed", return_value={"active": False}
            ),
            redirect_stdout(bl_out),
        ):
            rc_bl = self.cli.main(["--repo-dir", str(self.repo), "backlog", "--json"])
        self.assertEqual(rc_bl, 0)
        bl_json = json.loads(bl_out.getvalue())
        self.assertEqual(d_ok["active_edit_files"], sorted(bl_json["active_edit_files"].keys()))
        self.assertEqual(
            d_ok["settled_review_files"], sorted(bl_json["settled_review_files"].keys())
        )

        # Complete --backlog-json payload reports reservation_status=ok.
        dep_arg, ev_arg, _ = telemetry._build_dependency_payloads(
            self.repo,
            cfg,
            scope_issues=set(),
            backlog_data={
                "active_edit_files": {"src/a.py": [1]},
                "settled_review_files": {"src/b.py": {"pr": 2}},
            },
        )
        self.assertEqual(ev_arg, "agent_reported")
        self.assertEqual(dep_arg["reservation_status"], "ok")
        self.assertEqual(dep_arg["active_edit_files"], ["src/a.py"])
        self.assertEqual(dep_arg["settled_review_files"], ["src/b.py"])

        # Local backlog mode uses local worktree locks and empty settled_review_files.
        local_cfg = {**cfg, "backlog_source": "local"}
        with mock.patch.object(
            self.cli, "collect_local_worktree_locks", return_value=({1: [1]}, {"src/local.py": [1]})
        ):
            dep_loc, _, _ = telemetry._build_dependency_payloads(
                self.repo, local_cfg, scope_issues=set(), backlog_data=None
            )
        self.assertEqual(dep_loc["reservation_status"], "ok")
        self.assertEqual(dep_loc["active_edit_files"], ["src/local.py"])
        self.assertEqual(dep_loc["settled_review_files"], [])

        # Local backlog mode keeps reservations unknown when worktree inspection fails.
        with mock.patch.object(
            self.cli, "collect_local_worktree_locks", side_effect=OSError("git failed")
        ):
            dep_loc_err, _, _ = telemetry._build_dependency_payloads(
                self.repo, local_cfg, scope_issues=set(), backlog_data=None
            )
        self.assertEqual(dep_loc_err["reservation_status"], "unknown")
        self.assertEqual(
            dep_loc_err["reservation_unknown_reason"], "local_worktree_locks_unavailable"
        )
        self.assertIsNone(dep_loc_err["active_edit_files"])
        self.assertIsNone(dep_loc_err["settled_review_files"])
