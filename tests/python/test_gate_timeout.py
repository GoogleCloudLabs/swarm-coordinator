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

"""A gate that runs past its time limit is stopped, with all its children, and recorded."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from _support import COORD_CLI_PATH, commit_file, load_cli, make_repo, run_cli, write_config


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # A stopped child that nobody has collected yet still answers the signal.
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        return stat.rsplit(")", 1)[1].split()[0] != "Z"
    except (OSError, IndexError):
        return True


class GateTimeoutTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = make_repo(self.tmp / "repo", remote_url="")
        self.head = commit_file(self.repo, "src/app.py", "print('hi')\n", "feat: app")
        self.pid_file = self.tmp / "child.pid"
        # The shell starts a long-lived child and waits for it, like a test runner does.
        self.slow_gate = f"sleep 20 & echo $! > '{self.pid_file}'; wait"

    def _gate(self, *extra: str) -> tuple[int, dict, float]:
        started = time.monotonic()
        code, out, err = run_cli(
            self.cli,
            ["--repo-dir", str(self.repo), "verify-gate", "--issue", "7", "--json", *extra],
        )
        elapsed = time.monotonic() - started
        self.assertTrue(out.strip(), err)
        return code, json.loads(out), elapsed

    def _receipts(self) -> list[dict]:
        path = self.repo / ".agents" / "coordinator" / "runtime" / "gate_receipts.jsonl"
        if not path.is_file():
            return []
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln]

    def _assert_child_stopped(self) -> None:
        pid = int(self.pid_file.read_text(encoding="utf-8").strip())
        deadline = time.monotonic() + 8
        while _alive(pid) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(_alive(pid), f"gate child {pid} is still running")

    def test_gate_past_its_limit_fails_and_says_timed_out(self) -> None:
        code, payload, elapsed = self._gate(
            "--gate-command", self.slow_gate, "--timeout-seconds", "1"
        )
        self.assertEqual(code, 1)
        self.assertFalse(payload["passed"])
        self.assertTrue(payload["timed_out"])
        self.assertIn("timed out", payload["output_tail"])
        self.assertLess(elapsed, 15, "the gate must stop at its limit, not at its child's end")

    def test_timed_out_gate_stops_its_child_processes(self) -> None:
        self._gate("--gate-command", self.slow_gate, "--timeout-seconds", "1")
        self._assert_child_stopped()

    def test_timed_out_gate_writes_a_failed_receipt_that_says_so(self) -> None:
        self._gate("--gate-command", self.slow_gate, "--timeout-seconds", "1")
        receipts = self._receipts()
        self.assertEqual(len(receipts), 1)
        row = receipts[0]
        self.assertEqual(row["head_oid"], self.head)
        self.assertIs(row["passed"], False)
        self.assertIs(row["timed_out"], True)
        self.assertEqual(row["failure"], "timed out")
        self.assertEqual(row["timeout_seconds"], 1)
        # A failed receipt must never unlock a push.
        self.assertNotIn(self.head, self.cli._read_gate_receipt_map(self.repo))

    def test_time_limit_comes_from_the_config(self) -> None:
        write_config(self.repo, gate_command=self.slow_gate, gate_timeout_seconds=1)
        code, payload, elapsed = self._gate()
        self.assertEqual(code, 1)
        self.assertTrue(payload["timed_out"])
        self.assertEqual(payload["timeout_seconds"], 1)
        self.assertLess(elapsed, 15)
        self._assert_child_stopped()

    def test_flag_overrides_the_configured_time_limit(self) -> None:
        write_config(self.repo, gate_command="sleep 2", gate_timeout_seconds=1)
        code, payload, _elapsed = self._gate("--timeout-seconds", "30")
        self.assertEqual(code, 0, payload)
        self.assertFalse(payload["timed_out"])
        self.assertEqual(payload["timeout_seconds"], 30)

    def test_path_gate_past_its_limit_is_stopped_too(self) -> None:
        write_config(
            self.repo,
            gate_command="true",
            path_gates={"src/**": self.slow_gate},
            gate_timeout_seconds=1,
        )
        code, payload, elapsed = self._gate()
        self.assertEqual(code, 1)
        self.assertTrue(payload["timed_out"])
        self.assertTrue(payload["path_gate_results"][0]["timed_out"])
        self.assertLess(elapsed, 15)
        self._assert_child_stopped()

    def test_stopping_the_command_stops_the_gate_and_its_children(self) -> None:
        proc = subprocess.Popen(
            [
                sys.executable,
                str(COORD_CLI_PATH),
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "7",
                "--gate-command",
                self.slow_gate,
                "--timeout-seconds",
                "60",
                "--json",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 15
            while not self.pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(self.pid_file.exists(), "the gate never started")
            time.sleep(0.2)
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=15)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertNotEqual(proc.returncode, 0)
        self._assert_child_stopped()

    def test_output_tail_is_capped_in_size(self) -> None:
        code, payload, _elapsed = self._gate(
            "--gate-command", "head -c 300000 /dev/zero | tr '\\0' 'x'; echo; echo done"
        )
        self.assertEqual(code, 0)
        self.assertLess(len(payload["output_tail"]), 20000)
        self.assertIn("done", payload["output_tail"])

    def test_gate_inside_its_limit_is_unchanged(self) -> None:
        code, payload, _elapsed = self._gate("--gate-command", "echo fine")
        self.assertEqual(code, 0)
        self.assertTrue(payload["passed"])
        self.assertFalse(payload["timed_out"])
        self.assertEqual(payload["timeout_seconds"], 900)
        self.assertIn("fine", payload["output_tail"])
        self.assertIs(self._receipts()[0]["passed"], True)

    def test_text_output_names_the_timeout(self) -> None:
        code, out, _err = run_cli(
            self.cli,
            [
                "--repo-dir",
                str(self.repo),
                "verify-gate",
                "--issue",
                "7",
                "--gate-command",
                self.slow_gate,
                "--timeout-seconds",
                "1",
            ],
        )
        self.assertEqual(code, 1)
        self.assertIn("timed out after 1s", out)


if __name__ == "__main__":
    unittest.main()
