#!/usr/bin/env python3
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

"""Opt-in two-process unittest runner with exact test ID and outcome reconciliation.

Discovers test modules with the Python standard library `unittest` loader, partitions whole
modules across up to two isolated worker processes (each with its own temporary directory),
and verifies that the executed test IDs exactly match discovery with zero missing, duplicate,
or unexpected tests.

Exit codes:
  0       All discovered tests ran cleanly with exact ID parity.
  1       Discovery error, test failure/error/unexpected success, ID mismatch, timeout, or
          abnormal worker exit.
  2       Invalid CLI arguments, paths, or worker budget environment value.
  128+N   Interrupted by signal N (SIGINT or SIGTERM) after cleaning up workers and temp dirs.
"""

from __future__ import annotations

import argparse
import importlib
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback
import unittest
from collections import Counter
from pathlib import Path
from typing import Any

ALLOWED_WORKERS = frozenset({"1", "2"})
BUDGET_ENV_VAR = "COORD_GATE_MAX_WORKERS"


class _InterruptedBySignal(BaseException):
    """Raised from signal handlers to unwind into cleanup blocks."""

    def __init__(self, signum: int) -> None:
        super().__init__(f"interrupted by signal {signum}")
        self.signum = signum


def _iter_leaf_tests(suite: unittest.TestSuite | unittest.TestCase) -> list[unittest.TestCase]:
    """Flatten a unittest TestSuite into leaf TestCase objects in discovery order."""
    leaves: list[unittest.TestCase] = []
    if isinstance(suite, unittest.TestSuite):
        for item in suite:
            leaves.extend(_iter_leaf_tests(item))
    elif isinstance(suite, unittest.TestCase):
        leaves.append(suite)
    return leaves


def _is_failed_discovery_test(test: unittest.TestCase) -> bool:
    failed_cls = getattr(unittest.loader, "_FailedTest", None)
    if failed_cls is not None and isinstance(test, failed_cls):
        return True
    return type(test).__name__ in {"_FailedTest", "ModuleImportFailure", "LoadTestsFailure"}


def _is_module_skipped_test(test: unittest.TestCase) -> bool:
    skipped_cls = getattr(unittest.loader, "ModuleSkipped", None)
    if skipped_cls is not None and isinstance(test, skipped_cls):
        return True
    return type(test).__name__ == "ModuleSkipped"


def _extract_test_failure_detail(test: unittest.TestCase) -> str:
    """Run a synthetic _FailedTest to extract its formatted traceback."""
    res = unittest.TestResult()
    test.run(res)
    parts = [tb for _, tb in res.errors] + [tb for _, tb in res.failures]
    return "\n".join(parts).strip() or f"Failed to load {test.id()}"


def _extract_module_skip_reason(test: unittest.TestCase) -> str:
    """Run a synthetic ModuleSkipped test to extract its skip reason."""
    res = unittest.TestResult()
    test.run(res)
    if res.skipped:
        return str(res.skipped[0][1])
    return ""


class _DiscoveryLoader(unittest.TestLoader):
    """TestLoader that records the exact test IDs loaded from each module."""

    def __init__(self) -> None:
        super().__init__()
        self.module_tests: list[tuple[str, list[str]]] = []

    def loadTestsFromModule(
        self, module: Any, *args: Any, pattern: Any = None, **kwargs: Any
    ) -> unittest.TestSuite:
        suite = super().loadTestsFromModule(module, *args, pattern=pattern, **kwargs)
        ids = [test.id() for test in _iter_leaf_tests(suite) if not _is_failed_discovery_test(test)]
        if ids:
            self.module_tests.append((module.__name__, ids))
        return suite


def _run_discover_internal(
    start_dir: Path,
    pattern: str,
    top_level_dir: Path,
    manifest_out: Path,
) -> int:
    loader = _DiscoveryLoader()
    discovery_errors: list[dict[str, str]] = []
    discovered_ids: list[str] = []
    module_counts: dict[str, int] = {}

    try:
        suite = loader.discover(
            start_dir=str(start_dir),
            pattern=pattern,
            top_level_dir=str(top_level_dir),
        )
    except Exception:
        discovery_errors.append(
            {
                "id": str(start_dir),
                "detail": traceback.format_exc().strip(),
            }
        )
        payload = {
            "discovered_ids": [],
            "modules": [],
            "discovery_errors": discovery_errors,
        }
        manifest_out.write_text(json.dumps(payload, sort_keys=True), encoding="utf-8")
        return 0

    recorded_in_modules: Counter[str] = Counter()
    for mod_name, mod_ids in loader.module_tests:
        module_counts[mod_name] = module_counts.get(mod_name, 0) + len(mod_ids)
        recorded_in_modules.update(mod_ids)

    seen_error_details: set[str] = set()
    for test in _iter_leaf_tests(suite):
        if _is_failed_discovery_test(test):
            detail = _extract_test_failure_detail(test)
            seen_error_details.add(detail)
            discovery_errors.append({"id": test.id(), "detail": detail})
            continue
        tid = test.id()
        discovered_ids.append(tid)
        if _is_module_skipped_test(test):
            mod_name = getattr(test, "_testMethodName", "") or tid.rsplit(".", 1)[-1]
            module_counts[mod_name] = module_counts.get(mod_name, 0) + 1
            # Exercise reason extraction so discovery verifies ModuleSkipped is readable.
            _extract_module_skip_reason(test)
            continue
        if recorded_in_modules[tid] > 0:
            recorded_in_modules[tid] -= 1
        else:
            fallback_mod = test.__class__.__module__
            module_counts[fallback_mod] = module_counts.get(fallback_mod, 0) + 1

    for err_msg in loader.errors:
        text = str(err_msg).strip()
        if text and not any(
            text in existing or existing in text for existing in seen_error_details
        ):
            discovery_errors.append({"id": "unittest.loader", "detail": text})

    modules = [{"name": name, "count": count} for name, count in sorted(module_counts.items())]
    payload = {
        "discovered_ids": discovered_ids,
        "modules": modules,
        "discovery_errors": discovery_errors,
    }
    manifest_out.write_text(json.dumps(payload, sort_keys=True), encoding="utf-8")
    return 0


class _RecordingTestResult(unittest.TestResult):
    """TestResult capturing exact executed IDs, outcomes, subTest issues, and hook errors."""

    def __init__(self) -> None:
        super().__init__()
        self._active_outcome: dict[str, str] = {}
        self.executed_ids: list[str] = []
        self.outcomes: dict[str, str] = {}
        self.skipped_rows: list[list[str]] = []
        self.failure_ids: list[str] = []
        self.error_ids: list[str] = []
        self.expected_failure_ids: list[str] = []
        self.unexpected_success_ids: list[str] = []
        self.problem_details: list[dict[str, str]] = []
        self.status_lines: list[str] = []

    def startTest(self, test: unittest.TestCase) -> None:
        super().startTest(test)
        self._active_outcome[test.id()] = "ok"

    def addSuccess(self, test: unittest.TestCase) -> None:
        super().addSuccess(test)
        tid = test.id()
        if self._active_outcome.get(tid) == "ok":
            self._active_outcome[tid] = "ok"

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:
        super().addSkip(test, reason)
        tid = test.id()
        self._active_outcome[tid] = "skipped"
        self.skipped_rows.append([tid, str(reason)])

    def addExpectedFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addExpectedFailure(test, err)
        tid = test.id()
        self._active_outcome[tid] = "expected_failure"
        self.expected_failure_ids.append(tid)

    def addUnexpectedSuccess(self, test: unittest.TestCase) -> None:
        super().addUnexpectedSuccess(test)
        tid = test.id()
        self._active_outcome[tid] = "unexpected_success"
        self.unexpected_success_ids.append(tid)
        self.problem_details.append(
            {
                "id": tid,
                "kind": "UNEXPECTED SUCCESS",
                "detail": f"Test passed unexpectedly: {tid}",
            }
        )

    def addFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addFailure(test, err)
        tid = test.id()
        tb = self._exc_info_to_string(err, test).strip()
        if tid in self._active_outcome and self._active_outcome[tid] != "error":
            self._active_outcome[tid] = "failed"
        self.failure_ids.append(tid)
        self.problem_details.append({"id": tid, "kind": "FAIL", "detail": tb})

    def addError(self, test: Any, err: Any) -> None:
        super().addError(test, err)
        tid = test.id() if hasattr(test, "id") else str(test)
        tb = self._exc_info_to_string(err, test).strip()
        if isinstance(test, unittest.TestCase) and tid in self._active_outcome:
            self._active_outcome[tid] = "error"
        self.error_ids.append(tid)
        self.problem_details.append({"id": tid, "kind": "ERROR", "detail": tb})

    def addSubTest(self, test: unittest.TestCase, subtest: Any, err: Any) -> None:
        super().addSubTest(test, subtest, err)
        if err is None:
            return
        parent_id = test.id()
        sub_id = subtest.id() if hasattr(subtest, "id") else f"{parent_id} (subtest)"
        tb = self._exc_info_to_string(err, subtest).strip()
        is_failure = issubclass(err[0], test.failureException)
        if is_failure:
            if self._active_outcome.get(parent_id) != "error":
                self._active_outcome[parent_id] = "failed"
            self.failure_ids.append(sub_id)
            self.problem_details.append({"id": sub_id, "kind": "FAIL", "detail": tb})
        else:
            self._active_outcome[parent_id] = "error"
            self.error_ids.append(sub_id)
            self.problem_details.append({"id": sub_id, "kind": "ERROR", "detail": tb})

    def stopTest(self, test: unittest.TestCase) -> None:
        super().stopTest(test)
        tid = test.id()
        outcome = self._active_outcome.pop(tid, "ok")
        self.executed_ids.append(tid)
        self.outcomes[tid] = outcome
        self.status_lines.append(f"{tid} ... {outcome}")


def _run_worker_internal(job_path: Path, report_out: Path) -> int:
    job = json.loads(job_path.read_text(encoding="utf-8"))
    top_level_dir = str(job["top_level_dir"])
    pattern = str(job["pattern"])
    modules: list[str] = list(job["modules"])

    if top_level_dir not in sys.path:
        sys.path.insert(0, top_level_dir)

    loader = unittest.TestLoader()
    loader._top_level_dir = top_level_dir
    worker_suite = unittest.TestSuite()
    result = _RecordingTestResult()
    load_errors: list[dict[str, str]] = []

    for mod_name in modules:
        try:
            module = importlib.import_module(mod_name)
        except unittest.SkipTest as exc:
            tid = f"unittest.loader.ModuleSkipped.{mod_name}"
            reason = str(exc)
            result.executed_ids.append(tid)
            result.outcomes[tid] = "skipped"
            result.skipped_rows.append([tid, reason])
            result.status_lines.append(f"{tid} ... skipped {reason!r}")
            continue
        except Exception:
            load_errors.append({"id": mod_name, "detail": traceback.format_exc().strip()})
            continue

        try:
            mod_suite = loader.loadTestsFromModule(module, pattern=pattern)
        except unittest.SkipTest as exc:
            tid = f"unittest.loader.ModuleSkipped.{mod_name}"
            reason = str(exc)
            result.executed_ids.append(tid)
            result.outcomes[tid] = "skipped"
            result.skipped_rows.append([tid, reason])
            result.status_lines.append(f"{tid} ... skipped {reason!r}")
            continue
        except Exception:
            load_errors.append({"id": mod_name, "detail": traceback.format_exc().strip()})
            continue

        for leaf in _iter_leaf_tests(mod_suite):
            if _is_failed_discovery_test(leaf):
                load_errors.append({"id": leaf.id(), "detail": _extract_test_failure_detail(leaf)})
        worker_suite.addTest(mod_suite)

    for err_msg in loader.errors:
        text = str(err_msg).strip()
        if text:
            load_errors.append({"id": "unittest.loader", "detail": text})

    worker_suite.run(result)

    report = {
        "executed_ids": result.executed_ids,
        "outcomes": result.outcomes,
        "skipped": result.skipped_rows,
        "failures": result.failure_ids,
        "errors": result.error_ids,
        "expected_failures": result.expected_failure_ids,
        "unexpected_successes": result.unexpected_success_ids,
        "problem_details": result.problem_details,
        "load_errors": load_errors,
        "status_lines": result.status_lines,
    }
    tmp_out = report_out.with_suffix(".tmp")
    tmp_out.write_text(json.dumps(report, sort_keys=True), encoding="utf-8")
    tmp_out.replace(report_out)
    return 0


def _available_cpus() -> int:
    counts: list[int] = []
    if hasattr(os, "sched_getaffinity"):
        try:
            affinity = len(os.sched_getaffinity(0))
            if affinity > 0:
                counts.append(affinity)
        except OSError:
            pass
    cpu_cnt = os.cpu_count()
    if cpu_cnt is not None and cpu_cnt > 0:
        counts.append(cpu_cnt)
    return min(counts) if counts else 1


def _parse_workers_arg(raw: str) -> int:
    if raw not in ALLOWED_WORKERS:
        raise ValueError(f"invalid --workers={raw!r} (expected 1 or 2)")
    return int(raw)


def _parse_budget_env() -> int | None:
    raw = os.environ.get(BUDGET_ENV_VAR)
    if raw is None or raw == "":
        return None
    if not raw.isascii() or not raw.isdigit() or int(raw) < 1:
        raise ValueError(f"invalid {BUDGET_ENV_VAR}={raw!r} (expected a positive integer)")
    return int(raw)


def _parse_timeout_arg(raw: str | None) -> float | None:
    if raw is None:
        return None
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"invalid --timeout={raw!r} (expected a positive number)") from exc
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"invalid --timeout={raw!r} (expected a positive number)")
    return value


def _partition_modules(modules: list[dict[str, Any]], worker_count: int) -> list[list[str]]:
    """Deterministically partition whole modules across up to worker_count buckets."""
    if not modules:
        return []
    count = max(1, min(worker_count, len(modules)))
    buckets: list[list[str]] = [[] for _ in range(count)]
    totals = [0] * count
    ordered = sorted(modules, key=lambda item: (-int(item["count"]), str(item["name"])))
    for item in ordered:
        idx = min(range(count), key=lambda i: (totals[i], i))
        buckets[idx].append(str(item["name"]))
        totals[idx] += int(item["count"])
    return [sorted(bucket) for bucket in buckets if bucket]


def _kill_process_group(proc: subprocess.Popen[Any], sig: int) -> None:
    if proc.poll() is not None:
        return
    if os.name == "posix":
        try:
            os.killpg(proc.pid, sig)
            return
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        if sig == signal.SIGKILL:
            proc.kill()
        else:
            proc.terminate()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _terminate_processes(procs: list[subprocess.Popen[Any]], grace_seconds: float = 2.0) -> None:
    alive = [proc for proc in procs if proc.poll() is None]
    if not alive:
        return
    for proc in alive:
        _kill_process_group(proc, signal.SIGTERM)
    deadline = time.monotonic() + grace_seconds
    for proc in alive:
        if proc.poll() is not None:
            continue
        remaining = max(0.0, deadline - time.monotonic())
        try:
            proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            pass
    for proc in alive:
        if proc.poll() is None:
            _kill_process_group(proc, signal.SIGKILL)
    for proc in alive:
        if proc.poll() is None:
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                pass


def _child_env(tmpdir: Path) -> dict[str, str]:
    env = dict(os.environ)
    tmp_str = str(tmpdir)
    env["TMPDIR"] = tmp_str
    env["TEMP"] = tmp_str
    env["TMP"] = tmp_str
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def _spawn_subprocess(
    cmd: list[str],
    *,
    env: dict[str, str],
    log_path: Path,
) -> subprocess.Popen[bytes]:
    with log_path.open("wb") as log_fh:
        return subprocess.Popen(
            cmd,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=(os.name == "posix"),
        )


def _wait_for_processes(
    procs: list[subprocess.Popen[bytes]],
    deadline: float | None,
) -> bool:
    """Wait until all processes exit or deadline expires. Return True if timed out."""
    while True:
        running = [proc for proc in procs if proc.poll() is None]
        if not running:
            return False
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return True
            slice_s = min(0.1, remaining)
        else:
            slice_s = 0.1
        try:
            running[0].wait(timeout=slice_s)
        except subprocess.TimeoutExpired:
            continue


def _write_ids_out(path: Path | None, payload: dict[str, Any]) -> None:
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _run_coordinator(
    *,
    start_dir: Path,
    pattern: str,
    top_level_dir: Path,
    requested_workers: int,
    env_budget: int | None,
    timeout_seconds: float | None,
    test_ids_out: Path | None,
) -> int:
    started = time.monotonic()
    deadline = started + timeout_seconds if timeout_seconds is not None else None
    cpu_budget = _available_cpus()
    budget = cpu_budget if env_budget is None else min(cpu_budget, env_budget)
    planned_workers = max(1, min(requested_workers, budget))

    script_path = str(Path(__file__).resolve())
    run_tmp = Path(tempfile.mkdtemp(prefix="sc-pytests-"))
    meta_dir = run_tmp / "meta"
    meta_dir.mkdir(parents=True, exist_ok=True)

    active_procs: list[subprocess.Popen[bytes]] = []
    prev_sigint = signal.getsignal(signal.SIGINT)
    prev_sigterm = signal.getsignal(signal.SIGTERM)

    def _on_signal(signum: int, _frame: Any) -> None:
        raise _InterruptedBySignal(signum)

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    try:
        discover_tmp = run_tmp / "discovery"
        discover_tmp.mkdir(parents=True, exist_ok=True)
        manifest_path = meta_dir / "discover.json"
        discover_log = meta_dir / "discover.log"
        discover_cmd = [
            sys.executable,
            script_path,
            "--_internal-discover",
            str(manifest_path),
            "--start-dir",
            str(start_dir),
            "--pattern",
            pattern,
            "--top-level-dir",
            str(top_level_dir),
        ]
        disc_proc = _spawn_subprocess(
            discover_cmd,
            env=_child_env(discover_tmp),
            log_path=discover_log,
        )
        active_procs.append(disc_proc)
        if _wait_for_processes([disc_proc], deadline):
            _terminate_processes(active_procs)
            print(
                f"run_python_tests: discovery timed out after {timeout_seconds}s",
                file=sys.stderr,
            )
            _write_ids_out(
                test_ids_out,
                {
                    "ok": False,
                    "requested_workers": requested_workers,
                    "effective_workers": planned_workers,
                    "discovered_ids": [],
                    "executed_ids": [],
                    "outcomes": {},
                    "skipped": [],
                    "failures": [],
                    "errors": ["discovery timed out"],
                    "expected_failures": [],
                    "unexpected_successes": [],
                    "missing_ids": [],
                    "duplicate_ids": [],
                    "unexpected_ids": [],
                    "worker_exit_codes": [],
                },
            )
            return 1

        if disc_proc.returncode != 0 or not manifest_path.is_file():
            log_text = discover_log.read_text(encoding="utf-8", errors="replace").strip()
            print(
                f"run_python_tests: discovery exited abnormally (code {disc_proc.returncode})",
                file=sys.stderr,
            )
            if log_text:
                print(log_text, file=sys.stderr)
            return 1

        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        discovered_ids: list[str] = list(manifest["discovered_ids"])
        discovery_errors: list[dict[str, str]] = list(manifest["discovery_errors"])
        modules: list[dict[str, Any]] = list(manifest["modules"])

        if discovery_errors:
            for item in discovery_errors:
                print("=" * 70, file=sys.stderr)
                print(f"DISCOVERY ERROR: {item['id']}", file=sys.stderr)
                print("-" * 70, file=sys.stderr)
                print(item["detail"], file=sys.stderr)
            _write_ids_out(
                test_ids_out,
                {
                    "ok": False,
                    "requested_workers": requested_workers,
                    "effective_workers": planned_workers,
                    "discovered_ids": sorted(discovered_ids),
                    "executed_ids": [],
                    "outcomes": {},
                    "skipped": [],
                    "failures": [],
                    "errors": sorted(item["id"] for item in discovery_errors),
                    "expected_failures": [],
                    "unexpected_successes": [],
                    "missing_ids": sorted(discovered_ids),
                    "duplicate_ids": [],
                    "unexpected_ids": [],
                    "worker_exit_codes": [],
                },
            )
            return 1

        buckets = _partition_modules(modules, planned_workers)
        effective_workers = max(1, len(buckets))
        if effective_workers < requested_workers:
            print(
                f"run_python_tests: running with {effective_workers} worker(s) "
                f"(requested={requested_workers}, budget={budget}, modules={len(modules)})"
            )

        worker_procs: list[subprocess.Popen[bytes]] = []
        report_paths: list[Path] = []
        log_paths: list[Path] = []

        for idx, bucket_modules in enumerate(buckets):
            worker_tmp = run_tmp / f"worker-{idx}"
            worker_tmp.mkdir(parents=True, exist_ok=True)
            job_path = meta_dir / f"job-{idx}.json"
            report_path = meta_dir / f"report-{idx}.json"
            log_path = meta_dir / f"worker-{idx}.log"
            job_path.write_text(
                json.dumps(
                    {
                        "start_dir": str(start_dir),
                        "top_level_dir": str(top_level_dir),
                        "pattern": pattern,
                        "modules": bucket_modules,
                    },
                    sort_keys=True,
                ),
                encoding="utf-8",
            )
            cmd = [
                sys.executable,
                script_path,
                "--_internal-worker",
                str(job_path),
                str(report_path),
            ]
            proc = _spawn_subprocess(cmd, env=_child_env(worker_tmp), log_path=log_path)
            worker_procs.append(proc)
            active_procs.append(proc)
            report_paths.append(report_path)
            log_paths.append(log_path)

        timed_out = _wait_for_processes(worker_procs, deadline)
        if timed_out:
            _terminate_processes(active_procs)

        worker_exit_codes = [
            int(proc.returncode) if proc.returncode is not None else -1 for proc in worker_procs
        ]

        executed_ids: list[str] = []
        outcomes: dict[str, str] = {}
        skipped_rows: list[list[str]] = []
        failures: list[str] = []
        errors: list[str] = []
        expected_failures: list[str] = []
        unexpected_successes: list[str] = []
        problem_details: list[dict[str, str]] = []
        load_errors: list[dict[str, str]] = []
        abnormal_workers: list[tuple[int, int]] = []
        missing_reports: list[int] = []

        for idx, (rc, report_path, log_path) in enumerate(
            zip(worker_exit_codes, report_paths, log_paths, strict=True)
        ):
            if rc != 0:
                abnormal_workers.append((idx, rc))
            if not report_path.is_file():
                missing_reports.append(idx)
                log_text = log_path.read_text(encoding="utf-8", errors="replace").strip()
                if log_text:
                    print(f"--- worker {idx} output ---", file=sys.stderr)
                    print(log_text, file=sys.stderr)
                continue
            report = json.loads(report_path.read_text(encoding="utf-8"))
            for line in report.get("status_lines", []):
                print(line)
            executed_ids.extend(report.get("executed_ids", []))
            outcomes.update(report.get("outcomes", {}))
            skipped_rows.extend(report.get("skipped", []))
            failures.extend(report.get("failures", []))
            errors.extend(report.get("errors", []))
            expected_failures.extend(report.get("expected_failures", []))
            unexpected_successes.extend(report.get("unexpected_successes", []))
            problem_details.extend(report.get("problem_details", []))
            load_errors.extend(report.get("load_errors", []))

        disc_counts = Counter(discovered_ids)
        exec_counts = Counter(executed_ids)
        missing_ids = sorted(tid for tid, cnt in disc_counts.items() if exec_counts[tid] < cnt)
        duplicate_ids = sorted(tid for tid, cnt in exec_counts.items() if cnt > 1)
        unexpected_ids = sorted(tid for tid in exec_counts if tid not in disc_counts)

        if skipped_rows:
            print("\nSkipped tests:")
            for tid, reason in sorted(skipped_rows):
                print(f"  SKIP {tid}: {reason}")

        for item in load_errors:
            print("=" * 70, file=sys.stderr)
            print(f"LOAD ERROR: {item['id']}", file=sys.stderr)
            print("-" * 70, file=sys.stderr)
            print(item["detail"], file=sys.stderr)

        for item in problem_details:
            print("=" * 70, file=sys.stderr)
            print(f"{item['kind']}: {item['id']}", file=sys.stderr)
            print("-" * 70, file=sys.stderr)
            print(item["detail"], file=sys.stderr)

        if timed_out:
            print(
                f"run_python_tests: worker run timed out after {timeout_seconds}s",
                file=sys.stderr,
            )
        if abnormal_workers:
            for idx, rc in abnormal_workers:
                print(
                    f"run_python_tests: worker {idx} exited abnormally with exit code {rc}",
                    file=sys.stderr,
                )
        if missing_reports and not abnormal_workers:
            print(
                f"run_python_tests: missing worker report(s) for worker(s) {missing_reports}",
                file=sys.stderr,
            )
        if missing_ids:
            print(
                f"run_python_tests: missing {len(missing_ids)} discovered test(s):",
                file=sys.stderr,
            )
            for tid in missing_ids:
                print(f"  MISSING: {tid}", file=sys.stderr)
        if duplicate_ids:
            print(
                f"run_python_tests: duplicate execution of {len(duplicate_ids)} test(s):",
                file=sys.stderr,
            )
            for tid in duplicate_ids:
                print(f"  DUPLICATE ({exec_counts[tid]}x): {tid}", file=sys.stderr)
        if unexpected_ids:
            print(
                f"run_python_tests: unexpected {len(unexpected_ids)} test(s) not in discovery:",
                file=sys.stderr,
            )
            for tid in unexpected_ids:
                print(f"  UNEXPECTED: {tid}", file=sys.stderr)

        ok = not (
            timed_out
            or abnormal_workers
            or missing_reports
            or load_errors
            or failures
            or errors
            or unexpected_successes
            or missing_ids
            or duplicate_ids
            or unexpected_ids
        )

        payload = {
            "ok": ok,
            "requested_workers": requested_workers,
            "effective_workers": effective_workers,
            "discovered_ids": sorted(discovered_ids),
            "executed_ids": sorted(executed_ids),
            "outcomes": dict(sorted(outcomes.items())),
            "skipped": sorted(skipped_rows),
            "failures": sorted(failures),
            "errors": sorted(errors),
            "expected_failures": sorted(expected_failures),
            "unexpected_successes": sorted(unexpected_successes),
            "missing_ids": missing_ids,
            "duplicate_ids": duplicate_ids,
            "unexpected_ids": unexpected_ids,
            "worker_exit_codes": worker_exit_codes,
        }
        _write_ids_out(test_ids_out, payload)

        elapsed = time.monotonic() - started
        print("-" * 70)
        print(
            f"Ran {len(executed_ids)} tests across {effective_workers} worker(s) in {elapsed:.3f}s"
        )
        if ok:
            extras: list[str] = []
            if skipped_rows:
                extras.append(f"skipped={len(skipped_rows)}")
            if expected_failures:
                extras.append(f"expected failures={len(expected_failures)}")
            suffix = f" ({', '.join(extras)})" if extras else ""
            print(f"OK{suffix}")
            return 0
        print("FAILED", file=sys.stderr)
        return 1
    except _InterruptedBySignal as exc:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        _terminate_processes(active_procs)
        print(
            f"run_python_tests: interrupted by signal {exc.signum}; "
            "cleaned up workers and temp dirs",
            file=sys.stderr,
        )
        return 128 + exc.signum
    finally:
        _terminate_processes(active_procs)
        signal.signal(signal.SIGINT, prev_sigint)
        signal.signal(signal.SIGTERM, prev_sigterm)
        shutil.rmtree(run_tmp, ignore_errors=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run Python unittest modules across up to two isolated worker processes."
    )
    parser.add_argument("--start-dir", default="tests/python", help="Directory to discover tests.")
    parser.add_argument("--pattern", default="test_*.py", help="Filename pattern for discovery.")
    parser.add_argument(
        "--top-level-dir",
        default=None,
        help="Optional top-level project directory for unittest discovery.",
    )
    parser.add_argument(
        "--workers",
        default="2",
        help="Worker process count: 1 or 2.",
    )
    parser.add_argument(
        "--timeout",
        default=None,
        help="Optional overall timeout in seconds (positive number).",
    )
    parser.add_argument(
        "--test-ids-out",
        default=None,
        help="Optional path outside the checkout to write JSON test IDs and outcomes.",
    )
    parser.add_argument("--_internal-discover", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--_internal-worker", nargs=2, default=None, help=argparse.SUPPRESS)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args._internal_worker is not None:
        job_path, report_path = args._internal_worker
        return _run_worker_internal(Path(job_path), Path(report_path))

    if args._internal_discover is not None:
        start_dir = Path(args.start_dir).resolve()
        top_level_dir = (
            Path(args.top_level_dir).resolve() if args.top_level_dir is not None else start_dir
        )
        return _run_discover_internal(
            start_dir=start_dir,
            pattern=args.pattern,
            top_level_dir=top_level_dir,
            manifest_out=Path(args._internal_discover),
        )

    try:
        requested_workers = _parse_workers_arg(str(args.workers))
        env_budget = _parse_budget_env()
        timeout_seconds = _parse_timeout_arg(args.timeout)
    except ValueError as exc:
        print(f"run_python_tests: {exc}", file=sys.stderr)
        return 2

    start_dir = Path(args.start_dir)
    if not start_dir.is_dir():
        print(
            f"run_python_tests: --start-dir does not exist or is not a directory: {start_dir}",
            file=sys.stderr,
        )
        return 2
    start_dir = start_dir.resolve()

    if args.top_level_dir is not None:
        top_dir = Path(args.top_level_dir)
        if not top_dir.is_dir():
            print(
                f"run_python_tests: --top-level-dir is not an existing directory: {top_dir}",
                file=sys.stderr,
            )
            return 2
        top_level_dir = top_dir.resolve()
    else:
        top_level_dir = start_dir

    test_ids_out = Path(args.test_ids_out) if args.test_ids_out is not None else None
    return _run_coordinator(
        start_dir=start_dir,
        pattern=str(args.pattern),
        top_level_dir=top_level_dir,
        requested_workers=requested_workers,
        env_budget=env_budget,
        timeout_seconds=timeout_seconds,
        test_ids_out=test_ids_out,
    )


if __name__ == "__main__":
    raise SystemExit(main())
