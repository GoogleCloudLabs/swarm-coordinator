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

Discovers test modules with the Python stdlib `unittest` loader, partitions whole modules
across up to two isolated worker processes (each with its own temporary directory), and
fails on missing, duplicate, unexpected, errored, or failed tests, or abnormal worker exit.

Exit codes: 0 pass, 1 failure/mismatch/timeout/worker crash, 2 invalid args/env, 128+N signal.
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
import unittest.util
from collections import Counter
from pathlib import Path
from typing import Any

ALLOWED_WORKERS = frozenset({"1", "2"})
BUDGET_ENV_VAR = "COORD_GATE_MAX_WORKERS"
LIST_FIELDS = (
    "executed_ids",
    "skipped",
    "failures",
    "errors",
    "expected_failures",
    "unexpected_successes",
    "problem_details",
    "load_errors",
)
_FAILED_NAMES = frozenset({"_FailedTest", "ModuleImportFailure", "LoadTestsFailure"})


class _Interrupted(BaseException):
    def __init__(self, signum: int) -> None:
        super().__init__(f"interrupted by signal {signum}")
        self.signum = signum


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, data: Any, *, indent: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=indent, sort_keys=True) + ("\n" if indent else "")
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _iter_leaves(suite: unittest.TestSuite | unittest.TestCase) -> list[unittest.TestCase]:
    if isinstance(suite, unittest.TestCase):
        return [suite]
    out: list[unittest.TestCase] = []
    if isinstance(suite, unittest.TestSuite):
        for item in suite:
            out.extend(_iter_leaves(item))
    return out


def _obj_id(obj: Any) -> str:
    return obj.id() if hasattr(obj, "id") else str(obj)


def _is_failed_load(test: unittest.TestCase) -> bool:
    cls = getattr(unittest.loader, "_FailedTest", None)
    return (cls is not None and isinstance(test, cls)) or type(test).__name__ in _FAILED_NAMES


def _is_module_skipped(test: unittest.TestCase) -> bool:
    cls = getattr(unittest.loader, "ModuleSkipped", None)
    return (cls is not None and isinstance(test, cls)) or type(test).__name__ == "ModuleSkipped"


def _failed_detail(test: unittest.TestCase) -> str:
    res = unittest.TestResult()
    test.run(res)
    return "\n".join(tb for _, tb in res.errors + res.failures).strip() or f"Failed: {test.id()}"


class _DiscoveryLoader(unittest.TestLoader):
    def __init__(self) -> None:
        super().__init__()
        self.module_tests: list[tuple[str, list[str]]] = []

    def loadTestsFromModule(
        self, module: Any, *args: Any, pattern: Any = None, **kwargs: Any
    ) -> unittest.TestSuite:
        suite = super().loadTestsFromModule(module, *args, pattern=pattern, **kwargs)
        ids = [t.id() for t in _iter_leaves(suite) if not _is_failed_load(t)]
        if ids:
            self.module_tests.append((module.__name__, ids))
        return suite


def _run_discover(start_dir: Path, pattern: str, top_dir: Path, out: Path) -> int:
    loader = _DiscoveryLoader()
    disc_errors: list[dict[str, str]] = []
    discovered: list[str] = []
    mod_counts: dict[str, int] = {}
    try:
        suite = loader.discover(str(start_dir), pattern=pattern, top_level_dir=str(top_dir))
    except Exception:
        err = [{"id": str(start_dir), "detail": traceback.format_exc().strip()}]
        _write_json(out, {"discovered_ids": [], "modules": [], "discovery_errors": err})
        return 0

    recorded: Counter[str] = Counter()
    for mod, ids in loader.module_tests:
        mod_counts[mod] = mod_counts.get(mod, 0) + len(ids)
        recorded.update(ids)

    seen_err: set[str] = set()
    for test in _iter_leaves(suite):
        if _is_failed_load(test):
            detail = _failed_detail(test)
            seen_err.add(detail)
            disc_errors.append({"id": test.id(), "detail": detail})
            continue
        tid = test.id()
        discovered.append(tid)
        if _is_module_skipped(test):
            mod = getattr(test, "_testMethodName", "") or tid.rsplit(".", 1)[-1]
            mod_counts[mod] = mod_counts.get(mod, 0) + 1
        elif recorded[tid] > 0:
            recorded[tid] -= 1
        else:
            mod = test.__class__.__module__
            mod_counts[mod] = mod_counts.get(mod, 0) + 1

    for msg in loader.errors:
        text = str(msg).strip()
        if text and not any(text in prev or prev in text for prev in seen_err):
            disc_errors.append({"id": "unittest.loader", "detail": text})

    mods = [{"name": k, "count": v} for k, v in sorted(mod_counts.items())]
    _write_json(
        out, {"discovered_ids": discovered, "modules": mods, "discovery_errors": disc_errors}
    )
    return 0


class _RecordingResult(unittest.TestResult):
    def __init__(self) -> None:
        super().__init__()
        self._active: dict[str, str] = {}
        self.executed_ids: list[str] = []
        self.outcomes: dict[str, str] = {}
        self.status_lines: list[str] = []
        self.module_skips: list[list[str]] = []

    def startTest(self, test: unittest.TestCase) -> None:
        super().startTest(test)
        self._active[test.id()] = "ok"

    def addSkip(self, test: Any, reason: str) -> None:
        super().addSkip(test, reason)
        if isinstance(test, unittest.TestCase) and test.id() in self._active:
            self._active[test.id()] = "skipped"

    def addExpectedFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addExpectedFailure(test, err)
        self._active[test.id()] = "expected_failure"

    def addUnexpectedSuccess(self, test: unittest.TestCase) -> None:
        super().addUnexpectedSuccess(test)
        self._active[test.id()] = "unexpected_success"

    def addFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addFailure(test, err)
        if self._active.get(test.id()) not in (None, "error"):
            self._active[test.id()] = "failed"

    def addError(self, test: Any, err: Any) -> None:
        super().addError(test, err)
        if isinstance(test, unittest.TestCase) and test.id() in self._active:
            self._active[test.id()] = "error"

    def addSubTest(self, test: unittest.TestCase, subtest: Any, err: Any) -> None:
        super().addSubTest(test, subtest, err)
        if err is None:
            return
        pid = test.id()
        if issubclass(err[0], test.failureException):
            if self._active.get(pid) != "error":
                self._active[pid] = "failed"
        else:
            self._active[pid] = "error"

    def stopTest(self, test: unittest.TestCase) -> None:
        super().stopTest(test)
        tid = test.id()
        outcome = self._active.pop(tid, "ok")
        self.executed_ids.append(tid)
        self.outcomes[tid] = outcome
        self.status_lines.append(f"{tid} ... {outcome}")

    def record_module_skip(self, mod: str, reason: str) -> None:
        tid = f"unittest.loader.ModuleSkipped.{mod}"
        self.executed_ids.append(tid)
        self.outcomes[tid] = "skipped"
        self.module_skips.append([tid, reason])
        self.status_lines.append(f"{tid} ... skipped {reason!r}")


def _run_worker(job_path: Path, report_out: Path) -> int:
    job = _read_json(job_path)
    top_dir, pattern = str(job["top_level_dir"]), str(job["pattern"])
    if top_dir not in sys.path:
        sys.path.insert(0, top_dir)

    loader = unittest.TestLoader()
    loader._top_level_dir = top_dir
    suite = unittest.TestSuite()
    result = _RecordingResult()
    load_errors: list[dict[str, str]] = []

    for mod in job["modules"]:
        try:
            mod_suite = loader.loadTestsFromModule(importlib.import_module(mod), pattern=pattern)
        except unittest.SkipTest as exc:
            result.record_module_skip(mod, str(exc))
            continue
        except Exception:
            load_errors.append({"id": mod, "detail": traceback.format_exc().strip()})
            continue
        for leaf in _iter_leaves(mod_suite):
            if _is_failed_load(leaf):
                load_errors.append({"id": leaf.id(), "detail": _failed_detail(leaf)})
        suite.addTest(mod_suite)

    for msg in loader.errors:
        if str(msg).strip():
            load_errors.append({"id": "unittest.loader", "detail": str(msg).strip()})

    suite_leaves = _iter_leaves(suite)
    suite.run(result)
    fixture_skips = {_obj_id(t) for t, _ in result.skipped if not isinstance(t, unittest.TestCase)}
    if fixture_skips:
        already_ran = set(result.executed_ids)
        for leaf in suite_leaves:
            if _is_failed_load(leaf):
                continue
            tid = leaf.id()
            if tid in already_ran:
                continue
            cls_key = f"setUpClass ({unittest.util.strclass(leaf.__class__)})"
            mod_key = f"setUpModule ({leaf.__class__.__module__})"
            if cls_key in fixture_skips or mod_key in fixture_skips:
                result.executed_ids.append(tid)
                result.outcomes[tid] = "skipped"
                result.status_lines.append(f"{tid} ... skipped")
    details = (
        [{"id": _obj_id(t), "kind": "FAIL", "detail": tb.strip()} for t, tb in result.failures]
        + [{"id": _obj_id(t), "kind": "ERROR", "detail": tb.strip()} for t, tb in result.errors]
        + [
            {"id": _obj_id(t), "kind": "UNEXPECTED SUCCESS", "detail": f"Passed: {_obj_id(t)}"}
            for t in result.unexpectedSuccesses
        ]
    )
    _write_json(
        report_out,
        {
            "executed_ids": result.executed_ids,
            "outcomes": result.outcomes,
            "skipped": [[_obj_id(t), str(r)] for t, r in result.skipped] + result.module_skips,
            "failures": [_obj_id(t) for t, _ in result.failures],
            "errors": [_obj_id(t) for t, _ in result.errors],
            "expected_failures": [_obj_id(t) for t, _ in result.expectedFailures],
            "unexpected_successes": [_obj_id(t) for t in result.unexpectedSuccesses],
            "problem_details": details,
            "load_errors": load_errors,
            "status_lines": result.status_lines,
        },
    )
    return 0


def _available_cpus() -> int:
    counts: list[int] = []
    if hasattr(os, "sched_getaffinity"):
        try:
            if (n := len(os.sched_getaffinity(0))) > 0:
                counts.append(n)
        except OSError:
            pass
    if (cpu := os.cpu_count()) and cpu > 0:
        counts.append(cpu)
    return min(counts) if counts else 1


def _parse_args(
    args: argparse.Namespace,
) -> tuple[int, int | None, float | None, Path, Path, Path | None]:
    raw_w = str(args.workers)
    if raw_w not in ALLOWED_WORKERS:
        raise ValueError(f"invalid --workers={raw_w!r} (expected 1 or 2)")

    env_budget: int | None = None
    if raw_b := os.environ.get(BUDGET_ENV_VAR):
        if not raw_b.isascii() or not raw_b.isdigit() or int(raw_b) < 1:
            raise ValueError(f"invalid {BUDGET_ENV_VAR}={raw_b!r} (expected positive integer)")
        env_budget = int(raw_b)

    timeout_s: float | None = None
    if args.timeout is not None:
        try:
            timeout_s = float(args.timeout)
        except ValueError as exc:
            raise ValueError(f"invalid --timeout={args.timeout!r}") from exc
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise ValueError(f"invalid --timeout={args.timeout!r} (expected positive number)")

    start_dir = Path(args.start_dir)
    if not start_dir.is_dir():
        raise ValueError(f"--start-dir is not an existing directory: {start_dir}")
    start_dir = start_dir.resolve()

    top_dir = start_dir
    if args.top_level_dir is not None:
        cand = Path(args.top_level_dir)
        if not cand.is_dir():
            raise ValueError(f"--top-level-dir is not an existing directory: {cand}")
        top_dir = cand.resolve()

    ids_out = Path(args.test_ids_out) if args.test_ids_out is not None else None
    return int(raw_w), env_budget, timeout_s, start_dir, top_dir, ids_out


def _partition(modules: list[dict[str, Any]], workers: int) -> list[list[str]]:
    if not modules:
        return []
    n = max(1, min(workers, len(modules)))
    buckets: list[list[str]] = [[] for _ in range(n)]
    totals = [0] * n
    for item in sorted(modules, key=lambda m: (-int(m["count"]), str(m["name"]))):
        idx = min(range(n), key=lambda i: (totals[i], i))
        buckets[idx].append(str(item["name"]))
        totals[idx] += int(item["count"])
    return [sorted(b) for b in buckets if b]


def _kill_group(proc: subprocess.Popen[Any], sig: int) -> None:
    if proc.poll() is not None:
        return
    if os.name == "posix":
        try:
            os.killpg(proc.pid, sig)
            return
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        proc.kill() if sig == signal.SIGKILL else proc.terminate()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _terminate_all(procs: list[subprocess.Popen[Any]], grace_s: float = 2.0) -> None:
    alive = [p for p in procs if p.poll() is None]
    for p in alive:
        _kill_group(p, signal.SIGTERM)
    deadline = time.monotonic() + grace_s
    for p in alive:
        if p.poll() is None:
            try:
                p.wait(timeout=max(0.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                pass
    for p in alive:
        if p.poll() is None:
            _kill_group(p, signal.SIGKILL)
            try:
                p.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                pass


def _child_env(tmpdir: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["TMPDIR"] = env["TEMP"] = env["TMP"] = str(tmpdir)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def _spawn(cmd: list[str], env: dict[str, str], log: Path) -> subprocess.Popen[bytes]:
    with log.open("wb") as fh:
        return subprocess.Popen(
            cmd, stdout=fh, stderr=subprocess.STDOUT, env=env, start_new_session=os.name == "posix"
        )


def _wait_all(procs: list[subprocess.Popen[bytes]], deadline: float | None) -> bool:
    while running := [p for p in procs if p.poll() is None]:
        slice_s = 0.1
        if deadline is not None:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return True
            slice_s = min(0.1, rem)
        try:
            running[0].wait(timeout=slice_s)
        except subprocess.TimeoutExpired:
            continue
    return False


def _result_payload(ok: bool, req: int, eff: int, **kw: Any) -> dict[str, Any]:
    return {
        "ok": ok,
        "requested_workers": req,
        "effective_workers": eff,
        "discovered_ids": sorted(kw.get("discovered_ids", [])),
        "executed_ids": sorted(kw.get("executed_ids", [])),
        "outcomes": dict(sorted(kw.get("outcomes", {}).items())),
        "skipped": sorted(kw.get("skipped", [])),
        "failures": sorted(kw.get("failures", [])),
        "errors": sorted(kw.get("errors", [])),
        "expected_failures": sorted(kw.get("expected_failures", [])),
        "unexpected_successes": sorted(kw.get("unexpected_successes", [])),
        "missing_ids": sorted(kw.get("missing_ids", [])),
        "duplicate_ids": sorted(kw.get("duplicate_ids", [])),
        "unexpected_ids": sorted(kw.get("unexpected_ids", [])),
        "worker_exit_codes": list(kw.get("worker_exit_codes", [])),
    }


def _print_block(kind: str, item_id: str, detail: str) -> None:
    print(f"{'=' * 70}\n{kind}: {item_id}\n{'-' * 70}\n{detail}", file=sys.stderr)


def _run_coordinator(
    start_dir: Path,
    pattern: str,
    top_dir: Path,
    req: int,
    env_budget: int | None,
    timeout_s: float | None,
    ids_out: Path | None,
) -> int:
    started = time.monotonic()
    deadline = started + timeout_s if timeout_s is not None else None
    budget = _available_cpus() if env_budget is None else min(_available_cpus(), env_budget)
    planned = max(1, min(req, budget))

    script = str(Path(__file__).resolve())
    run_tmp = Path(tempfile.mkdtemp(prefix="sc-pytests-"))
    meta = run_tmp / "meta"
    meta.mkdir()
    active: list[subprocess.Popen[bytes]] = []
    prev_int, prev_term = signal.getsignal(signal.SIGINT), signal.getsignal(signal.SIGTERM)

    def _on_sig(signum: int, _frame: Any) -> None:
        raise _Interrupted(signum)

    try:
        signal.signal(signal.SIGINT, _on_sig)
        signal.signal(signal.SIGTERM, _on_sig)

        disc_tmp = run_tmp / "discovery"
        disc_tmp.mkdir()
        manifest_p, disc_log = meta / "discover.json", meta / "discover.log"
        disc_cmd = [
            sys.executable,
            script,
            "--_internal-discover",
            str(manifest_p),
            "--start-dir",
            str(start_dir),
            "--pattern",
            pattern,
            "--top-level-dir",
            str(top_dir),
        ]
        disc_proc = _spawn(disc_cmd, _child_env(disc_tmp), disc_log)
        active.append(disc_proc)
        if _wait_all([disc_proc], deadline):
            _terminate_all(active)
            print(f"run_python_tests: discovery timed out after {timeout_s}s", file=sys.stderr)
            if ids_out:
                _write_json(
                    ids_out,
                    _result_payload(False, req, planned, errors=["discovery timed out"]),
                    indent=2,
                )
            return 1
        if disc_proc.returncode != 0 or not manifest_p.is_file():
            log_text = disc_log.read_text(encoding="utf-8", errors="replace").strip()
            print(
                f"run_python_tests: discovery exited abnormally (code {disc_proc.returncode})",
                file=sys.stderr,
            )
            if log_text:
                print(log_text, file=sys.stderr)
            return 1

        manifest = _read_json(manifest_p)
        discovered_ids: list[str] = list(manifest["discovered_ids"])
        disc_errors: list[dict[str, str]] = list(manifest["discovery_errors"])
        modules: list[dict[str, Any]] = list(manifest["modules"])
        if disc_errors:
            sys.stdout.flush()
            for item in disc_errors:
                _print_block("DISCOVERY ERROR", item["id"], item["detail"])
            if ids_out:
                payload = _result_payload(
                    False,
                    req,
                    planned,
                    discovered_ids=discovered_ids,
                    errors=[e["id"] for e in disc_errors],
                    missing_ids=discovered_ids,
                )
                _write_json(ids_out, payload, indent=2)
            return 1

        buckets = _partition(modules, planned)
        eff = max(1, len(buckets))
        if eff < req:
            print(
                f"run_python_tests: using {eff} worker(s) "
                f"(requested={req}, budget={budget}, modules={len(modules)})"
            )

        w_procs: list[subprocess.Popen[bytes]] = []
        rep_paths: list[Path] = []
        log_paths: list[Path] = []
        for idx, b_mods in enumerate(buckets):
            w_tmp = run_tmp / f"worker-{idx}"
            w_tmp.mkdir()
            job_p, rep_p, log_p = (
                meta / f"job-{idx}.json",
                meta / f"report-{idx}.json",
                meta / f"w-{idx}.log",
            )
            _write_json(
                job_p, {"top_level_dir": str(top_dir), "pattern": pattern, "modules": b_mods}
            )
            proc = _spawn(
                [sys.executable, script, "--_internal-worker", str(job_p), str(rep_p)],
                _child_env(w_tmp),
                log_p,
            )
            w_procs.append(proc)
            active.append(proc)
            rep_paths.append(rep_p)
            log_paths.append(log_p)

        timed_out = _wait_all(w_procs, deadline)
        if timed_out:
            _terminate_all(active)

        exit_codes = [int(p.returncode) if p.returncode is not None else -1 for p in w_procs]
        agg: dict[str, list[Any]] = {k: [] for k in LIST_FIELDS}
        outcomes: dict[str, str] = {}
        abnormal = [(i, rc) for i, rc in enumerate(exit_codes) if rc != 0]
        missing_reps: list[int] = []

        for idx, (rep_p, log_p) in enumerate(zip(rep_paths, log_paths, strict=True)):
            try:
                rep = _read_json(rep_p)
            except (OSError, json.JSONDecodeError):
                missing_reps.append(idx)
                if log_text := log_p.read_text(encoding="utf-8", errors="replace").strip():
                    sys.stdout.flush()
                    print(f"--- worker {idx} output ---\n{log_text}", file=sys.stderr)
                continue
            for line in rep.get("status_lines", []):
                print(line)
            for key in LIST_FIELDS:
                agg[key].extend(rep.get(key, []))
            outcomes.update(rep.get("outcomes", {}))

        d_cnt, e_cnt = Counter(discovered_ids), Counter(agg["executed_ids"])
        missing_ids = sorted(tid for tid, c in d_cnt.items() if e_cnt[tid] < c)
        dup_ids = sorted(tid for tid, c in e_cnt.items() if c > 1)
        unexp_ids = sorted(tid for tid in e_cnt if tid not in d_cnt)

        if agg["skipped"]:
            print("\nSkipped tests:")
            for tid, reason in sorted(agg["skipped"]):
                print(f"  SKIP {tid}: {reason}")

        sys.stdout.flush()
        for item in agg["load_errors"]:
            _print_block("LOAD ERROR", item["id"], item["detail"])
        for item in agg["problem_details"]:
            _print_block(item["kind"], item["id"], item["detail"])
        if timed_out:
            print(f"run_python_tests: worker run timed out after {timeout_s}s", file=sys.stderr)
        for idx, rc in abnormal:
            print(
                f"run_python_tests: worker {idx} exited abnormally (exit code {rc})",
                file=sys.stderr,
            )
        if missing_reps and not abnormal:
            print(f"run_python_tests: missing worker report(s): {missing_reps}", file=sys.stderr)
        for label, ids in (
            ("missing", missing_ids),
            ("duplicate", dup_ids),
            ("unexpected", unexp_ids),
        ):
            if ids:
                print(f"run_python_tests: {label} {len(ids)} test(s):", file=sys.stderr)
                for tid in ids:
                    print(f"  {tid}", file=sys.stderr)

        ok = not (
            timed_out
            or abnormal
            or missing_reps
            or missing_ids
            or dup_ids
            or unexp_ids
            or agg["load_errors"]
            or agg["failures"]
            or agg["errors"]
            or agg["unexpected_successes"]
        )
        if ids_out:
            payload = _result_payload(
                ok,
                req,
                eff,
                discovered_ids=discovered_ids,
                outcomes=outcomes,
                missing_ids=missing_ids,
                duplicate_ids=dup_ids,
                unexpected_ids=unexp_ids,
                worker_exit_codes=exit_codes,
                **agg,
            )
            _write_json(ids_out, payload, indent=2)

        elapsed = time.monotonic() - started
        print("-" * 70)
        print(f"Ran {len(agg['executed_ids'])} tests across {eff} worker(s) in {elapsed:.3f}s")
        if ok:
            notes = [
                s
                for s in (
                    f"skipped={len(agg['skipped'])}" if agg["skipped"] else "",
                    f"expected failures={len(agg['expected_failures'])}"
                    if agg["expected_failures"]
                    else "",
                )
                if s
            ]
            print(f"OK ({', '.join(notes)})" if notes else "OK")
            return 0
        sys.stdout.flush()
        print("FAILED", file=sys.stderr)
        return 1
    except _Interrupted as exc:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        _terminate_all(active)
        print(f"run_python_tests: interrupted by signal {exc.signum}; cleaned up", file=sys.stderr)
        return 128 + exc.signum
    finally:
        _terminate_all(active)
        signal.signal(signal.SIGINT, prev_int)
        signal.signal(signal.SIGTERM, prev_term)
        shutil.rmtree(run_tmp, ignore_errors=True)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Run Python unittest modules across up to two workers.")
    p.add_argument("--start-dir", default="tests/python")
    p.add_argument("--pattern", default="test_*.py")
    p.add_argument("--top-level-dir", default=None)
    p.add_argument("--workers", default="2")
    p.add_argument("--timeout", default=None)
    p.add_argument("--test-ids-out", default=None)
    p.add_argument("--_internal-discover", default=None, help=argparse.SUPPRESS)
    p.add_argument("--_internal-worker", nargs=2, default=None, help=argparse.SUPPRESS)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args._internal_worker is not None:
        return _run_worker(Path(args._internal_worker[0]), Path(args._internal_worker[1]))
    if args._internal_discover is not None:
        s_dir = Path(args.start_dir).resolve()
        t_dir = Path(args.top_level_dir).resolve() if args.top_level_dir else s_dir
        return _run_discover(s_dir, args.pattern, t_dir, Path(args._internal_discover))
    try:
        req, env_budget, timeout_s, start_dir, top_dir, ids_out = _parse_args(args)
    except ValueError as exc:
        print(f"run_python_tests: {exc}", file=sys.stderr)
        return 2
    return _run_coordinator(
        start_dir, str(args.pattern), top_dir, req, env_budget, timeout_s, ids_out
    )


if __name__ == "__main__":
    raise SystemExit(main())
