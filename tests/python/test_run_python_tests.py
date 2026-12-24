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
import time
import unittest
from pathlib import Path

from _support import REPO_ROOT

CHECK_SH = REPO_ROOT / "scripts" / "check.sh"
CHECKOUT_GUARD = REPO_ROOT / "scripts" / "checkout_guard.py"
RUNNER = REPO_ROOT / "scripts" / "run_python_tests.py"
TDD_MD = REPO_ROOT / "docs" / "TDD.md"
PYPROJECT = REPO_ROOT / "pyproject.toml"


def _write_text(path: Path, text: str, executable: bool = False) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if executable:
        path.chmod(0o755)
    return path


def _clean_env(extra: dict[str, str | None] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    env.pop("COORD_PYTHON_WORKERS", None)
    env.pop("COORD_GATE_MAX_WORKERS", None)
    env.pop("PYTHONDONTWRITEBYTECODE", None)
    if extra:
        for key, value in extra.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
    return env


def _install_ruff_shim(bin_dir: Path) -> str:
    """Create a tiny ruff shim recording invocations to CHECK_LOG_PATH and return PATH."""
    _write_text(
        bin_dir / "ruff",
        (
            "#!/bin/sh\n"
            'if [ -n "${CHECK_LOG_PATH:-}" ]; then\n'
            '  printf \'stage:ruff:%s\\n\' "$*" >> "${CHECK_LOG_PATH}"\n'
            "fi\n"
            "exit 0\n"
        ),
        executable=True,
    )
    return f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"


def _build_synthetic_repo(repo_dir: Path) -> None:
    """Create a tiny self-contained repo copy for exercising the real scripts/check.sh."""
    (repo_dir / "scripts").mkdir(parents=True, exist_ok=True)
    shutil.copy2(CHECK_SH, repo_dir / "scripts" / "check.sh")
    (repo_dir / "scripts" / "check.sh").chmod(0o755)
    shutil.copy2(CHECKOUT_GUARD, repo_dir / "scripts" / "checkout_guard.py")
    if RUNNER.is_file():
        shutil.copy2(RUNNER, repo_dir / "scripts" / "run_python_tests.py")
    shutil.copy2(PYPROJECT, repo_dir / "pyproject.toml")

    _write_text(
        repo_dir / "scripts" / "oss_hygiene.py",
        (
            "from __future__ import annotations\n"
            "\n"
            "import os\n"
            "from pathlib import Path\n"
            "\n"
            'log_path = os.environ.get("CHECK_LOG_PATH", "")\n'
            "if log_path:\n"
            '    with Path(log_path).open("a", encoding="utf-8") as fh:\n'
            '        fh.write("stage:oss_hygiene\\n")\n'
        ),
    )
    _write_text(repo_dir / "skills" / "placeholder.py", 'VALUE = "ok"\n')

    for mod_name, cls_name in (("test_alpha", "AlphaTests"), ("test_beta", "BetaTests")):
        _write_text(
            repo_dir / "tests" / "python" / f"{mod_name}.py",
            (
                "from __future__ import annotations\n"
                "\n"
                "import json\n"
                "import os\n"
                "import unittest\n"
                "from pathlib import Path\n"
                "\n"
                "\n"
                f"class {cls_name}(unittest.TestCase):\n"
                "    def test_records_worker_env(self) -> None:\n"
                '        log_path = os.environ.get("CHECK_LOG_PATH", "")\n'
                "        if log_path:\n"
                "            entry = {\n"
                '                "kind": "python",\n'
                '                "id": self.id(),\n'
                '                "pid": os.getpid(),\n'
                '                "tmpdir": os.environ.get("TMPDIR", ""),\n'
                '                "temp": os.environ.get("TEMP", ""),\n'
                '                "tmp": os.environ.get("TMP", ""),\n'
                '                "bytecode": os.environ.get("PYTHONDONTWRITEBYTECODE", ""),\n'
                "            }\n"
                '            with Path(log_path).open("a", encoding="utf-8") as fh:\n'
                '                fh.write("py:" + json.dumps(entry, sort_keys=True) + "\\n")\n'
                "        self.assertTrue(True)\n"
            ),
        )

    for rel in (
        "sidecars/board/main.mjs",
        "sidecars/board/demo_fixtures.mjs",
        "sidecars/board/lib/sample.mjs",
        "sidecars/board/ui/sample.js",
        "sidecars/board/app.js",
    ):
        _write_text(
            repo_dir / rel,
            "export const ok = true;\n" if rel.endswith(".mjs") else "const ok = true;\n",
        )

    node_test = (
        'import test from "node:test";\n'
        'import assert from "node:assert/strict";\n'
        'import fs from "node:fs";\n'
        "\n"
        'test("records tz", () => {\n'
        "  const logPath = process.env.CHECK_LOG_PATH;\n"
        "  if (logPath) {\n"
        '    fs.appendFileSync(logPath, `node:${process.env.TZ || ""}\\n`, "utf8");\n'
        "  }\n"
        "  assert.equal(1 + 1, 2);\n"
        "});\n"
    )
    _write_text(repo_dir / "tests" / "node" / "sample.test.mjs", node_test)
    _write_text(repo_dir / "tests" / "test_board_sidecar.mjs", node_test)


class RunPythonTestsSuite(unittest.TestCase):
    def _require_runner(self) -> None:
        self.assertTrue(RUNNER.is_file(), f"Missing runner script: {RUNNER}")

    def _run_runner(
        self,
        args: list[str],
        *,
        env_extra: dict[str, str | None] | None = None,
        timeout: float = 30.0,
    ) -> subprocess.CompletedProcess[str]:
        self._require_runner()
        return subprocess.run(
            [sys.executable, str(RUNNER), *args],
            capture_output=True,
            text=True,
            env=_clean_env(env_extra),
            timeout=timeout,
            check=False,
        )

    def test_ac1_check_sh_rejects_invalid_python_workers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            _build_synthetic_repo(repo)
            ruff_path = _install_ruff_shim(base / "bin")
            for idx, bad_value in enumerate(
                ("0", "-1", "3", "abc", "2.0", " ", " 2 ", "1 ", "true")
            ):
                with self.subTest(value=bad_value):
                    log_path = base / f"invalid-{idx}.log"
                    proc = subprocess.run(
                        ["bash", str(repo / "scripts" / "check.sh")],
                        cwd=str(repo),
                        capture_output=True,
                        text=True,
                        env=_clean_env(
                            {
                                "COORD_PYTHON_WORKERS": bad_value,
                                "CHECK_LOG_PATH": str(log_path),
                                "PATH": ruff_path,
                            }
                        ),
                        timeout=30.0,
                        check=False,
                    )
                    self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                    self.assertIn("COORD_PYTHON_WORKERS", proc.stderr)
                    self.assertIn(bad_value, proc.stderr)
                    self.assertFalse(
                        log_path.exists(),
                        "check.sh must reject invalid COORD_PYTHON_WORKERS before running stages",
                    )

    def test_ac1_ac4_check_sh_runs_identical_stages_in_serial_and_two_process_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            _build_synthetic_repo(repo)
            ruff_path = _install_ruff_shim(base / "bin")
            resolved_repo = repo.resolve()
            seen_test_ids: dict[str, list[str]] = {}
            for label, env_val in (
                ("unset", None),
                ("empty", ""),
                ("one", "1"),
                ("two", "2"),
            ):
                with self.subTest(mode=label):
                    log_path = base / f"check-{label}.log"
                    proc = subprocess.run(
                        ["bash", str(repo / "scripts" / "check.sh")],
                        cwd=str(repo),
                        capture_output=True,
                        text=True,
                        env=_clean_env(
                            {
                                "COORD_PYTHON_WORKERS": env_val,
                                "CHECK_LOG_PATH": str(log_path),
                                "PATH": ruff_path,
                            }
                        ),
                        timeout=30.0,
                        check=False,
                    )
                    combined = proc.stdout + proc.stderr
                    self.assertEqual(proc.returncode, 0, combined)
                    self.assertIn("checkout_guard: OK", combined)
                    lines = log_path.read_text(encoding="utf-8").splitlines()
                    self.assertIn("stage:oss_hygiene", lines)
                    self.assertIn(
                        "stage:ruff:format --no-cache --check skills/ scripts/ tests/",
                        lines,
                    )
                    self.assertIn(
                        "stage:ruff:check --no-cache skills/ scripts/ tests/",
                        lines,
                    )
                    node_tzs = sorted(
                        line.split(":", 1)[1] for line in lines if line.startswith("node:")
                    )
                    self.assertEqual(
                        node_tzs,
                        sorted(
                            [
                                "UTC",
                                "UTC",
                                "America/Los_Angeles",
                                "America/Los_Angeles",
                                "Asia/Tokyo",
                                "Asia/Tokyo",
                            ]
                        ),
                    )
                    py_rows = [json.loads(line[3:]) for line in lines if line.startswith("py:")]
                    ids = sorted(row["id"] for row in py_rows)
                    self.assertEqual(
                        ids,
                        [
                            "test_alpha.AlphaTests.test_records_worker_env",
                            "test_beta.BetaTests.test_records_worker_env",
                        ],
                    )
                    seen_test_ids[label] = ids
                    pids = {row["pid"] for row in py_rows}
                    self.assertTrue(all(row["bytecode"] == "1" for row in py_rows))
                    if label == "two":
                        self.assertEqual(len(pids), 2, py_rows)
                        tmpdirs = {row["tmpdir"] for row in py_rows}
                        self.assertEqual(len(tmpdirs), 2, py_rows)
                        for row in py_rows:
                            self.assertTrue(row["tmpdir"])
                            self.assertEqual(row["tmpdir"], row["temp"])
                            self.assertEqual(row["tmpdir"], row["tmp"])
                            self.assertFalse(
                                Path(row["tmpdir"]).resolve().is_relative_to(resolved_repo)
                            )
                            self.assertFalse(
                                Path(row["tmpdir"]).exists(),
                                f"worker TMPDIR was not cleaned up: {row['tmpdir']}",
                            )
                    else:
                        self.assertEqual(len(pids), 1, py_rows)
            self.assertEqual(seen_test_ids["unset"], seen_test_ids["two"])
            self.assertEqual(seen_test_ids["empty"], seen_test_ids["two"])
            self.assertEqual(seen_test_ids["one"], seen_test_ids["two"])

    def test_ac1_docs_and_runner_header_present(self) -> None:
        self._require_runner()
        runner_head = "\n".join(RUNNER.read_text(encoding="utf-8").splitlines()[:20])
        self.assertIn("Copyright 2026 Google LLC", runner_head)
        self.assertIn("Licensed under the Apache License, Version 2.0", runner_head)
        check_text = CHECK_SH.read_text(encoding="utf-8")
        tdd_text = TDD_MD.read_text(encoding="utf-8")
        self.assertIn("COORD_PYTHON_WORKERS", check_text)
        self.assertIn("COORD_PYTHON_WORKERS", tdd_text)

    def test_ac1_ac3_runner_rejects_invalid_args_and_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            suite_dir.mkdir()
            not_a_dir = _write_text(base / "plain.txt", "x\n")
            missing_dir = base / "does-not-exist"

            cases: list[tuple[str, list[str], dict[str, str | None] | None]] = [
                ("workers=0", ["--start-dir", str(suite_dir), "--workers", "0"], None),
                ("workers=-1", ["--start-dir", str(suite_dir), "--workers", "-1"], None),
                ("workers=3", ["--start-dir", str(suite_dir), "--workers", "3"], None),
                ("workers=abc", ["--start-dir", str(suite_dir), "--workers", "abc"], None),
                ("workers=2.0", ["--start-dir", str(suite_dir), "--workers", "2.0"], None),
                (
                    "budget=0",
                    ["--start-dir", str(suite_dir), "--workers", "2"],
                    {"COORD_GATE_MAX_WORKERS": "0"},
                ),
                (
                    "budget=-2",
                    ["--start-dir", str(suite_dir), "--workers", "2"],
                    {"COORD_GATE_MAX_WORKERS": "-2"},
                ),
                (
                    "budget=bad",
                    ["--start-dir", str(suite_dir), "--workers", "2"],
                    {"COORD_GATE_MAX_WORKERS": "bad"},
                ),
                (
                    "budget=space",
                    ["--start-dir", str(suite_dir), "--workers", "2"],
                    {"COORD_GATE_MAX_WORKERS": " "},
                ),
                ("missing_dir", ["--start-dir", str(missing_dir), "--workers", "2"], None),
                ("file_as_dir", ["--start-dir", str(not_a_dir), "--workers", "2"], None),
                (
                    "timeout=0",
                    ["--start-dir", str(suite_dir), "--workers", "2", "--timeout", "0"],
                    None,
                ),
                (
                    "timeout=-1",
                    ["--start-dir", str(suite_dir), "--workers", "2", "--timeout", "-1"],
                    None,
                ),
                (
                    "timeout=bad",
                    ["--start-dir", str(suite_dir), "--workers", "2", "--timeout", "bad"],
                    None,
                ),
            ]
            for name, args, env_extra in cases:
                with self.subTest(case=name):
                    proc = self._run_runner(args, env_extra=env_extra)
                    self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                    self.assertTrue(proc.stderr.strip(), f"expected error on stderr for {name}")

    def test_ac2_ac4_two_process_parity_outcomes_and_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            record_file = base / "worker-records.jsonl"
            out1 = base / "ids-1.json"
            out2 = base / "ids-2.json"

            _write_text(
                suite_dir / "test_m1.py",
                (
                    "import json, os, unittest\n"
                    "from pathlib import Path\n"
                    "class M1Tests(unittest.TestCase):\n"
                    "    def test_pass_a(self):\n"
                    '        p = os.environ.get("RECORD_FILE")\n'
                    "        if p:\n"
                    '            with Path(p).open("a", encoding="utf-8") as fh:\n'
                    "                fh.write(\n"
                    "                    json.dumps(\n"
                    "                        {\n"
                    '                            "mod": "test_m1",\n'
                    '                            "pid": os.getpid(),\n'
                    '                            "tmpdir": os.environ["TMPDIR"],\n'
                    '                            "temp": os.environ["TEMP"],\n'
                    '                            "tmp": os.environ["TMP"],\n'
                    '                            "bc": os.environ.get(\n'
                    '                                "PYTHONDONTWRITEBYTECODE", ""\n'
                    "                            ),\n"
                    "                        }\n"
                    '                    ) + "\\n"\n'
                    "                )\n"
                    "        self.assertEqual(2 + 2, 4)\n"
                    '    @unittest.skip("method skip reason")\n'
                    "    def test_skip_method(self):\n"
                    "        self.fail('should skip')\n"
                    "    @unittest.expectedFailure\n"
                    "    def test_xfail(self):\n"
                    "        self.assertEqual(1, 2)\n"
                ),
            )
            _write_text(
                suite_dir / "test_m2.py",
                (
                    "import json, os, unittest\n"
                    "from pathlib import Path\n"
                    "class M2Tests(unittest.TestCase):\n"
                    "    def test_pass_b(self):\n"
                    '        p = os.environ.get("RECORD_FILE")\n'
                    "        if p:\n"
                    '            with Path(p).open("a", encoding="utf-8") as fh:\n'
                    "                fh.write(\n"
                    "                    json.dumps(\n"
                    "                        {\n"
                    '                            "mod": "test_m2",\n'
                    '                            "pid": os.getpid(),\n'
                    '                            "tmpdir": os.environ["TMPDIR"],\n'
                    '                            "temp": os.environ["TEMP"],\n'
                    '                            "tmp": os.environ["TMP"],\n'
                    '                            "bc": os.environ.get(\n'
                    '                                "PYTHONDONTWRITEBYTECODE", ""\n'
                    "                            ),\n"
                    "                        }\n"
                    '                    ) + "\\n"\n'
                    "                )\n"
                    "        for i in range(2):\n"
                    "            with self.subTest(i=i):\n"
                    "                self.assertEqual(i, i)\n"
                    "    def test_pass_c(self):\n"
                    '        p = os.environ.get("RECORD_FILE")\n'
                    "        if p:\n"
                    '            with Path(p).open("a", encoding="utf-8") as fh:\n'
                    "                fh.write(\n"
                    "                    json.dumps(\n"
                    "                        {\n"
                    '                            "mod": "test_m2",\n'
                    '                            "pid": os.getpid(),\n'
                    '                            "tmpdir": os.environ["TMPDIR"],\n'
                    '                            "temp": os.environ["TEMP"],\n'
                    '                            "tmp": os.environ["TMP"],\n'
                    '                            "bc": os.environ.get(\n'
                    '                                "PYTHONDONTWRITEBYTECODE", ""\n'
                    "                            ),\n"
                    "                        }\n"
                    '                    ) + "\\n"\n'
                    "                )\n"
                    "        self.assertTrue(True)\n"
                    '@unittest.skip("class skip reason")\n'
                    "class M2SkippedClass(unittest.TestCase):\n"
                    "    def test_in_skipped_class(self):\n"
                    "        self.fail('should skip')\n"
                ),
            )
            _write_text(
                suite_dir / "test_m3_skip.py",
                'import unittest\nraise unittest.SkipTest("module skip reason")\n',
            )

            p1 = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "1", "--test-ids-out", str(out1)]
            )
            self.assertEqual(p1.returncode, 0, p1.stdout + p1.stderr)

            p2 = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "2", "--test-ids-out", str(out2)],
                env_extra={"RECORD_FILE": str(record_file)},
            )
            combined2 = p2.stdout + p2.stderr
            self.assertEqual(p2.returncode, 0, combined2)

            d1 = json.loads(out1.read_text(encoding="utf-8"))
            d2 = json.loads(out2.read_text(encoding="utf-8"))
            expected_case_ids = {
                "test_m1.M1Tests.test_pass_a",
                "test_m1.M1Tests.test_skip_method",
                "test_m1.M1Tests.test_xfail",
                "test_m2.M2Tests.test_pass_b",
                "test_m2.M2Tests.test_pass_c",
                "test_m2.M2SkippedClass.test_in_skipped_class",
            }
            self.assertTrue(d1["ok"])
            self.assertTrue(d2["ok"])
            self.assertEqual(d1["effective_workers"], 1)
            self.assertEqual(d2["effective_workers"], 2)
            self.assertEqual(d1["discovered_ids"], d1["executed_ids"])
            self.assertEqual(d1["discovered_ids"], d2["discovered_ids"])
            self.assertEqual(d1["executed_ids"], d2["executed_ids"])
            discovered_set = set(d2["discovered_ids"])
            self.assertTrue(expected_case_ids.issubset(discovered_set), discovered_set)
            self.assertLessEqual(
                discovered_set - expected_case_ids,
                {"unittest.loader.ModuleSkipped.test_m3_skip"},
            )
            self.assertEqual(d1["outcomes"], d2["outcomes"])
            self.assertEqual(d1["skipped"], d2["skipped"])
            self.assertEqual(d1["expected_failures"], d2["expected_failures"])
            self.assertEqual(d2["missing_ids"], [])
            self.assertEqual(d2["duplicate_ids"], [])
            self.assertEqual(d2["unexpected_ids"], [])
            self.assertEqual(d2["outcomes"]["test_m1.M1Tests.test_xfail"], "expected_failure")
            self.assertEqual(d2["outcomes"]["test_m1.M1Tests.test_skip_method"], "skipped")
            self.assertEqual(
                d2["outcomes"]["test_m2.M2SkippedClass.test_in_skipped_class"], "skipped"
            )
            for reason in ("method skip reason", "class skip reason", "module skip reason"):
                self.assertIn(reason, combined2)

            rows = [
                json.loads(line) for line in record_file.read_text(encoding="utf-8").splitlines()
            ]
            self.assertEqual(len(rows), 3, rows)
            self.assertEqual(sum(1 for row in rows if row["mod"] == "test_m2"), 2, rows)
            resolved_suite = suite_dir.resolve()
            pids_by_mod: dict[str, set[int]] = {}
            tmpdirs: set[str] = set()
            for row in rows:
                pids_by_mod.setdefault(row["mod"], set()).add(row["pid"])
                self.assertEqual(row["tmpdir"], row["temp"])
                self.assertEqual(row["tmpdir"], row["tmp"])
                self.assertEqual(row["bc"], "1")
                self.assertFalse(Path(row["tmpdir"]).resolve().is_relative_to(resolved_suite))
                self.assertFalse(Path(row["tmpdir"]).exists())
                tmpdirs.add(row["tmpdir"])
            self.assertEqual(len(pids_by_mod["test_m1"]), 1)
            self.assertEqual(len(pids_by_mod["test_m2"]), 1)
            self.assertNotEqual(pids_by_mod["test_m1"], pids_by_mod["test_m2"])
            self.assertEqual(len(tmpdirs), 2)
            self.assertEqual(list(suite_dir.rglob("__pycache__")), [])

    def test_ac2_detects_missing_duplicate_and_unexpected_tests(self) -> None:
        for mode in ("missing", "duplicate", "unexpected"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite_dir = base / "suite"
                counter_file = base / "counter.txt"
                out_file = base / "out.json"
                _write_text(
                    suite_dir / "test_dynamic.py",
                    (
                        "import os, unittest\n"
                        "from pathlib import Path\n"
                        "class DynTests(unittest.TestCase):\n"
                        "    def test_a(self): self.assertTrue(True)\n"
                        "    def test_b(self): self.assertTrue(True)\n"
                        "    def test_c(self): self.assertTrue(True)\n"
                        "def load_tests(loader, tests, pattern):\n"
                        '    cf = Path(os.environ["COUNTER_FILE"])\n'
                        "    count = int(cf.read_text()) if cf.exists() else 0\n"
                        "    cf.write_text(str(count + 1))\n"
                        "    if count == 0:\n"
                        "        return unittest.TestSuite(\n"
                        '            [DynTests("test_a"), DynTests("test_b")]\n'
                        "        )\n"
                        '    if os.environ["MUTATION_MODE"] == "missing":\n'
                        '        return unittest.TestSuite([DynTests("test_a")])\n'
                        '    if os.environ["MUTATION_MODE"] == "unexpected":\n'
                        "        return unittest.TestSuite(\n"
                        '            [DynTests("test_a"), DynTests("test_b"), DynTests("test_c")]\n'
                        "        )\n"
                        "    return unittest.TestSuite(\n"
                        '        [DynTests("test_a"), DynTests("test_a"), DynTests("test_b")]\n'
                        "    )\n"
                    ),
                )
                _write_text(
                    suite_dir / "test_other.py",
                    (
                        "import unittest\n"
                        "class OtherTests(unittest.TestCase):\n"
                        "    def test_ok(self):\n"
                        "        pass\n"
                    ),
                )
                proc = self._run_runner(
                    [
                        "--start-dir",
                        str(suite_dir),
                        "--workers",
                        "2",
                        "--test-ids-out",
                        str(out_file),
                    ],
                    env_extra={"COUNTER_FILE": str(counter_file), "MUTATION_MODE": mode},
                )
                combined = proc.stdout + proc.stderr
                self.assertEqual(proc.returncode, 1, combined)
                self.assertEqual(counter_file.read_text(encoding="utf-8").strip(), "2")
                data = json.loads(out_file.read_text(encoding="utf-8"))
                self.assertFalse(data["ok"])
                if mode == "missing":
                    self.assertIn("test_dynamic.DynTests.test_b", data["missing_ids"])
                    self.assertIn("test_dynamic.DynTests.test_b", combined)
                    self.assertIn("missing", combined.lower())
                elif mode == "duplicate":
                    self.assertIn("test_dynamic.DynTests.test_a", data["duplicate_ids"])
                    self.assertIn("test_dynamic.DynTests.test_a", combined)
                    self.assertIn("duplicate", combined.lower())
                else:
                    self.assertIn("test_dynamic.DynTests.test_c", data["unexpected_ids"])
                    self.assertIn("test_dynamic.DynTests.test_c", combined)
                    self.assertIn("unexpected", combined.lower())

    def test_ac2_reports_import_errors_failures_errors_subtests_and_hooks(self) -> None:
        ok_sibling = (
            "import os, unittest\n"
            "from pathlib import Path\n"
            "class OkTests(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            '        out = os.environ.get("TMPDIRS_FILE")\n'
            "        if out:\n"
            '            with Path(out).open("a", encoding="utf-8") as fh:\n'
            '                fh.write(os.environ["TMPDIR"] + "\\n")\n'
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
                        "import os, unittest\n"
                        "from pathlib import Path\n"
                        "class FailTests(unittest.TestCase):\n"
                        "    def test_assert(self):\n"
                        '        out = os.environ.get("TMPDIRS_FILE")\n'
                        "        if out:\n"
                        '            with Path(out).open("a", encoding="utf-8") as fh:\n'
                        '                fh.write(os.environ["TMPDIR"] + "\\n")\n'
                        "        self.assertEqual(1, 2)\n"
                        '    def test_exc(self): raise RuntimeError("boom-280")\n'
                    ),
                    "test_ok.py": ok_sibling,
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
                        "import unittest\n"
                        "class SubTests(unittest.TestCase):\n"
                        "    def test_sub(self):\n"
                        "        with self.subTest(k=1):\n"
                        "            self.assertEqual('a', 'b')\n"
                        "        with self.subTest(k=2):\n"
                        '            raise RuntimeError("sub-boom-280")\n'
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["test_sub.SubTests.test_sub", "'a' != 'b'", "sub-boom-280"],
            ),
            (
                "setup_class_error",
                {
                    "test_setup_cls.py": (
                        "import unittest\n"
                        "class BadSetup(unittest.TestCase):\n"
                        "    @classmethod\n"
                        '    def setUpClass(cls): raise RuntimeError("setup-class-boom")\n'
                        "    def test_never_runs(self): pass\n"
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["setUpClass", "setup-class-boom"],
            ),
            (
                "teardown_class_error",
                {
                    "test_teardown_cls.py": (
                        "import unittest\n"
                        "class BadTeardown(unittest.TestCase):\n"
                        "    @classmethod\n"
                        '    def tearDownClass(cls): raise RuntimeError("teardown-class-boom")\n'
                        "    def test_passes(self): self.assertTrue(True)\n"
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["tearDownClass", "teardown-class-boom"],
            ),
            (
                "setup_module_error",
                {
                    "test_setup_mod.py": (
                        "import unittest\n"
                        'def setUpModule(): raise RuntimeError("setup-module-boom")\n'
                        "class ModTests(unittest.TestCase):\n"
                        "    def test_never_runs(self): pass\n"
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["setUpModule", "setup-module-boom"],
            ),
            (
                "teardown_module_error",
                {
                    "test_teardown_mod.py": (
                        "import unittest\n"
                        'def tearDownModule(): raise RuntimeError("teardown-module-boom")\n'
                        "class ModTests(unittest.TestCase):\n"
                        "    def test_passes(self): self.assertTrue(True)\n"
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["tearDownModule", "teardown-module-boom"],
            ),
            (
                "unexpected_success",
                {
                    "test_xpass.py": (
                        "import unittest\n"
                        "class XPassTests(unittest.TestCase):\n"
                        "    @unittest.expectedFailure\n"
                        "    def test_unexpected(self): self.assertEqual(1, 1)\n"
                    ),
                    "test_ok.py": ok_sibling,
                },
                ["test_xpass.XPassTests.test_unexpected", "unexpected"],
            ),
        ]
        for name, files, expected_snippets in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite_dir = base / "suite"
                out_file = base / "out.json"
                tmpdirs_file = base / "tmpdirs.txt"
                for fname, content in files.items():
                    _write_text(suite_dir / fname, content)
                env_extra = (
                    {"TMPDIRS_FILE": str(tmpdirs_file)} if name == "failure_and_error" else None
                )
                proc = self._run_runner(
                    [
                        "--start-dir",
                        str(suite_dir),
                        "--workers",
                        "2",
                        "--test-ids-out",
                        str(out_file),
                    ],
                    env_extra=env_extra,
                )
                combined = proc.stdout + proc.stderr
                self.assertEqual(proc.returncode, 1, combined)
                for snippet in expected_snippets:
                    self.assertIn(snippet, combined, f"missing {snippet!r} in output for {name}")
                if name not in ("import_error", "syntax_error"):
                    data = json.loads(out_file.read_text(encoding="utf-8"))
                    self.assertFalse(data["ok"])
                    if name in ("teardown_class_error", "teardown_module_error"):
                        self.assertEqual(data["missing_ids"], [])
                    if name == "failure_and_error":
                        recorded = [
                            line.strip()
                            for line in tmpdirs_file.read_text(encoding="utf-8").splitlines()
                            if line.strip()
                        ]
                        self.assertGreaterEqual(len(set(recorded)), 2, recorded)
                        for td in recorded:
                            self.assertFalse(Path(td).exists(), f"worker temp dir leaked: {td}")
                    if name == "unexpected_success":
                        self.assertEqual(
                            data["outcomes"]["test_xpass.XPassTests.test_unexpected"],
                            "unexpected_success",
                        )
                        self.assertEqual(
                            data["unexpected_successes"],
                            ["test_xpass.XPassTests.test_unexpected"],
                        )

    def test_ac2_ac3_abnormal_worker_exit_fails_and_cleans_up(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            tmpdirs_file = base / "tmpdirs.txt"
            _write_text(
                suite_dir / "test_crash.py",
                (
                    "import os, unittest\n"
                    "from pathlib import Path\n"
                    "class CrashTests(unittest.TestCase):\n"
                    "    def test_boom(self):\n"
                    '        out = Path(os.environ["TMPDIRS_FILE"])\n'
                    '        with out.open("a", encoding="utf-8") as fh:\n'
                    '            fh.write(os.environ["TMPDIR"] + "\\n")\n'
                    "        os._exit(17)\n"
                ),
            )
            _write_text(
                suite_dir / "test_ok.py",
                (
                    "import os, unittest\n"
                    "from pathlib import Path\n"
                    "class OkTests(unittest.TestCase):\n"
                    "    def test_ok(self):\n"
                    '        out = Path(os.environ["TMPDIRS_FILE"])\n'
                    '        with out.open("a", encoding="utf-8") as fh:\n'
                    '            fh.write(os.environ["TMPDIR"] + "\\n")\n'
                ),
            )
            proc = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "2"],
                env_extra={"TMPDIRS_FILE": str(tmpdirs_file)},
            )
            combined = proc.stdout + proc.stderr
            self.assertEqual(proc.returncode, 1, combined)
            self.assertIn("17", combined)
            recorded = [
                line.strip()
                for line in tmpdirs_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            self.assertGreaterEqual(len(recorded), 1)
            for td in recorded:
                self.assertFalse(Path(td).exists(), f"worker temp dir left behind: {td}")

    def test_ac3_respects_worker_budget_cap(self) -> None:
        self._require_runner()
        mod_template = (
            "import os, unittest\n"
            "from pathlib import Path\n"
            "class {cls}(unittest.TestCase):\n"
            "    def {method}(self):\n"
            '        out = Path(os.environ["PIDS_FILE"])\n'
            '        with out.open("a", encoding="utf-8") as fh:\n'
            '            fh.write(f"{{os.getpid()}}\\n")\n'
        )

        with self.subTest(case="budget_1"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            pids_file = base / "pids.txt"
            out_file = base / "out.json"
            for name in ("test_one", "test_two"):
                _write_text(
                    suite_dir / f"{name}.py",
                    mod_template.format(cls="BudgetTests", method="test_pid"),
                )
            proc = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "2", "--test-ids-out", str(out_file)],
                env_extra={"COORD_GATE_MAX_WORKERS": "1", "PIDS_FILE": str(pids_file)},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            data = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(data["effective_workers"], 1)
            self.assertEqual(data["discovered_ids"], data["executed_ids"])
            pids = {
                line.strip()
                for line in pids_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            self.assertEqual(len(pids), 1, pids)

        with self.subTest(case="single_module"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            pids_file = base / "pids.txt"
            out_file = base / "out.json"
            _write_text(
                suite_dir / "test_only.py",
                mod_template.format(cls="OnlyTests", method="test_one"),
            )
            proc = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "2", "--test-ids-out", str(out_file)],
                env_extra={"PIDS_FILE": str(pids_file)},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            data = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(data["effective_workers"], 1)
            self.assertEqual(data["discovered_ids"], ["test_only.OnlyTests.test_one"])
            self.assertEqual(data["executed_ids"], ["test_only.OnlyTests.test_one"])
            pids = {
                line.strip()
                for line in pids_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            self.assertEqual(len(pids), 1, pids)

        with self.subTest(case="budget_4_no_clamp"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            pids_file = base / "pids.txt"
            out_file = base / "out.json"
            for name in ("test_one", "test_two"):
                _write_text(
                    suite_dir / f"{name}.py",
                    mod_template.format(cls="BudgetTests", method="test_pid"),
                )
            proc = self._run_runner(
                ["--start-dir", str(suite_dir), "--workers", "2", "--test-ids-out", str(out_file)],
                env_extra={"COORD_GATE_MAX_WORKERS": "4", "PIDS_FILE": str(pids_file)},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            data = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(data["effective_workers"], 2)
            self.assertEqual(data["discovered_ids"], data["executed_ids"])
            pids = {
                line.strip()
                for line in pids_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            self.assertEqual(len(pids), 2, pids)

        with self.subTest(case="cpu_count_1"), tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            suite_dir = base / "suite"
            pids_file = base / "pids.txt"
            out_file = base / "out.json"
            for name in ("test_one", "test_two"):
                _write_text(
                    suite_dir / f"{name}.py",
                    mod_template.format(cls="CpuTests", method="test_pid"),
                )
            wrapper = (
                "import os, runpy, sys\n"
                "os.cpu_count = lambda: 1\n"
                "if hasattr(os, 'sched_getaffinity'):\n"
                "    os.sched_getaffinity = lambda pid=0: {0}\n"
                "sys.argv = sys.argv[1:]\n"
                "runpy.run_path(sys.argv[0], run_name='__main__')\n"
            )
            proc = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    wrapper,
                    str(RUNNER),
                    "--start-dir",
                    str(suite_dir),
                    "--workers",
                    "2",
                    "--test-ids-out",
                    str(out_file),
                ],
                capture_output=True,
                text=True,
                env=_clean_env({"PIDS_FILE": str(pids_file)}),
                timeout=30.0,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            data = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(data["effective_workers"], 1)
            self.assertEqual(data["discovered_ids"], data["executed_ids"])
            pids = {
                line.strip()
                for line in pids_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            self.assertEqual(len(pids), 1, pids)

    def test_ac3_signal_and_timeout_cleanup_kills_workers_and_removes_tempdirs(self) -> None:
        self._require_runner()
        for mode in ("SIGTERM", "SIGINT", "timeout"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                suite_dir = base / "suite"
                for name in ("test_wait_a", "test_wait_b"):
                    _write_text(
                        suite_dir / f"{name}.py",
                        (
                            "import os, socket, threading, unittest\n"
                            "class WaitTests(unittest.TestCase):\n"
                            "    def test_wait(self):\n"
                            '        port = int(os.environ["READY_PORT"])\n'
                            '        addr = ("127.0.0.1", port)\n'
                            "        with socket.create_connection(addr, timeout=5) as sock:\n"
                            "            msg = f\"{os.getpid()}\\t{os.environ['TMPDIR']}\\n\"\n"
                            "            sock.sendall(msg.encode())\n"
                            "        threading.Event().wait(30)\n"
                        ),
                    )
                workers: list[tuple[int, str]] = []
                proc: subprocess.Popen[str] | None = None
                try:
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
                        srv.bind(("127.0.0.1", 0))
                        srv.listen(4)
                        port = srv.getsockname()[1]
                        cmd = [
                            sys.executable,
                            str(RUNNER),
                            "--start-dir",
                            str(suite_dir),
                            "--workers",
                            "2",
                        ]
                        if mode == "timeout":
                            cmd.extend(["--timeout", "2.0"])
                        proc = subprocess.Popen(
                            cmd,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            text=True,
                            env=_clean_env({"READY_PORT": str(port)}),
                        )
                        deadline = time.monotonic() + 10.0
                        while len(workers) < 2 and time.monotonic() < deadline:
                            ready, _, _ = select.select([srv], [], [], 0.1)
                            if not ready:
                                if proc.poll() is not None:
                                    break
                                continue
                            conn, _ = srv.accept()
                            with conn:
                                with conn.makefile("r", encoding="utf-8") as reader:
                                    payload = reader.readline().strip()
                            if "\t" in payload:
                                pid_s, tmpdir = payload.split("\t", 1)
                                workers.append((int(pid_s), tmpdir))
                        self.assertEqual(
                            len(workers),
                            2,
                            f"expected 2 workers for {mode}; got {workers}; rc={proc.poll()}",
                        )
                        if mode == "SIGTERM":
                            proc.send_signal(signal.SIGTERM)
                        elif mode == "SIGINT":
                            proc.send_signal(signal.SIGINT)
                        out, err = proc.communicate(timeout=10.0)

                    combined = out + err
                    if mode == "SIGTERM":
                        self.assertIn(
                            proc.returncode, (128 + signal.SIGTERM, -signal.SIGTERM), combined
                        )
                    elif mode == "SIGINT":
                        self.assertIn(
                            proc.returncode, (128 + signal.SIGINT, -signal.SIGINT), combined
                        )
                    else:
                        self.assertEqual(proc.returncode, 1, combined)
                        self.assertIn("timed out", combined.lower())

                    for pid, tmpdir in workers:
                        with self.assertRaises(
                            ProcessLookupError,
                            msg=f"worker pid {pid} still alive after {mode}",
                        ):
                            os.kill(pid, 0)
                        self.assertFalse(
                            Path(tmpdir).exists(),
                            f"worker TMPDIR {tmpdir} not removed after {mode}",
                        )
                finally:
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                        proc.communicate(timeout=5.0)
                    for pid, tmpdir in workers:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass
                        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
