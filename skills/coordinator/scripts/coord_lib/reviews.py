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

"""Bot pull request assessment and review thread resolution."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    RemoteRepoInfo,
    _ci_required,
    _configured_base_branch,
    _nit_tracker_numbers,
    _resolve_graphql_min_remaining,
    _resolve_settle_seconds,
    _runtime_context,
    _utc_now,
    gql,
    matches_any_pattern,
    resolve_backlog_source,
)
from coord_lib.pr_enrichment import (
    _enrich_open_pr_node,
    normalized_human_review_labels,
)
from coord_lib.pr_queries import (
    _build_single_open_pr_node_via_rest,
    _fetch_open_prs_with_fallback,
    _read_bot_pr_transition_map,
)
from coord_lib.transitions import (
    _append_board_entry,
    _append_transition_entry,
    _board_file_path,
    _format_default_transition_message,
    _transitions_file_path,
)
from coord_lib.verdicts import (
    VERDICT_CHANGES_NEEDED as VERDICT_CHANGES_NEEDED,
)
from coord_lib.verdicts import (
    VERDICT_LGTM as VERDICT_LGTM,
)
from coord_lib.verdicts import (
    VERDICT_UNCLEAR as VERDICT_UNCLEAR,
)
from coord_lib.verdicts import (
    configured_trusted_logins,
)
from coord_lib.verdicts import (
    parse_adversarial_verdict as parse_adversarial_verdict,
)
from coord_lib.verdicts import (
    parse_review_verdict as parse_review_verdict,
)
from coord_lib.verdicts import (
    summarize_adversarial_reviews as summarize_adversarial_reviews,
)
from coord_lib.worktrees_gates import (
    _GHES_BAD_ARTIFACT_RE,
    _HEX_LITERAL_RE,
    _SECRET_TOKEN_PREFIX_RE,
    cmd_verify_gate,
)

_LOCKFILE_NAMES: frozenset[str] = frozenset(
    {
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lockb",
        "bun.lock",
        "uv.lock",
        "poetry.lock",
        "pipfile.lock",
        "cargo.lock",
        "go.sum",
        "gemfile.lock",
        "composer.lock",
    }
)
_EXECUTABLE_SPECIAL_NAMES: frozenset[str] = frozenset(
    {
        "conftest.py",
        "setup.py",
        "setup.cfg",
    }
)
_MANIFEST_NAMES: frozenset[str] = frozenset(
    {
        "package.json",
        "pyproject.toml",
        "pipfile",
        "cargo.toml",
        "go.mod",
        "gemfile",
        "composer.json",
        ".nvmrc",
        ".python-version",
        ".tool-versions",
    }
)
_SEMVER_FROM_TO_RE = re.compile(
    r"(?i)\b(?:bump|update)[s]?\s+(`?[@A-Za-z0-9._/-]+`?)\s+from\s+"
    r"v?(\d+)\.(\d+)(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?\s+to\s+"
    r"v?(\d+)\.(\d+)(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?"
)
_SEMVER_ARROW_RE = re.compile(
    r"(`?[@A-Za-z0-9._/-]{2,80}`?)\s*[:|]?\s*`?v?(\d+)\.(\d+)\.(\d+)`?"
    r"\s*(?:->|→)\s*`?v?(\d+)\.(\d+)\.(\d+)`?"
)
_LIFECYCLE_SCRIPT_ADDED_RE = re.compile(
    r'"(?:preinstall|install|postinstall|prepare|prepublishOnly)"\s*:\s*"([^"]+)"'
)
_UNPINNED_DEP_URL_RE = re.compile(
    r"(?:git\+https?://|git\+ssh://|github:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"
    r'|"(?:dependencies|devDependencies|optionalDependencies)"|[A-Za-z0-9_.-]+\s*=\s*)'
    r'[^\n]*?(?:https?://(?!(?:registry\.npmjs\.org|pypi\.org|files\.pythonhosted\.org)\b)[^\s"\',]+)'
)
_WORKFLOW_HAZARD_ADDED_RE = re.compile(
    r"(?:\bpull_request_target\b"
    r"|\bpermissions\s*:\s*write-all\b"
    r"|\b(?:contents|id-token|packages|actions|security-events)\s*:\s*write\b"
    r"|\buses\s*:\s*[^@\s#]+@(?:main|master|HEAD)\b)",
    re.IGNORECASE,
)


def _classify_bot_pr_file(
    rel_path: str,
    *,
    test_globs: list[str],
    fast_track_globs: list[str],
) -> str:
    norm = rel_path.strip()
    while norm.startswith("./"):
        norm = norm[2:]
    bname = Path(norm).name.lower()
    if bname in _EXECUTABLE_SPECIAL_NAMES:
        return "executable_code"
    if bname in _LOCKFILE_NAMES:
        return "dependency_lockfile"
    if (
        bname in _MANIFEST_NAMES
        or fnmatchcase(bname, "requirements*.txt")
        or fnmatchcase(bname, "dockerfile*")
        or fnmatchcase(bname, "*.dockerfile")
    ):
        return "dependency_manifest"
    if (
        norm.startswith(".github/workflows/")
        or norm.startswith(".github/actions/")
        or norm
        in {".github/dependabot.yml", ".github/dependabot.yaml", ".gitlab-ci.yml", "renovate.json"}
    ):
        return "ci_workflow"
    if norm.startswith(("migrations/", "schema/", "terraform/", "k8s/", "helm/")) or bname.endswith(
        (".tf", ".sql")
    ):
        return "infra_or_schema"
    if matches_any_pattern(norm, test_globs):
        return "test_file"
    if matches_any_pattern(norm, fast_track_globs) or bname.startswith(
        (".eslintrc", "tsconfig", ".prettierrc")
    ):
        return "docs_or_config"
    return "executable_code"


def _classify_semver_bump(
    f_maj: int, f_min: int, f_pat: int, t_maj: int, t_min: int, t_pat: int
) -> str:
    if t_maj != f_maj:
        return "major"
    if f_maj == 0 and t_min != f_min:
        return "major"
    if t_min != f_min:
        return "minor"
    if t_pat != f_pat:
        return "patch"
    return "patch"


def _extract_semver_bumps(title: str, body: str, diff_text: str) -> list[dict[str, str]]:
    combined = f"{title}\n{body}"
    bumps: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for m in _SEMVER_FROM_TO_RE.finditer(combined):
        pkg = m.group(1).strip("`")
        f_maj, f_min, f_pat = int(m.group(2)), int(m.group(3)), int(m.group(4) or 0)
        t_maj, t_min, t_pat = int(m.group(5)), int(m.group(6)), int(m.group(7) or 0)
        from_v = f"{f_maj}.{f_min}.{f_pat}"
        to_v = f"{t_maj}.{t_min}.{t_pat}"
        key = (pkg.lower(), from_v, to_v)
        if key in seen:
            continue
        seen.add(key)
        bumps.append(
            {
                "package": pkg,
                "from": from_v,
                "to": to_v,
                "bump": _classify_semver_bump(f_maj, f_min, f_pat, t_maj, t_min, t_pat),
            }
        )
    for m in _SEMVER_ARROW_RE.finditer(combined):
        pkg = m.group(1).strip("`")
        f_maj, f_min, f_pat = int(m.group(2)), int(m.group(3)), int(m.group(4))
        t_maj, t_min, t_pat = int(m.group(5)), int(m.group(6)), int(m.group(7))
        from_v = f"{f_maj}.{f_min}.{f_pat}"
        to_v = f"{t_maj}.{t_min}.{t_pat}"
        key = (pkg.lower(), from_v, to_v)
        if key in seen:
            continue
        seen.add(key)
        bumps.append(
            {
                "package": pkg,
                "from": from_v,
                "to": to_v,
                "bump": _classify_semver_bump(f_maj, f_min, f_pat, t_maj, t_min, t_pat),
            }
        )
    return bumps


def _scan_bot_pr_diff_concerns(
    diff_text: str,
    *,
    test_globs: list[str],
    is_ghes: bool,
) -> list[dict[str, str]]:
    concerns: list[dict[str, str]] = []
    seen_codes_paths: set[tuple[str, str]] = set()
    cur_file = ""
    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            continue
        if not line.startswith("+") or line.startswith("+++") or not cur_file:
            continue
        added = line[1:]
        bname = Path(cur_file).name.lower()

        if bname == "package.json" or bname in _LOCKFILE_NAMES:
            m_script = _LIFECYCLE_SCRIPT_ADDED_RE.search(added)
            if m_script and ("NEW_PACKAGE_LIFECYCLE_SCRIPT", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("NEW_PACKAGE_LIFECYCLE_SCRIPT", cur_file))
                concerns.append(
                    {
                        "code": "NEW_PACKAGE_LIFECYCLE_SCRIPT",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Added package lifecycle install script in {cur_file}: "
                            f"{m_script.group(0)[:120]}"
                        ),
                    }
                )

        if (
            bname in _MANIFEST_NAMES
            or bname in {"setup.py", "setup.cfg"}
            or fnmatchcase(bname, "requirements*.txt")
        ):
            if (
                re.search(r"(?:git\+https?://|git\+ssh://|github:)", added, re.IGNORECASE)
                or _UNPINNED_DEP_URL_RE.search(added)
            ) and ("UNPINNED_GIT_OR_URL_DEPENDENCY", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("UNPINNED_GIT_OR_URL_DEPENDENCY", cur_file))
                concerns.append(
                    {
                        "code": "UNPINNED_GIT_OR_URL_DEPENDENCY",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Added direct git/URL dependency reference in {cur_file}: "
                            f"{added.strip()[:120]}"
                        ),
                    }
                )

        if cur_file.startswith(".github/workflows/"):
            m_wf = _WORKFLOW_HAZARD_ADDED_RE.search(added)
            if m_wf and ("WORKFLOW_SECURITY_HAZARD", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("WORKFLOW_SECURITY_HAZARD", cur_file))
                concerns.append(
                    {
                        "code": "WORKFLOW_SECURITY_HAZARD",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Workflow permission or unpinned action hazard in {cur_file}: "
                            f"{m_wf.group(0)}"
                        ),
                    }
                )
            if (
                is_ghes
                and _GHES_BAD_ARTIFACT_RE.search(added)
                and ("GHES_UNSUPPORTED_ACTION", cur_file) not in seen_codes_paths
            ):
                seen_codes_paths.add(("GHES_UNSUPPORTED_ACTION", cur_file))
                concerns.append(
                    {
                        "code": "GHES_UNSUPPORTED_ACTION",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"GHES rejects actions/upload-artifact@v4+ in {cur_file}; "
                            "use @v3-node20 instead"
                        ),
                    }
                )

        tok_match = _SECRET_TOKEN_PREFIX_RE.search(added)
        if tok_match and ("SECRET_LITERAL_DETECTED", cur_file) not in seen_codes_paths:
            seen_codes_paths.add(("SECRET_LITERAL_DETECTED", cur_file))
            concerns.append(
                {
                    "code": "SECRET_LITERAL_DETECTED",
                    "severity": "high",
                    "path": cur_file,
                    "detail": (
                        f"Matched credential/key prefix in {cur_file} "
                        f"({tok_match.group(0)[:14]}...)"
                    ),
                }
            )
        elif matches_any_pattern(cur_file, test_globs):
            for hex_match in _HEX_LITERAL_RE.finditer(added):
                lit = hex_match.group(1)
                if (
                    len(set(lit.lower())) >= 8
                    and (
                        "SECRET_LITERAL_DETECTED",
                        cur_file,
                    )
                    not in seen_codes_paths
                ):
                    seen_codes_paths.add(("SECRET_LITERAL_DETECTED", cur_file))
                    concerns.append(
                        {
                            "code": "SECRET_LITERAL_DETECTED",
                            "severity": "high",
                            "path": cur_file,
                            "detail": f"High-entropy {len(lit)}-char hex literal in {cur_file}",
                        }
                    )
                    break
    return concerns


def _fetch_pr_unified_diff(
    remote: RemoteRepoInfo,
    pr_num: int,
    *,
    gh_cli: str,
) -> str:
    cmd = [gh_cli, "api"]
    if remote.host and remote.host.lower() != "github.com":
        cmd.extend(["--hostname", remote.host])
    cmd.extend(
        [
            "-H",
            "Accept: application/vnd.github.v3.diff",
            f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}",
        ]
    )
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode == 0 and proc.stdout:
        return proc.stdout
    fallback = subprocess.run(
        [gh_cli, "pr", "diff", str(pr_num), "-R", remote.gh_repo_arg],
        capture_output=True,
        text=True,
        check=False,
    )
    return fallback.stdout if fallback.returncode == 0 else ""


def _run_bot_pr_trial_gate(
    repo_root: Path,
    cfg: dict[str, Any],
    pr_num: int,
    head_oid: str,
    changed_files: list[str],
    *,
    base_branch: str,
    timeout_seconds: int = 600,
) -> dict[str, Any]:
    receipt_map = cli_attr("_read_gate_receipt_map")(repo_root)
    if head_oid and head_oid in receipt_map:
        return {
            "ran": False,
            "already_verified": True,
            "passed": True,
            "duration_seconds": receipt_map[head_oid].get("duration_seconds", 0.0),
            "output_tail": "",
        }
    if not (repo_root / ".git").exists():
        return {
            "ran": False,
            "already_verified": False,
            "passed": True,
            "duration_seconds": 0.0,
            "output_tail": "Skipped local gate (not a git checkout)",
        }

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"coord-bot-pr-{pr_num}-")).resolve()
    wt_added = False
    try:
        if head_oid:
            cat_proc = subprocess.run(
                ["git", "-C", str(repo_root), "cat-file", "-e", f"{head_oid}^{{commit}}"],
                capture_output=True,
                text=True,
            )
            if cat_proc.returncode != 0:
                subprocess.run(
                    [
                        "git",
                        "-C",
                        str(repo_root),
                        "fetch",
                        "-q",
                        "origin",
                        f"pull/{pr_num}/head",
                    ],
                    capture_output=True,
                    text=True,
                )
        checkout_target = head_oid or "HEAD"
        add_proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_root),
                "worktree",
                "add",
                "--detach",
                str(tmp_dir),
                checkout_target,
            ],
            capture_output=True,
            text=True,
        )
        if add_proc.returncode != 0:
            return {
                "ran": False,
                "already_verified": False,
                "passed": False,
                "duration_seconds": 0.0,
                "output_tail": (
                    add_proc.stderr or add_proc.stdout or "git worktree add failed"
                ).strip(),
            }
        wt_added = True

        vg_ns = argparse.Namespace(
            repo=None,
            repo_dir=str(repo_root),
            sub_repo_dir=str(repo_root),
            config_file=None,
            sub_config_file=None,
            project_id=None,
            issue=int(pr_num),
            worktree=str(tmp_dir),
            base=None,
            assigned_files=None,
            locked_files=None,
            allow_test_deletion=False,
            allow_secret_literals=False,
            skip_command=False,
            gate_command=None,
            max_parallel_gates=None,
            timeout_seconds=timeout_seconds,
            json=True,
        )
        orig_stdout = sys.stdout
        from io import StringIO

        sio = StringIO()
        try:
            sys.stdout = sio
            rc = cmd_verify_gate(vg_ns)
        finally:
            sys.stdout = orig_stdout
        raw_json = sio.getvalue().strip()
        parsed_vg = json.loads(raw_json) if raw_json else {}
        passed = bool(rc == 0 and parsed_vg.get("passed", False))
        return {
            "ran": True,
            "already_verified": False,
            "passed": passed,
            "duration_seconds": float(parsed_vg.get("duration_seconds") or 0.0),
            "scoped_gate_pattern": parsed_vg.get("scoped_gate_pattern"),
            "output_tail": str(parsed_vg.get("output_tail") or ""),
        }
    finally:
        if wt_added:
            subprocess.run(
                ["git", "-C", str(repo_root), "worktree", "remove", "--force", str(tmp_dir)],
                capture_output=True,
                text=True,
            )
        shutil.rmtree(tmp_dir, ignore_errors=True)


def bot_pr_state_concerns(pr_info: dict[str, Any], pr_num: int) -> list[dict[str, str]]:
    """Blocking concerns that come from the pull request's live state, not from its diff."""
    concerns: list[dict[str, str]] = []
    if (
        str(pr_info.get("merge_state_status") or "").upper() == "DIRTY"
        or str(pr_info.get("mergeable") or "").upper() == "CONFLICTING"
    ):
        concerns.append(
            {
                "code": "MERGE_CONFLICT",
                "severity": "high",
                "path": "",
                "detail": f"PR #{pr_num} has merge conflicts with {pr_info.get('base_branch')}",
            }
        )
    if pr_info.get("failing_checks"):
        concerns.append(
            {
                "code": "FAILING_CI_CHECKS",
                "severity": "high",
                "path": "",
                "detail": f"Failing CI checks: {', '.join(pr_info['failing_checks'])}",
            }
        )
    return concerns


def cmd_assess_bot_pr(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("assess-bot-pr requires --pr > 0")

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    configured_reviewers = [
        str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
    ]
    ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
    shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    test_globs = [str(x) for x in (cfg.get("test_file_globs") or [])]
    fast_track_globs = [str(x) for x in (cfg.get("fast_track_globs") or [])]
    nit_nums = _nit_tracker_numbers(cfg)
    base_branch = _configured_base_branch(cfg)
    dry_run = bool(cfg.get("dry_run", False))
    auto_merge = bool(cfg.get("auto_merge", False))
    settle_target = _resolve_settle_seconds(cfg)

    use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
    min_remaining = _resolve_graphql_min_remaining(cfg)
    open_prs, _ = cli_attr("_fetch_open_prs_with_fallback", _fetch_open_prs_with_fallback)(
        remote,
        gh_cli=gh_cli,
        repo_root=repo_root,
        use_cache=use_cache,
        min_remaining=min_remaining,
    )
    target_raw = next((p for p in open_prs if int(p.get("number") or 0) == pr_num), None)
    if target_raw is None:
        target_raw = _build_single_open_pr_node_via_rest({"number": pr_num}, remote, gh_cli=gh_cli)

    now = cli_attr("_utc_now", _utc_now)()
    gate_receipt_map = cli_attr("_read_gate_receipt_map")(repo_root)
    verified_gate_shas = set(gate_receipt_map.keys())
    bot_pr_transitions = _read_bot_pr_transition_map(repo_root)
    trusted_logins = configured_trusted_logins(cfg)
    viewer_cache: dict[tuple[str, str], str] = {}
    human_review_labels = normalized_human_review_labels(cfg)
    delivery_mode = str(cfg.get("delivery_mode") or "github_pr").strip().lower()
    review_surface = str(cfg.get("review_surface") or "github").strip().lower()
    backlog_source = resolve_backlog_source(repo_root, cfg)
    wave_review_rows: list[dict[str, Any]] | None = None
    if delivery_mode == "wave_preview" and review_surface == "coordinator_ui":
        read_wr = cli_attr("read_wave_review_rows", None)
        if callable(read_wr):
            wave_review_rows = read_wr(repo_root)
    issue_labels_by_num: dict[int, list[str]] | None = None
    issue_labels_load_failed = False
    if backlog_source in {"local", "command"}:
        try:
            loader = (
                cli_attr("load_local_markdown_tickets", None)
                if backlog_source == "local"
                else cli_attr("load_command_tickets", None)
            )
            if not callable(loader):
                raise RuntimeError("ticket loader unavailable")
            raw_tickets = loader(repo_root, cfg)
            issue_labels_by_num = {
                int(t["number"]): [
                    str(x).strip() for x in (t.get("labels") or []) if str(x).strip()
                ]
                for t in raw_tickets
                if isinstance(t, dict) and isinstance(t.get("number"), int)
            }
        except Exception:
            issue_labels_load_failed = True

    enriched_all = [
        _enrich_open_pr_node(
            p,
            repo_root=repo_root,
            repo_dir=repo_root,
            remote=remote,
            gh_cli=gh_cli,
            now=now,
            bot_logins=bot_logins,
            configured_reviewers=configured_reviewers,
            ignored_checks=ignored_checks,
            shared_patterns=shared_patterns,
            nit_nums=nit_nums,
            base_branch=base_branch,
            dry_run=dry_run,
            auto_merge=auto_merge,
            settle_target=settle_target,
            gate_receipt_map=gate_receipt_map,
            verified_gate_shas=verified_gate_shas,
            existing_ci_ids=set(),
            allow_ci_ingest=False,
            bot_pr_transitions=bot_pr_transitions,
            owner_login=str(cfg.get("owner_login") or ""),
            ci_required=_ci_required(cfg),
            trusted_logins=trusted_logins,
            viewer_cache=viewer_cache,
            human_review_labels=human_review_labels,
            delivery_mode=delivery_mode,
            review_surface=review_surface,
            backlog_source=backlog_source,
            wave_review_rows=wave_review_rows,
            issue_labels_by_num=issue_labels_by_num,
            issue_labels_load_failed=issue_labels_load_failed,
        )
        for p in (
            open_prs
            if any(int(x.get("number") or 0) == pr_num for x in open_prs)
            else [*open_prs, target_raw]
        )
    ]
    for i, r_a in enumerate(enriched_all):
        set_a = set(r_a["changed_files"])
        if not set_a:
            continue
        overlaps_list: list[dict[str, Any]] = []
        for j, r_b in enumerate(enriched_all):
            if i == j:
                continue
            shared = sorted(set_a & set(r_b["changed_files"]))
            if shared:
                overlaps_list.append({"pr": r_b["number"], "files": shared})
        r_a["overlapping_open_prs"] = sorted(overlaps_list, key=lambda x: x["pr"])

    pr_info = next(r for r in enriched_all if int(r["number"]) == pr_num)
    head_oid = str(pr_info.get("head_oid") or "")
    changed_files = list(pr_info.get("changed_files") or [])

    data_gaps = [str(g) for g in (pr_info.get("data_gaps") or []) if str(g)]
    if data_gaps:
        # Part of the pull request could not be read, most often while the rich query is
        # paused. That is not a finding about the pull request, so nothing is recorded or
        # posted and nobody is asked to step in. The assessment is simply run again later.
        later = {
            "pr": pr_num,
            "title": pr_info["title"],
            "author": pr_info["author"],
            "is_bot_pr": bool(pr_info["is_bot_pr"]),
            "head_oid": head_oid,
            "data_gaps": data_gaps,
            "verdict": "INCOMPLETE",
            "recommended_action": "ASSESS_AGAIN_LATER",
            "detail": "Could not read in full: "
            + ", ".join(data_gaps)
            + ". Nothing was recorded or posted. Run the assessment again later.",
            "markdown_comment": None,
            "recorded_transition": None,
        }
        if args.json:
            print(json.dumps(later, indent=2))
        else:
            print(f"Bot PR #{pr_num}: assess again later. {later['detail']}")
        return 3

    file_categories: dict[str, list[str]] = {}
    for fpath in changed_files:
        cat = _classify_bot_pr_file(fpath, test_globs=test_globs, fast_track_globs=fast_track_globs)
        file_categories.setdefault(cat, []).append(fpath)

    diff_text = cli_attr("_fetch_pr_unified_diff", _fetch_pr_unified_diff)(
        remote, pr_num, gh_cli=gh_cli
    )
    pr_body = str(target_raw.get("body") or "")
    version_bumps = _extract_semver_bumps(pr_info["title"], pr_body, diff_text)

    is_ghes_host = bool(remote.host and remote.host.lower() not in {"github.com", "local"})
    concerns: list[dict[str, str]] = _scan_bot_pr_diff_concerns(
        diff_text, test_globs=test_globs, is_ghes=is_ghes_host
    )

    if not changed_files:
        concerns.append(
            {
                "code": "EMPTY_CHANGED_FILES",
                "severity": "medium",
                "path": "",
                "detail": "PR reports zero changed files; inspect manually before merging.",
            }
        )

    exec_files = file_categories.get("executable_code") or []
    infra_files = file_categories.get("infra_or_schema") or []
    if exec_files or infra_files:
        unexpected = [*exec_files, *infra_files]
        concerns.append(
            {
                "code": "UNEXPECTED_CODE_OR_INFRA_CHANGE",
                "severity": "high",
                "path": unexpected[0],
                "detail": (
                    f"Bot PR modifies executable or schema/infrastructure files "
                    f"({', '.join(unexpected[:5])})"
                ),
            }
        )

    major_bumps = [b for b in version_bumps if b.get("bump") == "major"]
    if major_bumps:
        b_desc = ", ".join(f"{b['package']} ({b['from']} -> {b['to']})" for b in major_bumps)
        concerns.append(
            {
                "code": "MAJOR_VERSION_BUMP",
                "severity": "medium",
                "path": "",
                "detail": f"Major or breaking version update detected: {b_desc}",
            }
        )

    concerns.extend(bot_pr_state_concerns(pr_info, pr_num))

    is_cross_repo = target_raw.get("isCrossRepository")
    if is_cross_repo is True:
        concerns.append(
            {
                "code": "FORK_PULL_REQUEST",
                "severity": "high",
                "path": "",
                "detail": (
                    f"PR #{pr_num} originates from an external fork (isCrossRepository=true); "
                    "automated bot approval and local gate execution are refused."
                ),
            }
        )
    elif not pr_info.get("is_bot_pr"):
        concerns.append(
            {
                "code": "UNVERIFIED_BOT_AUTHOR",
                "severity": "high",
                "path": "",
                "detail": (
                    f"PR #{pr_num} author @{pr_info['author'] or 'unknown'} is not a verified "
                    "same-repository allowlisted Bot account."
                ),
            }
        )

    if (
        pr_info.get("unresolved_human_threads")
        or pr_info.get("unresolved_untrusted_threads")
        or pr_info.get("unresolved_bot_threads")
        or pr_info.get("bot_body_inline_reviews_on_head")
    ):
        concerns.append(
            {
                "code": "UNRESOLVED_REVIEW_THREADS",
                "severity": "medium",
                "path": "",
                "detail": "PR has unresolved review threads or inline bot review findings",
            }
        )

    gate_result: dict[str, Any] | None = None
    gate_skipped_reason: str | None = None
    if getattr(args, "run_gate", False):
        if is_cross_repo is True:
            gate_skipped_reason = (
                "Skipped local trial gate: pull request originates from a fork "
                "(isCrossRepository=true)."
            )
        elif not pr_info.get("is_bot_pr"):
            gate_skipped_reason = (
                "Skipped local trial gate: PR author failed verified same-repository bot check."
            )
        elif any(c.get("severity") == "high" for c in concerns):
            high_codes = ", ".join(
                sorted({str(c.get("code") or "") for c in concerns if c.get("severity") == "high"})
            )
            gate_skipped_reason = (
                f"Skipped local trial gate due to high-severity concern(s): {high_codes}."
            )
        if gate_skipped_reason is not None:
            gate_result = {
                "ran": False,
                "skipped": True,
                "skipped_reason": gate_skipped_reason,
                "already_verified": False,
                "passed": False,
                "duration_seconds": 0.0,
                "output_tail": gate_skipped_reason,
            }
        else:
            gate_result = _run_bot_pr_trial_gate(
                repo_root,
                cfg,
                pr_num,
                head_oid,
                changed_files,
                base_branch=base_branch,
                timeout_seconds=int(getattr(args, "timeout_seconds", 600) or 600),
            )
            if not gate_result.get("passed", False):
                tail_snip = " ".join(str(gate_result.get("output_tail") or "").split())[:220]
                concerns.append(
                    {
                        "code": "LOCAL_GATE_FAILED",
                        "severity": "high",
                        "path": "",
                        "detail": (
                            f"Local gate verification failed: {tail_snip or 'non-zero exit'}"
                        ),
                    }
                )

    severities = {c.get("severity") for c in concerns}
    if "high" in severities:
        risk_level = "high"
    elif "medium" in severities:
        risk_level = "medium"
    else:
        risk_level = "low"

    blocking_concerns = [c for c in concerns if c.get("severity") in {"high", "medium"}]
    pr_next_action = str(pr_info.get("next_action") or "")
    pr_human_hold = bool(pr_info.get("human_review_hold"))
    pr_hold_reason = pr_info.get("human_review_hold_reason")
    pr_changes_requested = bool(pr_info.get("changes_requested_by")) or (
        str(pr_info.get("review_decision") or "").upper() == "CHANGES_REQUESTED"
    )
    merge_held = (
        pr_human_hold
        or pr_changes_requested
        or pr_next_action in {"WAITING_HUMAN_REVIEW", "AWAITING_WAVE_REVIEW"}
        or pr_next_action.startswith(("CHANGES_REQUESTED", "WAITING_REREVIEW"))
    )
    if blocking_concerns:
        verdict_tag = "CONCERNS"
        recommended_verdict = "RAISE_CONCERNS"
        recommended_action = "ESCALATE_CONCERNS_TO_OPERATOR"
    elif merge_held:
        verdict_tag = "LGTM"
        hold_state = (
            "AWAITING_WAVE_REVIEW"
            if pr_info.get("human_review_hold_via_wave") or pr_next_action == "AWAITING_WAVE_REVIEW"
            else "WAITING_HUMAN_REVIEW"
        )
        recommended_verdict = hold_state
        recommended_action = hold_state
    else:
        verdict_tag = "LGTM"
        recommended_verdict = "APPROVE_AND_MERGE"
        recommended_action = "APPROVE_AND_MERGE"
    short_sha = head_oid[:7] if head_oid else "unknown"
    cat_summary = ", ".join(f"{k} ({len(v)})" for k, v in sorted(file_categories.items())) or "none"
    bump_summary = (
        ", ".join(f"{b['package']} {b['from']} -> {b['to']} ({b['bump']})" for b in version_bumps)
        or "lockfile/dependency refresh"
    )

    md_lines = [
        f"### Bot PR Assessment ({short_sha}) — {verdict_tag}",
        f"- **PR:** #{pr_num} (`{pr_info['title']}`) by `@{pr_info['author']}`",
        f"- **Changed files ({len(changed_files)}):** {cat_summary}",
        f"- **Version updates:** {bump_summary}",
        f"- **Risk level:** `{risk_level}` · **Recommended action:** `{recommended_verdict}`",
    ]
    if merge_held and not blocking_concerns:
        hold_detail = pr_hold_reason or (
            "CHANGES_REQUESTED review active" if pr_changes_requested else pr_next_action
        )
        md_lines.append(f"- **Merge hold:** `{recommended_action}` ({hold_detail})")
    if gate_skipped_reason is not None:
        md_lines.append(f"- **Local gate verification:** `SKIPPED` ({gate_skipped_reason})")
    elif gate_result is not None:
        g_status = "PASS" if gate_result.get("passed") else "FAIL"
        g_dur = gate_result.get("duration_seconds", 0.0)
        md_lines.append(f"- **Local gate verification:** `{g_status}` ({g_dur}s)")
    if blocking_concerns:
        md_lines.append("- **Concerns identified:**")
        for c in blocking_concerns:
            md_lines.append(f"  - `[{c['severity'].upper()}] {c['code']}`: {c['detail']}")
    else:
        md_lines.append(
            "- **Findings:** No supply-chain, lifecycle-script, workflow, or test concerns."
        )
    markdown_comment = "\n".join(md_lines)

    recorded_transition: dict[str, Any] | None = None
    if getattr(args, "record", False):
        issue_id = pr_info["closing_issues"][0] if pr_info.get("closing_issues") else pr_num
        ev_to_record = "BOT_PR_CONCERNS" if blocking_concerns else "BOT_PR_APPROVED"
        reason_str = (
            "; ".join(f"{c['code']}: {c['detail']}" for c in blocking_concerns)[:220]
            if blocking_concerns
            else f"Bot PR #{pr_num} assessed clean ({bump_summary})"
        )
        transitions_path = _transitions_file_path(repo_root, None)
        recorded_transition = _append_transition_entry(
            transitions_path,
            issue=int(issue_id),
            event=ev_to_record,
            pr=pr_num,
            head_oid=head_oid,
            agent="coordinator",
            reason=reason_str,
        )
        if getattr(args, "post", False):
            board_path = _board_file_path(repo_root, None)
            _append_board_entry(
                board_path,
                author="coordinator",
                message=_format_default_transition_message(recorded_transition),
                issue_num=int(issue_id),
                kind="post",
                channel="main",
            )

    payload = {
        "pr": pr_num,
        "title": pr_info["title"],
        "author": pr_info["author"],
        "is_bot_pr": bool(pr_info["is_bot_pr"]),
        "head_oid": head_oid,
        "head_branch": pr_info["head_branch"],
        "base_branch": pr_info["base_branch"],
        "merge_state_status": pr_info["merge_state_status"],
        "next_action": pr_next_action,
        "human_review_hold": pr_human_hold,
        "human_review_hold_reason": pr_hold_reason,
        "has_changes_requested": pr_changes_requested,
        "ci_settled_5m": bool(pr_info["ci_settled_5m"]),
        "pending_checks": pr_info["pending_checks"],
        "failing_checks": pr_info["failing_checks"],
        "changed_files": changed_files,
        "file_categories": file_categories,
        "version_bumps": version_bumps,
        "overlapping_open_prs": pr_info["overlapping_open_prs"],
        "is_cross_repository": is_cross_repo,
        "gate_skipped_reason": gate_skipped_reason,
        "gate_result": gate_result,
        "concerns": concerns,
        "risk_level": risk_level,
        "verdict": verdict_tag,
        "recommended_action": recommended_action,
        "recommended_verdict": recommended_verdict,
        "markdown_comment": markdown_comment,
        "recorded_transition": recorded_transition,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(markdown_comment)
    return 0


def cmd_resolve_thread(args: argparse.Namespace) -> int:
    _, _, remote, gh_cli, _ = _runtime_context(args)
    res = cli_attr("gql", gql)(
        "mutation($t:ID!){ resolveReviewThread(input:{threadId:$t}){ thread{ id isResolved } } }",
        gh_cli=gh_cli,
        host=remote.host,
        t=args.thread_id,
    )["data"]["resolveReviewThread"]["thread"]
    print(f"Thread {res['id']} isResolved={res['isResolved']}")
    return 0
