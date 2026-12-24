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

"""Regression tests for scripts/run_python_tests.py and scripts/check.sh opt-in split mode.

All tests run against tiny synthetic temporary suites outside the repository checkout and
never invoke the repository's full test suite recursively.
"""

from __future__ import annotations

import json
import os
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

from _support import REPO_ROOT

CHECK_SH = REPO_ROOT / "scripts" / "check.sh"
CHECKOUT_GUARD = REPO_ROOT / "scripts" / "checkout_guard.py"
RUNNER = REPO_ROOT / "scripts" / "run_python_tests.py"
TDD_MD = REPO_ROOT / "docs" / "TDD.md"
PYPROJECT = REPO_ROOT / "pyproject.toml"


def _write(path: Path, text: str, executable: bool = False) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(textwrap.dedent(text).lstrip("\n"), encoding="utf-8")
    if executable:
        path.chmod(0o755)
    return path


def _clean_env(extra: dict[str, str | None] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    for key in ("COORD_PYTHON_WORKERS", "COORD_GATE_MAX_WORKERS", "PYTHONDONTWRITEBYTECODE"):
        env.pop(key, None)
    for key, val in (extra or {}).items():
        env.pop(key, None) if val is None else env.__setitem__(key, val)
    return env


def _install_ruff_shim(bin_dir: Path) -> str:
    _write(
        bin_dir / "ruff",
        """
        #!/bin/sh
        if [ -n "${CHECK_LOG_PATH:-}" ]; then
          printf 'stage:ruff:%s\\n' "$*" >> "${CHECK_LOG_PATH}"
        fi
        exit 0
        """,
        executable=True,
    )
    return f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"


def _env_record_body(env_var: str, mod: str, prefix: str = "") -> str:
    return (
        f'        if p := os.environ.get("{env_var}", ""):\n'
        f'            row = {{"mod": "{mod}", "id": self.id(), "pid": os.getpid(),\n'
        '                   "tmpdir": os.environ.get("TMPDIR", ""),\n'
        '                   "temp": os.environ.get("TEMP", ""),\n'
        '                   "tmp": os.environ.get("TMP", ""),\n'
        '                   "bc": os.environ.get("PYTHONDONTWRITEBYTECODE", "")}\n'
        '            with Path(p).open("a", encoding="utf-8") as fh:\n'
        f'                fh.write("{prefix}" + json.dumps(row, sort_keys=True) + "\\n")\n'
    )


def _wait_module() -> str:
    return """
    import os, socket, threading, unittest
    class WaitTests(unittest.TestCase):
        def test_wait(self):
            port = int(os.environ["READY_PORT"])
            with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
                s.sendall(f"{os.getpid()}\\t{os.getppid()}\\t{os.environ['TMPDIR']}\\n".encode())
            threading.Event().wait(30)
    """


def _build_synthetic_repo(repo_dir: Path, *, py_modules: dict[str, str] | None = None) -> None:
    (repo_dir / "scripts").mkdir(parents=True, exist_ok=True)
    shutil.copy2(CHECK_SH, repo_dir / "scripts" / "check.sh")
    (repo_dir / "scripts" / "check.sh").chmod(0o755)
    shutil.copy2(CHECKOUT_GUARD, repo_dir / "scripts" / "checkout_guard.py")
    if RUNNER.is_file():
        shutil.copy2(RUNNER, repo_dir / "scripts" / "run_python_tests.py")
    shutil.copy2(PYPROJECT, repo_dir / "pyproject.toml")

    _write(
        repo_dir / "scripts" / "oss_hygiene.py",
        """
        from __future__ import annotations
        import os
        from pathlib import Path
        if p := os.environ.get("CHECK_LOG_PATH", ""):
            with Path(p).open("a", encoding="utf-8") as fh:
                fh.write("stage:oss_hygiene\\n")
        """,
    )
    _write(repo_dir / "skills" / "placeholder.py", 'VALUE = "ok"\n')

    if py_modules is None:
        py_modules = {
            f"{mod}.py": (
                "from __future__ import annotations\n"
                "import json, os, unittest\nfrom pathlib import Path\n"
                f"class {cls}(unittest.TestCase):\n"
                "    def test_records_worker_env(self) -> None:\n"
                + _env_record_body("CHECK_LOG_PATH", mod, prefix="py:")
                + "        self.assertTrue(True)\n"
            )
            for mod, cls in (("test_alpha", "AlphaTests"), ("test_beta", "BetaTests"))
        }
    for fname, content in py_modules.items():
        _write(repo_dir / "tests" / "python" / fname, content)

    for rel in (
        "sidecars/board/main.mjs",
        "sidecars/board/demo_fixtures.mjs",
        "sidecars/board/lib/sample.mjs",
        "sidecars/board/ui/sample.js",
        "sidecars/board/app.js",
    ):
        _write(
            repo_dir / rel,
            "export const ok = true;\n" if rel.endswith(".mjs") else "const ok = true;\n",
        )

    node_test = """
    import test from "node:test";
    import assert from "node:assert/strict";
    import fs from "node:fs";
    test("records tz", () => {
      const p = process.env.CHECK_LOG_PATH;
      if (p) fs.appendFileSync(p, `node:${process.env.TZ || ""}\\n`, "utf8");
      assert.equal(1 + 1, 2);
    });
    """
    _write(repo_dir / "tests" / "node" / "sample.test.mjs", node_test)
    _write(repo_dir / "tests" / "test_board_sidecar.mjs", node_test)


class RunPythonTestsSuite(unittest.TestCase):
    def _require_runner(self) -> None:
        self.assertTrue(RUNNER.is_file(), f"Missing runner script: {RUNNER}")

    def _run_runner(
        self, args: list[str], *, env_extra: dict[str, str | None] | None = None
    ) -> subprocess.CompletedProcess[str]:
        self._require_runner()
        return subprocess.run(
            [sys.executable, str(RUNNER), *args],
            capture_output=True,
            text=True,
            env=_clean_env(env_extra),
            timeout=30.0,
            check=False,
        )

    def _run_check_sh(
        self, repo: Path, env_extra: dict[str, str | None]
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", str(repo / "scripts" / "check.sh")],
            cwd=str(repo),
            capture_output=True,
            text=True,
            env=_clean_env(env_extra),
            timeout=30.0,
            check=False,
        )

    def _interrupt_two_workers(
        self, cmd: list[str], *, cwd: Path | None, env: dict[str, str], mode: str
    ) -> tuple[int, str, list[tuple[int, int, str]]]:
        workers: list[tuple[int, int, str]] = []
        proc: subprocess.Popen[str] | None = None
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
                srv.bind(("127.0.0.1", 0))
                srv.listen(4)
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(cwd) if cwd else None,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env={**env, "READY_PORT": str(srv.getsockname()[1])},
                )
                deadline = time.monotonic() + 10.0
                while len(workers) < 2 and time.monotonic() < deadline:
                    ready, _, _ = select.select([srv], [], [], 0.1)
                    if not ready:
                        if proc.poll() is not None:
                            break
                        continue
                    conn, _ = srv.accept()
                    with conn, conn.makefile("r", encoding="utf-8") as reader:
                        parts = reader.readline().strip().split("\t")
                    if len(parts) == 3:
                        workers.append((int(parts[0]), int(parts[1]), parts[2]))
                self.assertEqual(len(workers), 2, f"got {workers}; rc={proc.poll()}")
                if mode == "SIGTERM":
                    proc.send_signal(signal.SIGTERM)
                elif mode == "SIGINT":
                    proc.send_signal(signal.SIGINT)
                out, err = proc.communicate(timeout=10.0)

            for worker_pid, _, tmpdir in workers:
                with self.assertRaises(ProcessLookupError, msg=f"pid {worker_pid} alive ({mode})"):
                    os.kill(worker_pid, 0)
                self.assertFalse(Path(tmpdir).exists(), f"TMPDIR {tmpdir} leaked ({mode})")
            return int(proc.returncode), out + err, workers
        finally:
            if proc is not None and proc.poll() is None:
                proc.kill()
                proc.communicate(timeout=5.0)
            for worker_pid, runner_pid, tmpdir in workers:
                for pid in (worker_pid, runner_pid):
                    if pid != os.getpid():
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass
                shutil.rmtree(tmpdir, ignore_errors=True)

    def test_ac1_check_sh_rejects_invalid_python_workers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            _build_synthetic_repo(repo)
            ruff_path = _install_ruff_shim(base / "bin")
            for idx, bad in enumerate(("0", "-1", "3", "abc", "2.0", " ", " 2 ", "1 ", "true")):
                with self.subTest(value=bad):
                    log_p = base / f"invalid-{idx}.log"
                    proc = self._run_check_sh(
                        repo,
                        {
                            "COORD_PYTHON_WORKERS": bad,
                            "CHECK_LOG_PATH": str(log_p),
                            "PATH": ruff_path,
                        },
                    )
                    self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                    self.assertIn("COORD_PYTHON_WORKERS", proc.stderr)
                    self.assertIn(bad, proc.stderr)
                    self.assertFalse(log_p.exists())

    def test_ac1_ac4_check_sh_runs_identical_stages_in_serial_and_two_process_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            _build_synthetic_repo(repo)
            ruff_path = _install_ruff_shim(base / "bin")
            resolved_repo = repo.resolve()
            seen_ids: dict[str, list[str]] = {}
            tzs = sorted(["UTC", "America/Los_Angeles", "Asia/Tokyo"] * 2)
            for label, val in (("unset", None), ("empty", ""), ("one", "1"), ("two", "2")):
                with self.subTest(mode=label):
                    log_p = base / f"check-{label}.log"
                    proc = self._run_check_sh(
                        repo,
                        {
                            "COORD_PYTHON_WORKERS": val,
                            "CHECK_LOG_PATH": str(log_p),
                            "PATH": ruff_path,
                        },
                    )
                    combined = proc.stdout + proc.stderr
                    self.assertEqual(proc.returncode, 0, combined)
                    self.assertIn("checkout_guard: OK", combined)
                    lines = log_p.read_text(encoding="utf-8").splitlines()
                    for st in (
                        "stage:oss_hygiene",
                        "stage:ruff:format --no-cache --check skills/ scripts/ tests/",
                        "stage:ruff:check --no-cache skills/ scripts/ tests/",
                    ):
                        self.assertIn(st, lines)
                    self.assertEqual(
                        sorted(ln.split(":", 1)[1] for ln in lines if ln.startswith("node:")), tzs
                    )
                    py_rows = [json.loads(ln[3:]) for ln in lines if ln.startswith("py:")]
                    ids = sorted(row["id"] for row in py_rows)
                    self.assertEqual(
                        ids,
                        [
                            "test_alpha.AlphaTests.test_records_worker_env",
                            "test_beta.BetaTests.test_records_worker_env",
                        ],
                    )
                    seen_ids[label] = ids
                    self.assertTrue(all(row["bc"] == "1" for row in py_rows))
                    pids = {row["pid"] for row in py_rows}
                    if label == "two":
                        self.assertEqual((len(pids), len({r["tmpdir"] for r in py_rows})), (2, 2))
                        for r in py_rows:
                            self.assertTrue(r["tmpdir"])
                            self.assertEqual((r["tmpdir"], r["tmpdir"]), (r["temp"], r["tmp"]))
                            self.assertFalse(
                                Path(r["tmpdir"]).resolve().is_relative_to(resolved_repo)
                            )
                            self.assertFalse(Path(r["tmpdir"]).exists())
                    else:
                        self.assertEqual(len(pids), 1, py_rows)
            for label in ("unset", "empty", "one"):
                self.assertEqual(seen_ids[label], seen_ids["two"])

    def test_ac1_ac3_check_sh_propagates_failure_and_forwards_sigterm(self) -> None:
        self._require_runner()
        with self.subTest(case="failure_propagation"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo, log_p = base / "repo", base / "fail.log"
            ruff_path = _install_ruff_shim(base / "bin")
            _build_synthetic_repo(
                repo,
                py_modules={
                    "test_fail.py": (
                        "import unittest\nclass F(unittest.TestCase):\n"
                        "    def test_bad(self): self.assertEqual(1, 2)\n"
                    ),
                    "test_ok.py": (
                        "import unittest\nclass O(unittest.TestCase):\n"
                        "    def test_ok(self): self.assertTrue(True)\n"
                    ),
                },
            )
            proc = self._run_check_sh(
                repo, {"COORD_PYTHON_WORKERS": "2", "CHECK_LOG_PATH": str(log_p), "PATH": ruff_path}
            )
            combined = proc.stdout + proc.stderr
            self.assertEqual(proc.returncode, 1, combined)
            self.assertIn("test_fail.F.test_bad", combined)
            self.assertFalse(
                any(ln.startswith("node:") for ln in log_p.read_text(encoding="utf-8").splitlines())
            )

        with self.subTest(case="sigterm_forwarding"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            ruff_path = _install_ruff_shim(base / "bin")
            _build_synthetic_repo(
                repo,
                py_modules={"test_wait_a.py": _wait_module(), "test_wait_b.py": _wait_module()},
            )
            rc, combined, workers = self._interrupt_two_workers(
                ["bash", str(repo / "scripts" / "check.sh")],
                cwd=repo,
                env=_clean_env({"COORD_PYTHON_WORKERS": "2", "PATH": ruff_path}),
                mode="SIGTERM",
            )
            self.assertIn(rc, (128 + signal.SIGTERM, -signal.SIGTERM), combined)
            for _, runner_pid, _ in workers:
                with self.assertRaises(ProcessLookupError, msg=f"runner {runner_pid} still alive"):
                    os.kill(runner_pid, 0)

        for case, workers_env, override_node in (
            ("serial_sigterm_exits_promptly", None, False),
            ("post_runner_node_sigterm_exits_promptly", "2", True),
        ):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                repo = base / "repo"
                ruff_path = _install_ruff_shim(base / "bin")
                if override_node:
                    _build_synthetic_repo(repo)
                    _write(
                        repo / "tests" / "node" / "sample.test.mjs",
                        """
                        import test from "node:test";
                        import net from "node:net";
                        test("wait for term", () => new Promise((resolve) => {
                          setTimeout(resolve, 30000);
                          const port = Number(process.env.READY_PORT);
                          const s = net.createConnection(port, "127.0.0.1");
                          s.on("error", () => {});
                          s.on("connect", () => {
                            s.write(`${process.pid}\\n`);
                            s.end();
                          });
                        }));
                        """,
                    )
                else:
                    _build_synthetic_repo(
                        repo,
                        py_modules={
                            "test_wait.py": """
                            import os, socket, threading, unittest
                            class SerialWait(unittest.TestCase):
                                def test_wait(self):
                                    addr = ("127.0.0.1", int(os.environ["READY_PORT"]))
                                    with socket.create_connection(addr, timeout=5) as s:
                                        s.sendall(f"{os.getpid()}\\n".encode())
                                    threading.Event().wait(30)
                            """
                        },
                    )
                child_pid: int | None = None
                proc: subprocess.Popen[bytes] | None = None
                log_p = base / f"{case}.log"
                try:
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
                        srv.bind(("127.0.0.1", 0))
                        srv.listen(4)
                        env = _clean_env(
                            {
                                "COORD_PYTHON_WORKERS": workers_env,
                                "PATH": ruff_path,
                                "READY_PORT": str(srv.getsockname()[1]),
                            }
                        )
                        with log_p.open("wb") as log_fh:
                            proc = subprocess.Popen(
                                ["bash", str(repo / "scripts" / "check.sh")],
                                cwd=str(repo),
                                stdout=log_fh,
                                stderr=subprocess.STDOUT,
                                env=env,
                                start_new_session=(os.name == "posix"),
                            )
                        deadline = time.monotonic() + 10.0
                        while child_pid is None and time.monotonic() < deadline:
                            ready, _, _ = select.select([srv], [], [], 0.1)
                            if not ready:
                                if proc.poll() is not None:
                                    break
                                continue
                            conn, _ = srv.accept()
                            with conn, conn.makefile("r", encoding="utf-8") as reader:
                                line = reader.readline().strip()
                            if line.isdigit():
                                child_pid = int(line)
                        self.assertIsNotNone(child_pid, f"child did not start; rc={proc.poll()}")
                        proc.send_signal(signal.SIGTERM)
                        rc = proc.wait(timeout=3.0)
                    out = log_p.read_text(encoding="utf-8", errors="replace")
                    self.assertEqual(rc, -signal.SIGTERM, out)
                finally:
                    if proc is not None:
                        if os.name == "posix":
                            try:
                                os.killpg(proc.pid, signal.SIGKILL)
                            except (ProcessLookupError, PermissionError, OSError):
                                pass
                        if proc.poll() is None:
                            proc.kill()
                            proc.wait(timeout=5.0)
                    if child_pid is not None and child_pid != os.getpid():
                        try:
                            os.kill(child_pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass

    def test_ac1_docs_and_runner_header_present(self) -> None:
        self._require_runner()
        head = "\n".join(RUNNER.read_text(encoding="utf-8").splitlines()[:20])
        self.assertIn("Copyright 2026 Google LLC", head)
        self.assertIn("Licensed under the Apache License, Version 2.0", head)
        self.assertIn("COORD_PYTHON_WORKERS", CHECK_SH.read_text(encoding="utf-8"))
        self.assertIn("COORD_PYTHON_WORKERS", TDD_MD.read_text(encoding="utf-8"))

    def test_ac1_ac3_runner_rejects_invalid_args_and_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite = base / "suite"
            suite.mkdir()
            plain = _write(base / "plain.txt", "x\n")
            cases: list[tuple[str, list[str], dict[str, str | None] | None]] = [
                *(
                    (f"w={v}", ["--start-dir", str(suite), "--workers", v], None)
                    for v in ("0", "-1", "3", "abc", "2.0")
                ),
                *(
                    (
                        f"b={v}",
                        ["--start-dir", str(suite), "--workers", "2"],
                        {"COORD_GATE_MAX_WORKERS": v},
                    )
                    for v in ("0", "-2", "bad", " ")
                ),
                ("missing_dir", ["--start-dir", str(base / "missing"), "--workers", "2"], None),
                ("file_as_dir", ["--start-dir", str(plain), "--workers", "2"], None),
                *(
                    (f"t={v}", ["--start-dir", str(suite), "--workers", "2", "--timeout", v], None)
                    for v in ("0", "-1", "bad")
                ),
            ]
            for name, args, env_extra in cases:
                with self.subTest(case=name):
                    proc = self._run_runner(args, env_extra=env_extra)
                    self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                    self.assertTrue(proc.stderr.strip(), f"expected stderr error for {name}")

    def test_ac2_ac4_two_process_parity_outcomes_and_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite, rec = base / "suite", base / "worker-records.jsonl"
            out1, out2 = base / "ids-1.json", base / "ids-2.json"

            _write(
                suite / "test_m1.py",
                "import json, os, unittest\nfrom pathlib import Path\n"
                "class M1Tests(unittest.TestCase):\n"
                "    def test_pass_a(self):\n"
                + _env_record_body("RECORD_FILE", "test_m1")
                + "        self.assertEqual(4, 4)\n"
                '    @unittest.skip("method skip reason")\n'
                '    def test_skip_method(self): self.fail("skip")\n'
                "    @unittest.expectedFailure\n    def test_xfail(self): self.assertEqual(1, 2)\n",
            )
            _write(
                suite / "test_m2.py",
                "import json, os, unittest\nfrom pathlib import Path\n"
                "class M2Tests(unittest.TestCase):\n"
                "    def test_pass_b(self):\n"
                + _env_record_body("RECORD_FILE", "test_m2")
                + "        for i in range(2):\n"
                "            with self.subTest(i=i): self.assertEqual(i, i)\n"
                "    def test_pass_c(self):\n"
                + _env_record_body("RECORD_FILE", "test_m2")
                + "        self.assertTrue(True)\n"
                '@unittest.skip("class skip reason")\nclass M2SkippedClass(unittest.TestCase):\n'
                '    def test_in_skipped_class(self): self.fail("skip")\n',
            )
            _write(
                suite / "test_m3_skip.py",
                'import unittest\nraise unittest.SkipTest("module skip reason")\n',
            )

            p1 = self._run_runner(
                ["--start-dir", str(suite), "--workers", "1", "--test-ids-out", str(out1)]
            )
            self.assertEqual(p1.returncode, 0, p1.stdout + p1.stderr)
            p2 = self._run_runner(
                ["--start-dir", str(suite), "--workers", "2", "--test-ids-out", str(out2)],
                env_extra={"RECORD_FILE": str(rec)},
            )
            combined2 = p2.stdout + p2.stderr
            self.assertEqual(p2.returncode, 0, combined2)

            d1, d2 = json.loads(out1.read_text("utf-8")), json.loads(out2.read_text("utf-8"))
            expected_ids = {
                "test_m1.M1Tests.test_pass_a",
                "test_m1.M1Tests.test_skip_method",
                "test_m1.M1Tests.test_xfail",
                "test_m2.M2Tests.test_pass_b",
                "test_m2.M2Tests.test_pass_c",
                "test_m2.M2SkippedClass.test_in_skipped_class",
            }
            self.assertTrue(d1["ok"] and d2["ok"])
            self.assertEqual((d1["effective_workers"], d2["effective_workers"]), (1, 2))
            self.assertEqual(d1["discovered_ids"], d1["executed_ids"])
            for field in (
                "discovered_ids",
                "executed_ids",
                "outcomes",
                "skipped",
                "expected_failures",
            ):
                self.assertEqual(d1[field], d2[field], field)
            self.assertTrue(expected_ids.issubset(set(d2["discovered_ids"])))
            self.assertLessEqual(
                set(d2["discovered_ids"]) - expected_ids,
                {"unittest.loader.ModuleSkipped.test_m3_skip"},
            )
            self.assertEqual(
                (d2["missing_ids"], d2["duplicate_ids"], d2["unexpected_ids"]), ([], [], [])
            )
            self.assertEqual(d2["outcomes"]["test_m1.M1Tests.test_xfail"], "expected_failure")
            self.assertEqual(d2["outcomes"]["test_m1.M1Tests.test_skip_method"], "skipped")
            self.assertEqual(
                d2["outcomes"]["test_m2.M2SkippedClass.test_in_skipped_class"], "skipped"
            )
            for reason in ("method skip reason", "class skip reason", "module skip reason"):
                self.assertIn(reason, combined2)

            rows = [json.loads(ln) for ln in rec.read_text("utf-8").splitlines()]
            self.assertEqual((len(rows), sum(r["mod"] == "test_m2" for r in rows)), (3, 2))
            resolved_suite = suite.resolve()
            pids_by_mod: dict[str, set[int]] = {}
            tmpdirs: set[str] = set()
            for r in rows:
                pids_by_mod.setdefault(r["mod"], set()).add(r["pid"])
                self.assertEqual((r["tmpdir"], r["tmpdir"], r["bc"]), (r["temp"], r["tmp"], "1"))
                self.assertFalse(Path(r["tmpdir"]).resolve().is_relative_to(resolved_suite))
                self.assertFalse(Path(r["tmpdir"]).exists())
                tmpdirs.add(r["tmpdir"])
            self.assertEqual(
                (len(pids_by_mod["test_m1"]), len(pids_by_mod["test_m2"]), len(tmpdirs)), (1, 1, 2)
            )
            self.assertNotEqual(pids_by_mod["test_m1"], pids_by_mod["test_m2"])
            self.assertEqual(list(suite.rglob("__pycache__")), [])

    def test_ac2_setup_class_and_module_skiptest_parity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite, out1, out2 = base / "suite", base / "ids-1.json", base / "ids-2.json"
            _write(
                suite / "test_cls_skip.py",
                """
                import unittest
                class SkipCls(unittest.TestCase):
                    @classmethod
                    def setUpClass(cls):
                        raise unittest.SkipTest("setup-class skip reason")
                    def test_a(self):
                        self.fail("should skip")
                    def test_b(self):
                        self.fail("should skip")
                class KeepCls(unittest.TestCase):
                    def test_ok(self):
                        self.assertTrue(True)
                """,
            )
            _write(
                suite / "test_mod_skip.py",
                """
                import unittest
                def setUpModule():
                    raise unittest.SkipTest("setup-module skip reason")
                class ModCls(unittest.TestCase):
                    def test_m(self):
                        self.fail("should skip")
                """,
            )
            p1 = self._run_runner(
                ["--start-dir", str(suite), "--workers", "1", "--test-ids-out", str(out1)]
            )
            p2 = self._run_runner(
                ["--start-dir", str(suite), "--workers", "2", "--test-ids-out", str(out2)]
            )
            combined2 = p2.stdout + p2.stderr
            self.assertEqual(p1.returncode, 0, p1.stdout + p1.stderr)
            self.assertEqual(p2.returncode, 0, combined2)
            d1, d2 = json.loads(out1.read_text("utf-8")), json.loads(out2.read_text("utf-8"))
            self.assertTrue(d1["ok"] and d2["ok"])
            self.assertEqual(d2["missing_ids"], [])
            for field in ("discovered_ids", "executed_ids", "outcomes", "skipped"):
                self.assertEqual(d1[field], d2[field], field)
            for tid in (
                "test_cls_skip.SkipCls.test_a",
                "test_cls_skip.SkipCls.test_b",
                "test_mod_skip.ModCls.test_m",
            ):
                self.assertEqual(d2["outcomes"][tid], "skipped")
            self.assertEqual(d2["outcomes"]["test_cls_skip.KeepCls.test_ok"], "ok")
            self.assertIn("setup-class skip reason", combined2)
            self.assertIn("setup-module skip reason", combined2)

    def test_ac2_detects_missing_duplicate_and_unexpected_tests(self) -> None:
        dyn = """
        import os, unittest
        from pathlib import Path
        class DynTests(unittest.TestCase):
            def test_a(self): self.assertTrue(True)
            def test_b(self): self.assertTrue(True)
            def test_c(self): self.assertTrue(True)
        def load_tests(loader, tests, pattern):
            cf = Path(os.environ["COUNTER_FILE"])
            n = int(cf.read_text()) if cf.exists() else 0
            cf.write_text(str(n + 1))
            modes = {
                "missing": ["test_a"],
                "unexpected": ["test_a", "test_b", "test_c"],
                "duplicate": ["test_a", "test_a", "test_b"],
            }
            names = ["test_a", "test_b"] if n == 0 else modes[os.environ["MUTATION_MODE"]]
            return unittest.TestSuite([DynTests(name) for name in names])
        """
        for mode, field, target_id, kw in (
            ("missing", "missing_ids", "test_dynamic.DynTests.test_b", "missing"),
            ("duplicate", "duplicate_ids", "test_dynamic.DynTests.test_a", "duplicate"),
            ("unexpected", "unexpected_ids", "test_dynamic.DynTests.test_c", "unexpected"),
        ):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite, cf, out = base / "suite", base / "counter.txt", base / "out.json"
                _write(suite / "test_dynamic.py", dyn)
                _write(
                    suite / "test_other.py",
                    "import unittest\nclass O(unittest.TestCase):\n    def test_ok(self): pass\n",
                )
                proc = self._run_runner(
                    ["--start-dir", str(suite), "--workers", "2", "--test-ids-out", str(out)],
                    env_extra={"COUNTER_FILE": str(cf), "MUTATION_MODE": mode},
                )
                combined = proc.stdout + proc.stderr
                self.assertEqual(proc.returncode, 1, combined)
                self.assertEqual(cf.read_text("utf-8").strip(), "2")
                data = json.loads(out.read_text("utf-8"))
                self.assertFalse(data["ok"])
                self.assertIn(target_id, data[field])
                self.assertIn(target_id, combined)
                self.assertIn(kw, combined.lower())

    def test_ac2_reports_import_errors_failures_errors_subtests_and_hooks(self) -> None:
        rec_td = (
            'if p := os.environ.get("TMPDIRS_FILE"):\n'
            '    with Path(p).open("a", encoding="utf-8") as fh:\n'
            '        fh.write(os.environ["TMPDIR"] + "\\n")\n'
        )
        ok_sib = (
            "import os, unittest\nfrom pathlib import Path\n"
            "class Ok(unittest.TestCase):\n    def test_ok(self):\n"
            f"{textwrap.indent(rec_td, '        ')}"
        )
        cases: list[tuple[str, dict[str, str], list[str]]] = [
            (
                "import_error",
                {"test_broken_import.py": "import nonexistent_pkg_for_issue_280\n"},
                ["test_broken_import", "ModuleNotFoundError"],
            ),
            (
                "syntax_error",
                {"test_broken_syntax.py": "def broken(:\n    pass\n"},
                ["test_broken_syntax", "SyntaxError"],
            ),
            (
                "failure_and_error",
                {
                    "test_fail.py": (
                        "import os, unittest\nfrom pathlib import Path\n"
                        "class FailTests(unittest.TestCase):\n"
                        "    def test_assert(self):\n"
                        f"{textwrap.indent(rec_td, '        ')}"
                        "        self.assertEqual(1, 2)\n"
                        '    def test_exc(self): raise RuntimeError("boom-280")\n'
                    ),
                    "test_ok.py": ok_sib,
                },
                [
                    "test_fail.FailTests.test_assert",
                    "1 != 2",
                    "test_fail.FailTests.test_exc",
                    "boom-280",
                ],
            ),
            (
                "subtest_failure_and_error",
                {
                    "test_sub.py": (
                        "import unittest\nclass SubTests(unittest.TestCase):\n"
                        "    def test_sub(self):\n"
                        '        with self.subTest(k=1): self.assertEqual("a", "b")\n'
                        '        with self.subTest(k=2): raise RuntimeError("sub-boom-280")\n'
                    ),
                    "test_ok.py": ok_sib,
                },
                ["test_sub.SubTests.test_sub", "'a' != 'b'", "sub-boom-280"],
            ),
            (
                "setup_class_error",
                {
                    "test_sc.py": (
                        "import unittest\nclass S(unittest.TestCase):\n"
                        "    @classmethod\n"
                        '    def setUpClass(cls): raise RuntimeError("setup-class-boom")\n'
                        "    def test_x(self): pass\n"
                    ),
                    "test_ok.py": ok_sib,
                },
                ["setUpClass", "setup-class-boom"],
            ),
            (
                "teardown_class_error",
                {
                    "test_tc.py": (
                        "import unittest\nclass T(unittest.TestCase):\n"
                        "    @classmethod\n"
                        '    def tearDownClass(cls): raise RuntimeError("teardown-class-boom")\n'
                        "    def test_x(self): self.assertTrue(True)\n"
                    ),
                    "test_ok.py": ok_sib,
                },
                ["tearDownClass", "teardown-class-boom"],
            ),
            (
                "setup_module_error",
                {
                    "test_sm.py": (
                        "import unittest\n"
                        'def setUpModule(): raise RuntimeError("setup-module-boom")\n'
                        "class M(unittest.TestCase):\n    def test_x(self): pass\n"
                    ),
                    "test_ok.py": ok_sib,
                },
                ["setUpModule", "setup-module-boom"],
            ),
            (
                "teardown_module_error",
                {
                    "test_tm.py": (
                        "import unittest\n"
                        'def tearDownModule(): raise RuntimeError("teardown-module-boom")\n'
                        "class M(unittest.TestCase):\n"
                        "    def test_x(self): self.assertTrue(True)\n"
                    ),
                    "test_ok.py": ok_sib,
                },
                ["tearDownModule", "teardown-module-boom"],
            ),
            (
                "unexpected_success",
                {
                    "test_xpass.py": (
                        "import unittest\nclass XPassTests(unittest.TestCase):\n"
                        "    @unittest.expectedFailure\n"
                        "    def test_unexpected(self): self.assertEqual(1, 1)\n"
                    ),
                    "test_ok.py": ok_sib,
                },
                ["test_xpass.XPassTests.test_unexpected", "unexpected"],
            ),
        ]
        for name, files, snippets in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite, out, tdf = base / "suite", base / "out.json", base / "tmpdirs.txt"
                for fname, content in files.items():
                    _write(suite / fname, content)
                proc = self._run_runner(
                    ["--start-dir", str(suite), "--workers", "2", "--test-ids-out", str(out)],
                    env_extra={"TMPDIRS_FILE": str(tdf)} if name == "failure_and_error" else None,
                )
                combined = proc.stdout + proc.stderr
                self.assertEqual(proc.returncode, 1, combined)
                for snippet in snippets:
                    self.assertIn(snippet, combined, f"missing {snippet!r} for {name}")
                if name not in ("import_error", "syntax_error"):
                    data = json.loads(out.read_text("utf-8"))
                    self.assertFalse(data["ok"])
                    if name in ("teardown_class_error", "teardown_module_error"):
                        self.assertEqual(data["missing_ids"], [])
                    if name == "failure_and_error":
                        tds = [s.strip() for s in tdf.read_text("utf-8").splitlines() if s.strip()]
                        self.assertGreaterEqual(len(set(tds)), 2, tds)
                        for td in tds:
                            self.assertFalse(Path(td).exists(), f"leaked temp dir: {td}")
                    if name == "unexpected_success":
                        tid = "test_xpass.XPassTests.test_unexpected"
                        self.assertEqual(data["outcomes"][tid], "unexpected_success")
                        self.assertEqual(data["unexpected_successes"], [tid])

    def test_ac2_ac3_abnormal_worker_exit_fails_and_cleans_up(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite, tdf = base / "suite", base / "tmpdirs.txt"
            rec = (
                '        with Path(os.environ["TMPDIRS_FILE"]).open("a", encoding="utf-8") as fh:\n'
                '            fh.write(os.environ["TMPDIR"] + "\\n")\n'
            )
            _write(
                suite / "test_crash.py",
                "import os, unittest\nfrom pathlib import Path\n"
                "class C(unittest.TestCase):\n"
                f"    def test_boom(self):\n{rec}        os._exit(17)\n",
            )
            _write(
                suite / "test_ok.py",
                "import os, unittest\nfrom pathlib import Path\n"
                f"class O(unittest.TestCase):\n    def test_ok(self):\n{rec}",
            )
            proc = self._run_runner(
                ["--start-dir", str(suite), "--workers", "2"], env_extra={"TMPDIRS_FILE": str(tdf)}
            )
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("17", proc.stdout + proc.stderr)
            tds = [s.strip() for s in tdf.read_text("utf-8").splitlines() if s.strip()]
            self.assertGreaterEqual(len(tds), 1)
            for td in tds:
                self.assertFalse(Path(td).exists(), f"worker temp dir left behind: {td}")

    def test_ac3_respects_worker_budget_cap(self) -> None:
        self._require_runner()
        cases = (
            ("budget_1", ("test_one", "test_two"), {"COORD_GATE_MAX_WORKERS": "1"}, 1, 1, False),
            ("single_module", ("test_only",), {}, 1, 1, False),
            (
                "budget_4_no_clamp",
                ("test_one", "test_two"),
                {"COORD_GATE_MAX_WORKERS": "4"},
                2,
                2,
                False,
            ),
            ("cpu_count_1", ("test_one", "test_two"), {}, 1, 1, True),
        )
        for name, mods, env_extra, exp_w, exp_pids, clamp_cpu in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite, pids_f, out = base / "suite", base / "pids.txt", base / "out.json"
                for mod in mods:
                    cls, meth = (
                        ("OnlyTests", "test_one")
                        if mod == "test_only"
                        else ("BudgetTests", "test_pid")
                    )
                    _write(
                        suite / f"{mod}.py",
                        "import os, unittest\nfrom pathlib import Path\n"
                        f"class {cls}(unittest.TestCase):\n    def {meth}(self):\n"
                        '        p = Path(os.environ["PIDS_FILE"])\n'
                        '        with p.open("a", encoding="utf-8") as fh:\n'
                        '            fh.write(f"{os.getpid()}\\n")\n',
                    )
                args = ["--start-dir", str(suite), "--workers", "2", "--test-ids-out", str(out)]
                run_env = {**env_extra, "PIDS_FILE": str(pids_f)}
                if clamp_cpu:
                    wrapper = (
                        "import os, runpy, sys\nos.cpu_count = lambda: 1\n"
                        "if hasattr(os, 'sched_getaffinity'):\n"
                        "    os.sched_getaffinity = lambda pid=0: {0}\n"
                        "sys.argv = sys.argv[1:]\n"
                        "runpy.run_path(sys.argv[0], run_name='__main__')\n"
                    )
                    proc = subprocess.run(
                        [sys.executable, "-c", wrapper, str(RUNNER), *args],
                        capture_output=True,
                        text=True,
                        env=_clean_env(run_env),
                        timeout=30.0,
                        check=False,
                    )
                else:
                    proc = self._run_runner(args, env_extra=run_env)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                data = json.loads(out.read_text("utf-8"))
                self.assertEqual(data["effective_workers"], exp_w)
                self.assertEqual(data["discovered_ids"], data["executed_ids"])
                if name == "single_module":
                    self.assertEqual(data["discovered_ids"], ["test_only.OnlyTests.test_one"])
                pids = {s.strip() for s in pids_f.read_text("utf-8").splitlines() if s.strip()}
                self.assertEqual(len(pids), exp_pids, pids)

    def test_ac3_signal_and_timeout_cleanup_kills_workers_and_removes_tempdirs(self) -> None:
        self._require_runner()
        for mode in ("SIGTERM", "SIGINT", "timeout"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                suite = Path(tmp) / "suite"
                for name in ("test_wait_a", "test_wait_b"):
                    _write(suite / f"{name}.py", _wait_module())
                cmd = [sys.executable, str(RUNNER), "--start-dir", str(suite), "--workers", "2"]
                if mode == "timeout":
                    cmd.extend(["--timeout", "2.0"])
                rc, combined, _ = self._interrupt_two_workers(
                    cmd, cwd=None, env=_clean_env(), mode=mode
                )
                if mode == "SIGTERM":
                    self.assertIn(rc, (128 + signal.SIGTERM, -signal.SIGTERM), combined)
                elif mode == "SIGINT":
                    self.assertIn(rc, (128 + signal.SIGINT, -signal.SIGINT), combined)
                else:
                    self.assertEqual(rc, 1, combined)
                    self.assertIn("timed out", combined.lower())


if __name__ == "__main__":
    unittest.main()
