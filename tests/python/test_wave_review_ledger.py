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

"""Issue #181: the file-locked human wave review ledger (`runtime/wave_reviews.jsonl`)."""

from __future__ import annotations

import atexit
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import COORD_CLI_PATH, commit_file, git, load_cli, make_repo, run_cli

SCRIPTS_DIR = COORD_CLI_PATH.parent
STATES = {"AWAITING_WAVE_REVIEW", "FIXES_REQUESTED", "APPROVED", "STALE_HEAD"}
_TEMPLATE: dict[str, Any] = {}


def _template_repo() -> dict[str, Any]:
    """Build the ledger repo once per test run; every test works on a copy."""
    if _TEMPLATE:
        return _TEMPLATE
    root = Path(tempfile.mkdtemp(prefix="wave-ledger-template-"))
    atexit.register(shutil.rmtree, root, ignore_errors=True)
    repo = make_repo(root / "repo", remote_url="")
    commit_file(repo, ".agents/coordinator/coordinator.json", "{}\n", "add settings")
    git(repo, "checkout", "-q", "-b", "preview/wave-1")
    first_sha = commit_file(repo, "src/cart.py", "total = 0\n", "feat(#12): cart")
    _TEMPLATE.update({"repo": repo, "first_sha": first_sha})
    return _TEMPLATE


class _LedgerCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def setUp(self) -> None:
        template = _template_repo()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        shutil.copytree(template["repo"], self.repo, symlinks=True)
        self.first_sha = template["first_sha"]
        self.ledger = self.repo / ".agents" / "coordinator" / "runtime" / "wave_reviews.jsonl"
        self.nit_file = self.repo / ".agents" / "coordinator" / "nit-backlog.md"

    def _wr(self, *args: str) -> tuple[int, dict[str, Any]]:
        code, out, err = run_cli(
            self.cli, ["--repo-dir", str(self.repo), "wave-review", *args, "--json"]
        )
        self.assertTrue(out.strip(), f"no JSON answer (exit {code}): {err}")
        return code, json.loads(out)

    def _status(self, wave: str = "1", *extra: str) -> dict[str, Any]:
        code, payload = self._wr("--status", "--wave", wave, *extra)
        self.assertEqual(code, 0, payload)
        self.assertIn(payload["state"], STATES)
        return payload

    def _rows(self) -> list[dict[str, Any]]:
        if not self.ledger.is_file():
            return []
        return [
            json.loads(ln)
            for ln in self.ledger.read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]

    def _comment(self, body: str, kind: str = "fix", *extra: str) -> tuple[int, dict[str, Any]]:
        return self._wr(
            "--comment", "--wave", "1", "--file", "src/cart.py", "--line", "1",
            "--ticket", "12", "--body", body, "--kind", kind, *extra,
        )  # fmt: skip

    def _tip(self, branch: str = "preview/wave-1") -> str:
        return git(self.repo, "rev-parse", branch)


class CommentTests(_LedgerCase):
    """AC1/AC2: --comment appends a pinned record to runtime/wave_reviews.jsonl."""

    def test_ac1_ac2_comment_appends_a_pinned_row(self) -> None:
        code, payload = self._comment("Guard the empty cart", "fix")
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["ok"])
        record = payload["record"]
        self.assertEqual(record["action"], "comment")
        self.assertEqual(record["comment_kind"], "fix")
        self.assertEqual(record["wave"], 1)
        self.assertEqual(record["file"], "src/cart.py")
        self.assertEqual(record["line"], 1)
        self.assertEqual(record["ticket"], 12)
        self.assertEqual(record["body"], "Guard the empty cart")
        self.assertEqual(record["head_ref"], "preview/wave-1")
        self.assertEqual(record["head_sha"], self.first_sha)
        self.assertEqual(record["seq"], 1)
        self.assertTrue(record["blocking"])
        self.assertIsNone(record["deferred_nit"])
        self.assertRegex(record["ts"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(self._rows(), [record])

    def test_ac1_question_comment_is_non_blocking_and_seq_increments(self) -> None:
        self._comment("Is zero right here?", "fix")
        code, payload = self._comment("Why a float?", "question")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["record"]["seq"], 2)
        self.assertFalse(payload["record"]["blocking"])
        self.assertEqual([r["seq"] for r in self._rows()], [1, 2])

    def test_ac1_comment_file_is_normalized_and_line_ticket_must_be_positive(self) -> None:
        for raw in ("./src/cart.py", ".\\src\\cart.py", "/src/cart.py"):
            code, payload = self._wr(
                "--comment", "--wave", "1", "--file", raw, "--body", "Check", "--kind", "fix"
            )
            self.assertEqual(code, 0, payload)
            self.assertEqual(payload["record"]["file"], "src/cart.py", raw)
        for flag in ("--line", "--ticket"):
            code, payload = self._wr(
                "--comment", "--wave", "1", "--body", "Check", "--kind", "fix", flag, "0"
            )
            self.assertEqual(code, 2, flag)
            self.assertIn(flag, payload["error"])
        self.assertEqual(len(self._rows()), 3)

    def test_ac1_comments_never_change_the_review_state(self) -> None:
        self._comment("Guard the empty cart", "fix")
        status = self._status()
        self.assertEqual(status["state"], "AWAITING_WAVE_REVIEW")
        self.assertEqual([c["body"] for c in status["comments"]], ["Guard the empty cart"])

    def test_ac1_comment_without_kind_body_or_wave_is_refused(self) -> None:
        for args, named in (
            (("--comment", "--wave", "1", "--body", "No kind"), "--kind"),
            (("--comment", "--body", "No wave", "--kind", "fix"), "--wave"),
            (("--comment", "--wave", "1", "--kind", "fix"), "--body"),
        ):
            code, payload = self._wr(*args)
            self.assertEqual(code, 2, args)
            self.assertIs(payload["ok"], False, args)
            self.assertIn(named, payload["error"], args)
        self.assertEqual(self._rows(), [])

    def test_ac1_two_action_flags_are_refused(self) -> None:
        code, payload = self._wr(
            "--approve", "--request-fixes", "--wave", "1", "--reviewer", "alice",
            "--summary", "Fix it",
        )  # fmt: skip
        self.assertEqual(code, 2)
        self.assertIs(payload["ok"], False)
        self.assertIn("--approve", payload["error"])
        self.assertIn("--request-fixes", payload["error"])
        self.assertEqual(self._rows(), [])

    def test_ac1_unresolvable_preview_branch_is_refused(self) -> None:
        code, payload = self._wr("--approve", "--wave", "9", "--reviewer", "alice")
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertIn("preview/wave-9", payload["error"])
        self.assertEqual(self._rows(), [])

    def test_ac2_view_only_mode_refuses_writes_but_reads_status(self) -> None:
        with mock.patch.dict(os.environ, {"COORD_VIEW_ONLY": "1"}):
            code, payload = self._comment("Guard the empty cart", "fix")
            self.assertEqual(code, 2)
            self.assertFalse(payload["ok"])
            status = self._status()
        self.assertEqual(status["state"], "AWAITING_WAVE_REVIEW")
        self.assertFalse(self.ledger.exists())


class StatusTransitionTests(_LedgerCase):
    """AC1/AC3: state machine, reviewer, and STALE_HEAD invalidation."""

    def test_ac1_initial_status_is_awaiting_review(self) -> None:
        status = self._status()
        self.assertEqual(status["ok"], True)
        self.assertEqual(status["wave"], 1)
        self.assertEqual(status["state"], "AWAITING_WAVE_REVIEW")
        self.assertIsNone(status["reviewer"])
        self.assertIsNone(status["last_reviewed_head_sha"])
        self.assertEqual(status["current_head_sha"], self.first_sha)
        self.assertEqual(status["head_ref"], "preview/wave-1")
        self.assertEqual(status["comments"], [])

    def test_ac1_ac3_full_transition_chain(self) -> None:
        code, payload = self._wr("--request-fixes", "--wave", "1", "--summary", "Fix the guard")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["record"]["action"], "request_fixes")
        status = self._status()
        self.assertEqual(status["state"], "FIXES_REQUESTED")
        self.assertEqual(status["summary"], "Fix the guard")
        self.assertEqual(status["last_reviewed_head_sha"], self.first_sha)

        fixed_sha = commit_file(self.repo, "src/cart.py", "total = 0.0\n", "fix(#12): guard")
        status = self._status()
        self.assertEqual(status["state"], "FIXES_REQUESTED")
        self.assertEqual(status["current_head_sha"], fixed_sha)

        code, payload = self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["record"]["action"], "approve")
        self.assertEqual(payload["record"]["head_sha"], fixed_sha)
        status = self._status()
        self.assertEqual(status["state"], "APPROVED")
        self.assertEqual(status["reviewer"], "alice")
        self.assertEqual(status["last_reviewed_head_sha"], fixed_sha)
        self.assertEqual(status["current_head_sha"], fixed_sha)

        moved_sha = commit_file(self.repo, "src/tax.py", "rate = 0\n", "feat(#13): tax")
        status = self._status()
        self.assertEqual(status["state"], "STALE_HEAD")
        self.assertEqual(status["reviewer"], "alice")
        self.assertEqual(status["last_reviewed_head_sha"], fixed_sha)
        self.assertEqual(status["current_head_sha"], moved_sha)

        self._wr("--approve", "--wave", "1", "--reviewer", "bob")
        status = self._status()
        self.assertEqual(status["state"], "APPROVED")
        self.assertEqual(status["reviewer"], "bob")
        self.assertEqual(status["last_reviewed_head_sha"], moved_sha)
        self.assertEqual([d["action"] for d in status["decisions"]],
                         ["request_fixes", "approve", "approve"])  # fmt: skip

    def test_ac3_approving_an_older_sha_is_stale_at_once(self) -> None:
        commit_file(self.repo, "src/tax.py", "rate = 0\n", "feat(#13): tax")
        code, payload = self._wr(
            "--approve", "--wave", "1", "--head", self.first_sha, "--reviewer", "alice"
        )
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["record"]["head_sha"], self.first_sha)
        # The reply already judges the approval against the live preview branch.
        self.assertEqual(payload["status"]["state"], "STALE_HEAD")
        self.assertEqual(payload["status"]["current_head_sha"], self._tip())
        self.assertEqual(payload["status"]["head_ref"], "preview/wave-1")
        status = self._status()
        self.assertEqual(status["state"], "STALE_HEAD")
        self.assertEqual(status["last_reviewed_head_sha"], self.first_sha)
        self.assertEqual(status["current_head_sha"], self._tip())

    def test_ac1_request_fixes_after_approval_wins(self) -> None:
        self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        self._wr("--request-fixes", "--wave", "1", "--summary", "Totals overflow")
        status = self._status()
        self.assertEqual(status["state"], "FIXES_REQUESTED")
        self.assertEqual(status["summary"], "Totals overflow")

    def test_ac1_comment_after_approval_keeps_approved(self) -> None:
        self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        self._comment("Consider a constant", "question")
        status = self._status()
        self.assertEqual(status["state"], "APPROVED")
        self.assertEqual(len(status["comments"]), 1)

    def test_ac1_decisions_need_reviewer_or_summary(self) -> None:
        for args, named in (
            (("--approve", "--wave", "1"), "--reviewer"),
            (("--request-fixes", "--wave", "1"), "--summary"),
        ):
            code, payload = self._wr(*args)
            self.assertEqual(code, 2, args)
            self.assertIs(payload["ok"], False, args)
            self.assertIn(named, payload["error"], args)
        self.assertEqual(self._rows(), [])

    def test_ac1_waves_are_isolated(self) -> None:
        git(self.repo, "branch", "preview/wave-2", "preview/wave-1")
        self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        self.assertEqual(self._status("2")["state"], "AWAITING_WAVE_REVIEW")
        self.assertEqual(self._status("1")["state"], "APPROVED")

    def test_ac1_status_reads_an_explicit_head(self) -> None:
        self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        commit_file(self.repo, "src/tax.py", "rate = 0\n", "feat(#13): tax")
        status = self._status("1", "--head", self.first_sha)
        self.assertEqual(status["state"], "APPROVED")
        self.assertEqual(status["current_head_sha"], self.first_sha)

    def test_ac1_payload_carries_the_review_status(self) -> None:
        self._wr("--approve", "--wave", "1", "--reviewer", "alice")
        code, payload = self._wr("--base", "main", "--wave", "1")
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["review_status"]["state"], "APPROVED")
        self.assertEqual(payload["review_status"]["reviewer"], "alice")


class NitDeferralTests(_LedgerCase):
    """AC4: --kind nit --defer-nit forwards to the append-nits helper without blocking."""

    def test_ac4_deferred_nit_lands_in_the_nit_backlog(self) -> None:
        code, payload = self._comment("Rename tmp to total", "nit", "--defer-nit")
        self.assertEqual(code, 0, payload)
        record = payload["record"]
        self.assertFalse(record["blocking"])
        deferred = record["deferred_nit"]
        self.assertTrue(deferred["forwarded"])
        self.assertTrue(deferred["target"].endswith("nit-backlog.md"), deferred)
        self.assertIsNone(deferred["error"])
        text = self.nit_file.read_text(encoding="utf-8")
        self.assertIn("Rename tmp to total", text)
        self.assertIn("Issue #12", text)
        self.assertIn("src/cart.py:1", text)
        self.assertEqual(self._rows()[-1]["deferred_nit"], deferred)
        self.assertEqual(self._status()["state"], "AWAITING_WAVE_REVIEW")

    def test_ac4_nit_without_defer_flag_is_not_forwarded(self) -> None:
        code, payload = self._comment("Rename tmp to total", "nit")
        self.assertEqual(code, 0, payload)
        self.assertIsNone(payload["record"]["deferred_nit"])
        self.assertFalse(self.nit_file.exists())

    def test_ac4_defer_nit_needs_kind_nit(self) -> None:
        code, payload = self._comment("Guard the empty cart", "fix", "--defer-nit")
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertEqual(self._rows(), [])
        self.assertFalse(self.nit_file.exists())

    def test_ac4_forwarding_failure_is_recorded_and_never_blocks(self) -> None:
        with mock.patch.object(
            self.cli, "cmd_append_nits", side_effect=SystemExit("collector unavailable")
        ):
            code, payload = self._comment("Rename tmp to total", "nit", "--defer-nit")
        self.assertEqual(code, 0, payload)
        deferred = payload["record"]["deferred_nit"]
        self.assertFalse(deferred["forwarded"])
        self.assertIn("collector unavailable", deferred["error"])
        self.assertEqual(len(self._rows()), 1)


class LockingTests(_LedgerCase):
    """AC2/AC5: concurrent appends stay whole, the lock falls back without fcntl."""

    def test_ac2_ac5_concurrent_processes_append_every_row_once(self) -> None:
        workers, per_worker = 6, 5
        script = (
            "import importlib.util, io, sys\n"
            "from contextlib import redirect_stdout\n"
            f"spec = importlib.util.spec_from_file_location('cli', {str(COORD_CLI_PATH)!r})\n"
            "mod = importlib.util.module_from_spec(spec)\n"
            "sys.modules['cli'] = mod\n"
            "spec.loader.exec_module(mod)\n"
            "worker = sys.argv[1]\n"
            f"for i in range({per_worker}):\n"
            "    with redirect_stdout(io.StringIO()):\n"
            "        code = mod.main(['--repo-dir', sys.argv[2], 'wave-review', '--comment',\n"
            "                         '--wave', '1', '--kind', 'question',\n"
            "                         '--body', f'w{worker}-c{i}', '--json'])\n"
            "    if code != 0:\n"
            "        sys.exit(code)\n"
        )
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(SCRIPTS_DIR)}
        procs: list[subprocess.Popen[str]] = []
        results: list[tuple[int, str]] = []
        try:
            for w in range(workers):
                procs.append(
                    subprocess.Popen(
                        [sys.executable, "-c", script, str(w), str(self.repo)],
                        env=env,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                )
            for proc in procs:
                _out, err = proc.communicate(timeout=120)
                results.append((proc.returncode, err))
        finally:
            for proc in procs:
                if proc.poll() is None:
                    proc.kill()
                proc.communicate()
        for code, err in results:
            self.assertEqual(code, 0, err)
        self.assertEqual(len(results), workers)
        rows = self._rows()
        self.assertEqual(len(rows), workers * per_worker)
        self.assertEqual(sorted(r["seq"] for r in rows), list(range(1, workers * per_worker + 1)))
        self.assertEqual(
            sorted(r["body"] for r in rows),
            sorted(f"w{w}-c{i}" for w in range(workers) for i in range(per_worker)),
        )

    def test_ac2_append_works_when_fcntl_is_unavailable(self) -> None:
        ledger_mod = sys.modules["coord_lib.wave_review_ledger"]
        with mock.patch.object(ledger_mod, "fcntl", None):
            code, payload = self._comment("Guard the empty cart", "fix")
            code2, payload2 = self._comment("Guard the full cart", "fix")
        self.assertEqual((code, code2), (0, 0), (payload, payload2))
        self.assertEqual([r["seq"] for r in self._rows()], [1, 2])

    def test_ac2_torn_last_line_is_closed_before_appending(self) -> None:
        self.ledger.parent.mkdir(parents=True, exist_ok=True)
        self.ledger.write_text('{"seq": 7, "action": "comm', encoding="utf-8")
        code, payload = self._comment("Guard the empty cart", "fix")
        self.assertEqual(code, 0, payload)
        lines = self.ledger.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines[0], '{"seq": 7, "action": "comm')
        self.assertEqual(json.loads(lines[1])["body"], "Guard the empty cart")
        self.assertEqual(payload["record"]["seq"], 1)
        self.assertEqual(self._status()["state"], "AWAITING_WAVE_REVIEW")


if __name__ == "__main__":
    unittest.main()
