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

"""CI failure ingestion, classification, and resolution tracking."""

from __future__ import annotations

import argparse
import fcntl
import json
import re
import subprocess
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    RemoteRepoInfo,
    _runtime_context,
    _utc_now,
)
from coord_lib.pr_queries import (
    _check_context_kind_and_name,
    deduplicate_check_contexts,
)
from coord_lib.transitions import _runtime_dir_path

CI_FAILURE_CATEGORIES: tuple[str, ...] = (
    "TRANSIENT_INFRA",
    "LOCAL_CI_GAP",
    "REPEATABLE_PITFALL",
    "UNRELATED_REPO_BUG",
)
CI_RESOLUTION_KINDS: tuple[str, ...] = ("pitfall", "gate_check", "issue", "transient")

_TRANSIENT_CI_LOG_RE = re.compile(
    r"(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|502 Bad Gateway|503 Service Unavailable"
    r"|TLS handshake timeout|runner lost communication|Connection timed out"
    r"|Temporary failure in name resolution)",
    re.IGNORECASE,
)
_LOCAL_GAP_CI_RE = re.compile(
    r"(?:gitleaks|leaks found|secret scan|hygiene|ruff|mypy|typecheck|eslint"
    r"|hadolint|terraform\s+(?:fmt|validate)|catalog\s+validate|verify-views|semgrep)",
    re.IGNORECASE,
)
_FAILED_TEST_ID_RE = re.compile(r"\bFAILED\s+([^\s:]+\.(?:py|ts|tsx|js|mjs))(?:::([A-Za-z0-9_]+))?")


def _ci_failures_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = True
) -> Path:
    if explicit_path:
        p = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            p.parent.mkdir(parents=True, exist_ok=True)
        return p
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "ci_failures.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "ci_failures.jsonl").resolve()


def _read_existing_ci_failure_ids(repo_root: Path, repo_slug: str) -> set[str]:
    ci_path = _ci_failures_file_path(repo_root, None, ensure_dir=False)
    if not ci_path.exists():
        return set()
    seen: set[str] = set()
    for ln in ci_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if repo_slug and row.get("repo_slug") and row.get("repo_slug") != repo_slug:
            continue
        rid = str(row.get("id") or "").strip()
        if rid:
            seen.add(rid)
    return seen


def _is_failing_deduped_check_context(chk: dict[str, Any]) -> bool:
    kind, _ = _check_context_kind_and_name(chk)
    if (
        kind == "CheckRun"
        and "status" in chk
        and str(chk.get("status") or "").upper() != "COMPLETED"
    ):
        return False
    concl = str(chk.get("conclusion") or chk.get("state") or "").upper()
    return concl in {"FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"}


def _fetch_pr_ci_failure_details(
    remote: RemoteRepoInfo, pr_num: int, *, gh_cli: str
) -> tuple[dict[str, Any], dict[str, str]]:
    pr_raw = subprocess.run(
        [
            gh_cli,
            "pr",
            "view",
            str(pr_num),
            "-R",
            remote.gh_repo_arg,
            "--json",
            "number,title,headRefName,headRefOid,statusCheckRollup,files,labels",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    node = json.loads(pr_raw)
    logs_by_check: dict[str, str] = {}
    seen_runs: dict[str, str] = {}
    deduped = cli_attr("deduplicate_check_contexts", deduplicate_check_contexts)(
        node.get("statusCheckRollup") or []
    )
    for chk in deduped:
        if not _is_failing_deduped_check_context(chk):
            continue
        name = str(chk.get("name") or chk.get("context") or "ci-check")
        url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
        run_match = re.search(r"/actions/runs/(\d+)", url)
        if not run_match:
            continue
        run_id = run_match.group(1)
        if run_id not in seen_runs:
            log_proc = subprocess.run(
                [gh_cli, "run", "view", run_id, "-R", remote.gh_repo_arg, "--log-failed"],
                capture_output=True,
                text=True,
                timeout=25,
            )
            tail_lines = (log_proc.stdout or "").splitlines()[-45:]
            seen_runs[run_id] = "\n".join(tail_lines)
        logs_by_check[name] = seen_runs[run_id]
    return node, logs_by_check


def _normalize_ci_signature(check_name: str, workflow_name: str, log_snippet: str) -> str:
    combined = f"{check_name}\n{log_snippet}"
    if re.search(r"gitleaks|leaks found", combined, re.IGNORECASE):
        return "secret-scan:gitleaks"
    t_match = _FAILED_TEST_ID_RE.search(log_snippet)
    if t_match:
        t_file = t_match.group(1)
        t_fn = t_match.group(2) or ""
        return f"test:{t_file}::{t_fn}" if t_fn else f"test:{t_file}"
    tr_match = _TRANSIENT_CI_LOG_RE.search(log_snippet)
    if tr_match:
        tok = re.sub(r"[^a-z0-9]+", "-", tr_match.group(0).lower()).strip("-")
        return f"infra:{tok}"
    wf_slug = re.sub(r"[^a-z0-9]+", "-", (workflow_name or "ci").lower()).strip("-")
    chk_slug = re.sub(r"\(\d+\)$", "", check_name.strip())
    chk_slug = re.sub(r"[^a-z0-9]+", "-", chk_slug.lower()).strip("-")
    return f"{wf_slug}:{chk_slug}"


def _classify_ci_failure(
    *,
    check_name: str,
    log_snippet: str,
    changed_files: list[str],
    prior_occurrences: int,
    explicit_category: str = "",
) -> tuple[str, str]:
    if explicit_category and explicit_category in CI_FAILURE_CATEGORIES:
        cat = explicit_category
    else:
        combined = f"{check_name}\n{log_snippet}"
        t_match = _FAILED_TEST_ID_RE.search(log_snippet)
        if _TRANSIENT_CI_LOG_RE.search(log_snippet):
            cat = "UNRELATED_REPO_BUG" if prior_occurrences >= 1 else "TRANSIENT_INFRA"
        elif _LOCAL_GAP_CI_RE.search(combined):
            cat = "LOCAL_CI_GAP"
        elif t_match:
            fail_path = t_match.group(1)
            fail_stem = Path(fail_path).stem.removeprefix("test_")
            touches_related = any(
                fail_path == cf or (fail_stem and fail_stem in Path(cf).stem)
                for cf in changed_files
            )
            cat = "REPEATABLE_PITFALL" if touches_related else "UNRELATED_REPO_BUG"
        elif prior_occurrences >= 1:
            cat = "UNRELATED_REPO_BUG"
        else:
            cat = "REPEATABLE_PITFALL"

    action_map = {
        "TRANSIENT_INFRA": "RERUN_ONCE",
        "LOCAL_CI_GAP": "ADD_GATE_OR_PITFALL",
        "REPEATABLE_PITFALL": "ADD_PITFALL",
        "UNRELATED_REPO_BUG": "FILE_ISSUE",
    }
    return cat, action_map[cat]


def _ingest_pr_ci_failures(
    repo_root: Path,
    remote: RemoteRepoInfo,
    pr_num: int,
    *,
    gh_cli: str,
    issue_num: int | None = None,
    explicit_category: str = "",
    ci_file: str | None = None,
) -> dict[str, Any]:
    pr_node, logs_by_check = cli_attr("_fetch_pr_ci_failure_details", _fetch_pr_ci_failure_details)(
        remote, pr_num, gh_cli=gh_cli
    )
    head_oid = str(pr_node.get("headRefOid") or "")
    head_short = head_oid[:7]
    branch = str(pr_node.get("headRefName") or "")
    changed_files = [str(f.get("path")) for f in (pr_node.get("files") or []) if f.get("path")]
    labels = [str(lb.get("name")) for lb in (pr_node.get("labels") or []) if lb.get("name")]
    area_label = next((lb for lb in labels if lb.startswith("area:")), "area:global")

    resolved_issue = issue_num
    if resolved_issue is None:
        m_br = re.search(r"(?:^|/|-)(?P<num>\d+)(?:-|$)", branch)
        if m_br:
            resolved_issue = int(m_br.group("num"))

    deduped = cli_attr("deduplicate_check_contexts", deduplicate_check_contexts)(
        pr_node.get("statusCheckRollup") or []
    )
    failing_checks = [chk for chk in deduped if _is_failing_deduped_check_context(chk)]

    ci_path = _ci_failures_file_path(repo_root, ci_file, ensure_dir=True)
    now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
    explicit_cat = str(explicit_category or "").upper()
    if explicit_cat == "AUTO":
        explicit_cat = ""

    recorded: list[dict[str, Any]] = []
    newly_added = 0

    with ci_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            existing: list[dict[str, Any]] = []
            for ln in fh:
                if ln.strip():
                    try:
                        existing.append(json.loads(ln))
                    except json.JSONDecodeError:
                        continue

            for chk in failing_checks:
                chk_name = str(chk.get("name") or chk.get("context") or "ci-check")
                wf_name = str(chk.get("workflowName") or "ci")
                url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
                chk_id_slug = re.sub(r"[^a-z0-9]+", "-", chk_name.lower()).strip("-")
                dedup_id = f"{pr_num}:{head_short}:{chk_id_slug}"

                dup = next(
                    (
                        row
                        for row in existing
                        if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                        and row.get("id") == dedup_id
                    ),
                    None,
                )
                if dup is not None:
                    recorded.append(dup)
                    continue

                raw_log = logs_by_check.get(chk_name, "")
                clean_snip = "\n".join(raw_log.strip().splitlines()[-8:])[:600]
                sig = _normalize_ci_signature(chk_name, wf_name, raw_log)
                prior_count = sum(
                    1
                    for row in existing
                    if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                    and row.get("signature") == sig
                )
                cat, rec_action = _classify_ci_failure(
                    check_name=chk_name,
                    log_snippet=raw_log,
                    changed_files=changed_files,
                    prior_occurrences=prior_count,
                    explicit_category=explicit_cat,
                )
                occurrences = prior_count + 1
                auto_resolved = bool(cat == "TRANSIENT_INFRA" and occurrences == 1)

                entry: dict[str, Any] = {
                    "id": dedup_id,
                    "recorded_at": now_iso,
                    "repo_slug": remote.repo_slug,
                    "pr": pr_num,
                    "issue": resolved_issue,
                    "area": area_label,
                    "branch": branch,
                    "head_oid": head_short,
                    "workflow": wf_name,
                    "check_name": chk_name,
                    "details_url": url,
                    "signature": sig,
                    "occurrences": occurrences,
                    "category": cat,
                    "recommended_action": rec_action,
                    "log_snippet": clean_snip,
                    "resolved": auto_resolved,
                    "resolution_kind": "transient" if auto_resolved else None,
                    "resolution_ref": (
                        "single-occurrence transient infra" if auto_resolved else None
                    ),
                    "resolved_at": now_iso if auto_resolved else None,
                }
                existing.append(entry)
                recorded.append(entry)
                newly_added += 1

            if newly_added > 0:
                fh.seek(0)
                fh.truncate()
                for row in existing:
                    fh.write(json.dumps(row) + "\n")
                fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    return {
        "pr": pr_num,
        "issue": resolved_issue,
        "head_oid": head_short,
        "newly_added": newly_added,
        "recorded": recorded,
    }


def cmd_record_ci_failure(args: argparse.Namespace) -> int:
    repo_root, _, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-ci-failure requires --pr > 0")

    payload = cli_attr("_ingest_pr_ci_failures", _ingest_pr_ci_failures)(
        repo_root,
        remote,
        pr_num,
        gh_cli=gh_cli,
        issue_num=int(args.issue) if args.issue else None,
        explicit_category=str(args.category or ""),
        ci_file=args.ci_file,
    )
    recorded = payload["recorded"]
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        for r in recorded:
            print(
                f"[CI {r['category']} · {r['occurrences']}x · {r['recommended_action']}] "
                f"PR #{r['pr']} ({r['check_name']}) sig={r['signature']}"
            )
    return 0


def cmd_ci_failures(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    ci_path = _ci_failures_file_path(repo_root, args.ci_file, ensure_dir=False)

    if args.mark_resolved:
        target = str(args.mark_resolved).strip()
        res_kind = str(args.resolution_kind or "pitfall")
        res_ref = str(args.resolution_ref or "").strip()
        if not ci_path.is_file():
            payload = {"updated": False, "id": target, "record": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            return 0

        matched: dict[str, Any] | None = None
        now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
        with ci_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                rows: list[dict[str, Any]] = []
                for ln in fh:
                    if not ln.strip():
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    same_repo = (
                        not remote.repo_slug
                        or not obj.get("repo_slug")
                        or obj.get("repo_slug") == remote.repo_slug
                    )
                    matches_id_or_pr = str(obj.get("id")) == target or (
                        target.isdigit() and int(obj.get("pr") or 0) == int(target)
                    )
                    if same_repo and matches_id_or_pr:
                        obj["resolved"] = True
                        obj["resolution_kind"] = res_kind
                        obj["resolution_ref"] = res_ref
                        obj["resolved_at"] = now_iso
                        matched = obj
                    rows.append(obj)
                if matched is not None:
                    fh.seek(0)
                    fh.truncate()
                    for row in rows:
                        fh.write(json.dumps(row) + "\n")
                    fh.flush()
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

        out = {"updated": matched is not None, "id": target, "record": matched}
        if args.json:
            print(json.dumps(out, indent=2))
        elif matched is not None:
            print(f"Marked CI failure {matched['id']} resolved ({res_kind}: {res_ref}).")
        return 0

    rows_out: list[dict[str, Any]] = []
    if ci_path.is_file():
        for ln in ci_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("resolved"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching CI failure records.")
    else:
        for r in rows_out:
            st = "RESOLVED" if r.get("resolved") else "UNRESOLVED"
            print(
                f"[{st}] {r.get('id')} | {r.get('category')} ({r.get('occurrences')}x -> "
                f"{r.get('recommended_action')}) | sig={r.get('signature')}"
            )
    return 0
