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

"""Git worktree management, push guards, local check gates, and CI parity."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import coord_lib.workflow_profiles as _profiles
from coord_lib import cli_attr
from coord_lib import gate_settings as _speed
from coord_lib import telemetry as _telemetry
from coord_lib.config import (
    DEFAULT_PR_COMMIT_SETS_TTL_SECONDS,
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    RemoteRepoInfo,
    _ci_required,
    _configured_base_branch,
    _remote_cache_key,
    _resolve_max_parallel_gates,
    _runtime_context,
    _try_git_origin,
    _utc_now,
    _view_only,
    config_files_in_use,
    detect_host_capacity,
    gh_rest_json,
    matches_any_pattern,
    read_gh_meta_cache,
    resolve_config_path,
    update_gh_meta_cache,
)
from coord_lib.overlap_policy import (
    gate_base_snapshot,
    moved_gate_base,
    resolve_overlapping_tickets,
)
from coord_lib.overlap_policy import (
    git_merge_base as _git_merge_base,
)
from coord_lib.overlap_policy import (
    git_rev_parse_commit as _rev_parse_commit,
)
from coord_lib.path_policy import (
    ensure_worktree_symlink_excludes,
    evaluate_verify_gate_policy,
    fast_track_globs_warnings,
    parse_diff_name_status_lines,
    split_glob_patterns,
)
from coord_lib.pr_enrichment import _default_worktree
from coord_lib.pr_queries import _rest_list_all_pages
from coord_lib.transitions import _runtime_dir_path


def _find_live_processes_in_paths(paths: list[Path]) -> dict[Path, list[str]]:
    """Return live processes (owned by current user) whose cwd or cmdline references each path."""
    uid = os.getuid()
    resolved = [p.resolve() for p in paths if p.exists()]
    hits: dict[Path, list[str]] = {p: [] for p in resolved}
    proc_root = Path("/proc")
    if not proc_root.exists() or not resolved:
        return hits
    my_pid = os.getpid()
    for entry in proc_root.iterdir():
        if not entry.name.isdigit() or int(entry.name) == my_pid:
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            cwd_str = os.readlink(entry / "cwd")
        except OSError:
            cwd_str = ""
        try:
            raw_cmd = (
                (entry / "cmdline")
                .read_bytes()
                .replace(b"\x00", b" ")
                .decode("utf-8", "replace")
                .strip()
            )
        except OSError:
            raw_cmd = ""
        for wt in resolved:
            wt_s = str(wt)
            if cwd_str == wt_s or cwd_str.startswith(wt_s + "/") or wt_s in raw_cmd:
                hits[wt].append(f"pid={entry.name} ({raw_cmd[:80]})")
    return hits


def _fetch_pr_commit_sets(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    repo_root: Path | None = None,
    use_cache: bool = True,
    ttl_seconds: float = DEFAULT_PR_COMMIT_SETS_TTL_SECONDS,
) -> tuple[dict[str, int], dict[str, int], set[str], dict[str, int]]:
    """Return (open_branch_to_pr, open_oid_to_pr, merged_oids, merged_branch_to_pr) via REST."""
    remote_key = _remote_cache_key(remote)
    now_ts = time.time()
    if repo_root is not None and use_cache and ttl_seconds > 0:
        meta = read_gh_meta_cache(repo_root)
        fetched_at = meta.get("pr_commit_sets_fetched_at")
        cached_remote = meta.get("pr_commit_sets_remote")
        cached = meta.get("pr_commit_sets")
        if (
            isinstance(fetched_at, (int, float))
            and (now_ts - float(fetched_at)) <= float(ttl_seconds)
            and (not cached_remote or cached_remote == remote_key)
            and isinstance(cached, dict)
        ):
            open_b = {
                str(k): int(v)
                for k, v in (cached.get("open_branch_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            open_o = {
                str(k): int(v)
                for k, v in (cached.get("open_oid_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            merged_o = {str(x) for x in (cached.get("merged_oids") or []) if str(x)}
            merged_b = {
                str(k): int(v)
                for k, v in (cached.get("merged_branch_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            return open_b, open_o, merged_o, merged_b

    open_branch_to_pr: dict[str, int] = {}
    open_oid_to_pr: dict[str, int] = {}
    merged_oids: set[str] = set()
    merged_branch_to_pr: dict[str, int] = {}
    base_ep = f"repos/{remote.owner}/{remote.name}/pulls"
    # Callers delete worktrees and branches that have no open pull request, so a partial
    # or unreadable list must be an error and never an empty list.
    open_raw, open_complete = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}?state=open&sort=updated&direction=desc"
    )
    if not open_complete:
        raise RuntimeError(
            f"Could not list every open pull request for {remote.repo_slug} "
            f"(read {len(open_raw)} before the list stopped)."
        )
    for p in open_raw:
        num = int(p.get("number") or 0)
        head = p.get("head") or {}
        ref = str(head.get("ref") or "")
        sha = str(head.get("sha") or "")
        if num > 0 and ref:
            open_branch_to_pr[ref] = num
        if num > 0 and sha:
            open_oid_to_pr[sha] = num

    closed_raw = cli_attr("gh_rest_json", gh_rest_json)(
        gh_cli,
        f"{base_ep}?state=closed&sort=updated&direction=desc&per_page=50",
        host=remote.host,
    )
    for p in closed_raw if isinstance(closed_raw, list) else []:
        if not isinstance(p, dict) or not p.get("merged_at"):
            continue
        num = int(p.get("number") or 0)
        head = p.get("head") or {}
        ref = str(head.get("ref") or "")
        sha = str(head.get("sha") or "")
        m_sha = str(p.get("merge_commit_sha") or "")
        if num > 0 and ref:
            merged_branch_to_pr[ref] = num
        if sha:
            merged_oids.add(sha)
        if m_sha:
            merged_oids.add(m_sha)

    if repo_root is not None:
        update_gh_meta_cache(
            repo_root,
            pr_commit_sets={
                "open_branch_to_pr": open_branch_to_pr,
                "open_oid_to_pr": open_oid_to_pr,
                "merged_oids": sorted(merged_oids),
                "merged_branch_to_pr": merged_branch_to_pr,
            },
            pr_commit_sets_fetched_at=time.time(),
            pr_commit_sets_remote=remote_key,
        )

    return open_branch_to_pr, open_oid_to_pr, merged_oids, merged_branch_to_pr


def _resolve_git_base_ref(repo_dir: Path, base_branch: str) -> str:
    remote_ref = f"origin/{base_branch}"
    chk = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{remote_ref}^{{commit}}"],
        capture_output=True,
    )
    if chk.returncode == 0:
        return remote_ref
    return base_branch


def _is_commit_accounted_for(
    repo_dir: Path,
    oid: str,
    merged_oids: set[str],
    *,
    base_ref: str = "origin/main",
    depth: int = 0,
) -> tuple[bool, str]:
    """Fail-closed check: is oid in base_ref, a merged PR, or a trial-merge of accounted commits?"""
    if oid in merged_oids:
        return True, "merged_pr_commit"
    in_main = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", oid, base_ref],
        capture_output=True,
    )
    if in_main.returncode == 0:
        return True, f"ancestor_of_{base_ref.replace('/', '_')}"

    for m_oid in merged_oids:
        chk = subprocess.run(
            ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", oid, m_oid],
            capture_output=True,
        )
        if chk.returncode == 0:
            return True, f"ancestor_of_merged_pr_head:{m_oid[:7]}"

    if depth < 6:
        parents_out = (
            subprocess.run(
                ["git", "-C", str(repo_dir), "rev-list", "--parents", "-n", "1", oid],
                capture_output=True,
                text=True,
            )
            .stdout.strip()
            .split()
        )
        parents = parents_out[1:]
        if len(parents) >= 2 and all(
            _is_commit_accounted_for(repo_dir, p, merged_oids, base_ref=base_ref, depth=depth + 1)[
                0
            ]
            for p in parents
        ):
            return True, "trial_merge_of_merged_parents"

    cherry = subprocess.run(
        ["git", "-C", str(repo_dir), "cherry", base_ref, oid],
        capture_output=True,
        text=True,
    )
    if cherry.returncode == 0:
        lines = [ln for ln in cherry.stdout.splitlines() if ln.strip()]
        if lines and all(ln.startswith("- ") for ln in lines):
            return True, f"patch_id_in_{base_ref.replace('/', '_')}"

    return False, "unmerged_commits_present"


def _dir_size_mb(path: Path) -> float:
    res = subprocess.run(["du", "-sm", str(path)], capture_output=True, text=True)
    if res.returncode == 0 and res.stdout.strip():
        try:
            return float(res.stdout.split()[0])
        except ValueError:
            pass
    return 0.0


def _sanitize_slug(raw: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw.strip()).strip("-").lower()
    return slug or "slice"


_COORD_HOOK_MARKER = ".installed_v2"
_PRIOR_HOOKS_FILE = "prior_hooks_path.json"
_STANDARD_PASSTHROUGH_HOOKS = ("pre-commit", "commit-msg", "prepare-commit-msg")
_SAFE_HOOK_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_RESERVED_HOOK_FILES = frozenset(
    {_COORD_HOOK_MARKER, _PRIOR_HOOKS_FILE, ".installed_v1", "pre-push"}
)


def _discover_team_hooks(
    candidate_dirs: tuple[Path | None, ...], hooks_dir_resolved: Path
) -> list[str]:
    """Return sorted safe hook names found across prior hook directories.

    Follows symlinks to existing executable regular files while ignoring hidden
    files, directories, broken/dir symlinks, non-executables, ``*.sample``,
    installer metadata/``pre-push`` (handled separately), and unsafe names.
    """
    discovered: set[str] = set(_STANDARD_PASSTHROUGH_HOOKS)
    seen_dirs: set[Path] = {hooks_dir_resolved}
    for raw_dir in candidate_dirs:
        if raw_dir is None:
            continue
        try:
            resolved_dir = raw_dir.resolve()
        except OSError:
            continue
        if resolved_dir in seen_dirs or not resolved_dir.is_dir():
            continue
        seen_dirs.add(resolved_dir)
        try:
            entries = sorted(resolved_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            if (
                name.startswith(".")
                or name in _RESERVED_HOOK_FILES
                or name.endswith(".sample")
                or not _SAFE_HOOK_NAME_RE.fullmatch(name)
            ):
                continue
            try:
                if entry.is_file() and os.access(entry, os.X_OK):
                    discovered.add(name)
            except OSError:
                continue
    return sorted(discovered)


def _build_passthrough_hook_script(
    hook_name: str, prior_q: str, self_hooks_q: str, common_hooks_q: str
) -> str:
    """Build a passthrough wrapper chaining prior -> $top/.githooks with common/hooks fallback."""
    if (
        not _SAFE_HOOK_NAME_RE.fullmatch(hook_name)
        or hook_name.startswith(".")
        or hook_name in _RESERVED_HOOK_FILES
    ):
        raise ValueError(f"Unsafe hook name: {hook_name!r}")
    return (
        "#!/usr/bin/env bash\n"
        "set -uo pipefail\n"
        'top="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"\n'
        f"prior_dir={prior_q}\n"
        f"self_dir={self_hooks_q}\n"
        f"common_hooks={common_hooks_q}\n"
        "targets=()\n"
        'prior_real=""\n'
        'if [ -n "$prior_dir" ]; then\n'
        '  prior_real="$(cd -P "$prior_dir" 2>/dev/null && pwd || printf "%s" "$prior_dir")"\n'
        '  if [ "$prior_real" != "$self_dir" ] && '
        f'[ -f "$prior_dir/{hook_name}" ] && [ -x "$prior_dir/{hook_name}" ]; then\n'
        f'    targets+=("$prior_dir/{hook_name}")\n'
        "  fi\n"
        "fi\n"
        'top_hooks=""\n'
        'if [ -d "$top/.githooks" ]; then\n'
        '  top_hooks="$(cd -P "$top/.githooks" 2>/dev/null && pwd || true)"\n'
        '  if [ -n "$top_hooks" ] && [ "$top_hooks" != "$prior_real" ] && '
        '[ "$top_hooks" != "$self_dir" ] && '
        f'[ -f "$top/.githooks/{hook_name}" ] && [ -x "$top/.githooks/{hook_name}" ]; then\n'
        f'    targets+=("$top/.githooks/{hook_name}")\n'
        "  fi\n"
        "fi\n"
        'if [ "${#targets[@]}" -eq 0 ]; then\n'
        '  common_real="$(cd -P "$common_hooks" 2>/dev/null && pwd || '
        'printf "%s" "$common_hooks")"\n'
        '  if [ "$common_real" != "$prior_real" ] && [ "$common_real" != "$top_hooks" ] && '
        '[ "$common_real" != "$self_dir" ] && '
        f'[ -f "$common_hooks/{hook_name}" ] && [ -x "$common_hooks/{hook_name}" ]; then\n'
        f'    targets+=("$common_hooks/{hook_name}")\n'
        "  fi\n"
        "fi\n"
        'if [ "${#targets[@]}" -eq 0 ]; then\n'
        "  exit 0\n"
        'elif [ "${#targets[@]}" -eq 1 ]; then\n'
        '  exec "${targets[0]}" "$@"\n'
        "fi\n"
        "if [ -t 0 ]; then\n"
        '  for t in "${targets[@]}"; do\n'
        '    "$t" "$@" || exit $?\n'
        "  done\n"
        "  exit 0\n"
        "fi\n"
        'tmp_stdin="$(mktemp)"\n'
        "trap 'rm -f \"$tmp_stdin\"' EXIT\n"
        'cat > "$tmp_stdin"\n'
        'for t in "${targets[@]}"; do\n'
        '  "$t" "$@" < "$tmp_stdin" || exit $?\n'
        "done\n"
        "exit 0\n"
    )


def _resolve_hooks_path_value(raw: str, wt_path: Path, repo_root: Path) -> Path | None:
    """Resolve a git core.hooksPath value to an absolute Path."""
    cleaned = raw.strip()
    if not cleaned:
        return None
    candidate = Path(cleaned).expanduser()
    if candidate.is_absolute():
        return candidate.resolve()
    wt_rel = (wt_path / candidate).resolve()
    if wt_rel.exists():
        return wt_rel
    return (repo_root / candidate).resolve()


def _read_scoped_hooks_path(
    wt_path: Path, scope: str, hooks_dir_resolved: Path, repo_root: Path
) -> Path | None:
    """Read core.hooksPath for a specific git config scope, ignoring coord-hooks itself."""
    proc = subprocess.run(
        ["git", "-C", str(wt_path), "config", f"--{scope}", "--get", "core.hooksPath"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    resolved = _resolve_hooks_path_value(proc.stdout.strip(), wt_path, repo_root)
    if resolved is None or resolved == hooks_dir_resolved:
        return None
    return resolved


def _read_saved_prior_hooks(prior_file: Path, hooks_dir_resolved: Path) -> tuple[str, Path] | None:
    if not prior_file.is_file():
        return None
    try:
        data = json.loads(prior_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    scope = str(data.get("scope", "")).strip()
    raw_path = str(data.get("path", "")).strip()
    if not scope or not raw_path:
        return None
    resolved = Path(raw_path).resolve()
    if resolved == hooks_dir_resolved:
        return None
    return scope, resolved


def _resolve_prior_hooks_path(
    wt_path: Path, repo_root: Path, hooks_dir_resolved: Path
) -> tuple[str, Path] | None:
    """Find the prior effective core.hooksPath across worktree, local, and global config."""
    wt_prior = _read_scoped_hooks_path(wt_path, "worktree", hooks_dir_resolved, repo_root)
    if wt_prior is not None:
        return ("worktree", wt_prior)

    saved = _read_saved_prior_hooks(hooks_dir_resolved / _PRIOR_HOOKS_FILE, hooks_dir_resolved)
    if saved is not None and saved[0] == "worktree":
        return saved

    for scope in ("local", "global"):
        scoped = _read_scoped_hooks_path(wt_path, scope, hooks_dir_resolved, repo_root)
        if scoped is not None:
            return (scope, scoped)
    return None


def _install_worktree_push_guard(wt_path: Path, repo_root: Path) -> bool:
    """Install worktree-scoped Git hooks blocking un-gated pushes in linked worker worktrees."""
    gd_proc = subprocess.run(
        ["git", "-C", str(wt_path), "rev-parse", "--path-format=absolute", "--git-dir"],
        capture_output=True,
        text=True,
    )
    cd_proc = subprocess.run(
        ["git", "-C", str(wt_path), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True,
        text=True,
    )
    if gd_proc.returncode != 0 or cd_proc.returncode != 0:
        return False
    git_dir = Path(gd_proc.stdout.strip()).resolve()
    common_dir = Path(cd_proc.stdout.strip()).resolve()
    if git_dir == common_dir or wt_path.resolve() == repo_root.resolve():
        return False

    hooks_dir = git_dir / "coord-hooks"
    hooks_dir_resolved = hooks_dir.resolve()
    marker = hooks_dir / _COORD_HOOK_MARKER
    prior_file = hooks_dir / _PRIOR_HOOKS_FILE
    cli_path = (SCRIPT_DIR / "coord_cli.py").resolve()
    repo_abs = repo_root.resolve()

    prior = _resolve_prior_hooks_path(wt_path, repo_abs, hooks_dir_resolved)
    prior_path = prior[1] if prior is not None else None
    prior_q = shlex.quote(str(prior_path)) if prior_path is not None else '""'
    self_hooks_q = shlex.quote(str(hooks_dir_resolved))
    common_hooks_q = shlex.quote(str(common_dir / "hooks"))

    hooks_dir.mkdir(parents=True, exist_ok=True)
    if prior is not None:
        prior_file.write_text(
            json.dumps({"scope": prior[0], "path": str(prior[1])}),
            encoding="utf-8",
        )
    elif prior_file.exists():
        prior_file.unlink(missing_ok=True)
    prior_val_q = prior_q

    hook_names = _discover_team_hooks(
        (prior_path, wt_path / ".githooks", common_dir / "hooks"),
        hooks_dir_resolved,
    )
    keep_names = set(hook_names) | _RESERVED_HOOK_FILES
    for existing in hooks_dir.iterdir():
        if existing.name in keep_names or existing.name.startswith("."):
            continue
        if existing.is_file() or existing.is_symlink():
            existing.unlink(missing_ok=True)

    for passthrough in hook_names:
        script = _build_passthrough_hook_script(passthrough, prior_q, self_hooks_q, common_hooks_q)
        hp = hooks_dir / passthrough
        hp.write_text(script, encoding="utf-8")
        hp.chmod(0o755)

    prior_pre_push_block = ""
    if prior_path is not None:
        prior_pre_push_block = (
            f"prior_dir={prior_q}\n"
            f"self_dir={self_hooks_q}\n"
            'prior_real="$(cd -P "$prior_dir" 2>/dev/null && pwd || printf "%s" "$prior_dir")"\n'
            'top_githooks_real="$(cd -P "$top/.githooks" 2>/dev/null && pwd || true)"\n'
            'if [ "$prior_real" != "$self_dir" ] && '
            '[ -f "$prior_dir/pre-push" ] && [ -x "$prior_dir/pre-push" ]; then\n'
            "  ran_pre_push=1\n"
            '  if [ -n "$top_githooks_real" ] && [ "$prior_real" = "$top_githooks_real" ]; then\n'
            '    if [ "$receipt_verified" != "1" ] || '
            '[ "${COORD_CHAIN_REPO_PRE_PUSH:-0}" = "1" ]; then\n'
            '      printf "%s\\n" "$payload" | "$prior_dir/pre-push" "$@" || exit 1\n'
            "    fi\n"
            "  else\n"
            '    printf "%s\\n" "$payload" | "$prior_dir/pre-push" "$@" || exit 1\n'
            "  fi\n"
            "fi\n"
        )

    exe_q = shlex.quote(sys.executable)
    cli_q = shlex.quote(str(cli_path))
    repo_q = shlex.quote(str(repo_abs))
    pre_push_script = (
        "#!/usr/bin/env bash\n"
        "set -uo pipefail\n"
        'payload="$(cat)"\n'
        "receipt_verified=0\n"
        'if [ "${COORD_ALLOW_UNGATED_PUSH:-0}" != "1" ]; then\n'
        "  while read -r local_ref local_sha remote_ref remote_sha; do\n"
        '    [ -n "${local_sha:-}" ] || continue\n'
        f"    {exe_q} {cli_q} --repo-dir {repo_q} "
        'check-push-receipt --sha "$local_sha" --ref "${local_ref:-}" '
        '--worktree "$(pwd)" || exit 1\n'
        '  done <<< "$payload"\n'
        "  export COORD_VERIFIED_PUSH_RECEIPT=1\n"
        "  receipt_verified=1\n"
        "fi\n"
        'top="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"\n'
        "ran_pre_push=0\n"
        f"{prior_pre_push_block}"
        'top_hooks_check=""\n'
        f"prior_check={prior_val_q}\n"
        'prior_check_real=""\n'
        'if [ -n "$prior_check" ]; then\n'
        '  prior_check_real="$(cd -P "$prior_check" 2>/dev/null && pwd || '
        'printf "%s" "$prior_check")"\n'
        "fi\n"
        'if [ -f "$top/.githooks/pre-push" ] && [ -x "$top/.githooks/pre-push" ]; then\n'
        '  top_hooks_check="$(cd -P "$top/.githooks" 2>/dev/null && pwd || true)"\n'
        f"  self_check={self_hooks_q}\n"
        '  if [ "$top_hooks_check" != "$prior_check_real" ] && '
        '[ "$top_hooks_check" != "$self_check" ]; then\n'
        "    ran_pre_push=1\n"
        '    if [ "$receipt_verified" != "1" ] || '
        '[ "${COORD_CHAIN_REPO_PRE_PUSH:-0}" = "1" ]; then\n'
        '      printf "%s\\n" "$payload" | "$top/.githooks/pre-push" "$@" || exit 1\n'
        "    fi\n"
        "  fi\n"
        "fi\n"
        'if [ "$ran_pre_push" -eq 0 ]; then\n'
        f"  common_hooks={common_hooks_q}\n"
        f"  self_check={self_hooks_q}\n"
        '  common_real="$(cd -P "$common_hooks" 2>/dev/null && pwd || '
        'printf "%s" "$common_hooks")"\n'
        '  if [ "$common_real" != "$prior_check_real" ] && '
        '[ "$common_real" != "$top_hooks_check" ] && '
        '[ "$common_real" != "$self_check" ] && '
        '[ -f "$common_hooks/pre-push" ] && [ -x "$common_hooks/pre-push" ]; then\n'
        '    printf "%s\\n" "$payload" | "$common_hooks/pre-push" "$@" || exit 1\n'
        "  fi\n"
        "fi\n"
        "exit 0\n"
    )
    pp = hooks_dir / "pre-push"
    pp.write_text(pre_push_script, encoding="utf-8")
    pp.chmod(0o755)
    old_v1 = hooks_dir / ".installed_v1"
    if old_v1.exists():
        old_v1.unlink(missing_ok=True)
    marker.write_text("2\n", encoding="utf-8")

    subprocess.run(
        ["git", "-C", str(repo_abs), "config", "extensions.worktreeConfig", "true"],
        capture_output=True,
        check=False,
    )
    subprocess.run(
        ["git", "-C", str(wt_path), "config", "--worktree", "core.hooksPath", str(hooks_dir)],
        capture_output=True,
        check=False,
    )
    return True


def _configure_worktree_git_defaults(
    wt_path: Path, repo_root: Path, *, install_hooks: bool = True
) -> None:
    ensure_worktree_symlink_excludes(repo_root)
    for key, val in (
        ("merge.conflictStyle", "zdiff3"),
        ("rerere.enabled", "true"),
        ("rerere.autoupdate", "true"),
    ):
        subprocess.run(
            ["git", "-C", str(wt_path), "config", key, val],
            capture_output=True,
            check=False,
        )
    if install_hooks:
        if (
            not _install_worktree_push_guard(wt_path, repo_root)
            and (repo_root / ".githooks").is_dir()
        ):
            subprocess.run(
                ["git", "-C", str(wt_path), "config", "core.hooksPath", ".githooks"],
                capture_output=True,
                check=False,
            )


_WORKER_LOCAL_BRANCH_RE = re.compile(
    r"^(?:(?:feat|fix|chore|docs|refactor|test|perf|ci|build)/|swarm-|pr-\d+$)"
)


def _prune_safe_local_branches(
    repo_dir: Path,
    *,
    base_branch: str,
    base_ref: str,
    kept_rows: list[dict[str, Any]],
    open_branch_to_pr: dict[str, int],
    open_oid_to_pr: dict[str, int],
    merged_oids: set[str],
    merged_branch_to_pr: dict[str, int],
) -> list[str]:
    protected: set[str] = {
        base_branch,
        "main",
        "master",
        "develop",
        "v1-snapshot",
        *open_branch_to_pr.keys(),
    }
    for row in kept_rows:
        if row.get("branch"):
            protected.add(str(row["branch"]))
        if not row.get("is_main") and row.get("path"):
            protected.add(Path(str(row["path"])).name)

    refs_proc = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "for-each-ref",
            "--format=%(refname:short) %(objectname)",
            "refs/heads",
        ],
        capture_output=True,
        text=True,
    )
    if refs_proc.returncode != 0:
        return []

    pruned: list[str] = []
    for raw_line in refs_proc.stdout.splitlines():
        parts = raw_line.strip().split()
        if len(parts) != 2:
            continue
        br, oid = parts
        if br in protected or oid in open_oid_to_pr:
            continue
        if br not in merged_branch_to_pr and not _WORKER_LOCAL_BRANCH_RE.match(br):
            continue
        is_accounted = (
            br in merged_branch_to_pr
            or (_is_commit_accounted_for(repo_dir, oid, merged_oids, base_ref=base_ref)[0])
        )
        if not is_accounted:
            continue
        del_proc = subprocess.run(
            ["git", "-C", str(repo_dir), "branch", "-D", br],
            capture_output=True,
            text=True,
        )
        if del_proc.returncode == 0:
            pruned.append(br)
    return pruned


DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES = 30.0


def _resolve_worktree_prune_min_age(cfg: dict[str, Any], cli_value: float | None) -> float:
    """Minutes a worktree must have existed before pruning may remove it."""
    raw: Any = cli_value if cli_value is not None else cfg.get("worktree_prune_min_age_minutes")
    if raw is None or raw == "":
        return DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        return DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES


def _worktree_age_minutes(wt_path: Path, now_ts: float | None = None) -> float | None:
    """Minutes since a linked worktree was created, or None when that cannot be told.

    Read from the two files git writes once when it adds a worktree: the `.git` file in
    the worktree and `commondir` in its admin folder.
    """
    stamps: list[float] = []
    gitfile = wt_path / ".git"
    try:
        if gitfile.is_file():
            stamps.append(gitfile.stat().st_mtime)
            text = gitfile.read_text(encoding="utf-8", errors="replace").strip()
            if text.startswith("gitdir:"):
                admin = Path(text.split(":", 1)[1].strip())
                if not admin.is_absolute():
                    admin = (wt_path / admin).resolve()
                commondir = admin / "commondir"
                if commondir.is_file():
                    stamps.append(commondir.stat().st_mtime)
    except OSError:
        return None
    if not stamps:
        return None
    now = time.time() if now_ts is None else now_ts
    return max(0.0, (now - min(stamps)) / 60.0)


def _commits_past_base(repo_dir: Path, head: str, base_ref: str) -> int | None:
    """How many commits `head` has that the base branch does not. None when unknown."""
    if not head:
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-list", "--count", f"{base_ref}..{head}"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    try:
        return int(proc.stdout.strip())
    except ValueError:
        return None


def _cmd_worktrees_install_hooks(args: argparse.Namespace, repo_dir: Path) -> int:
    target = Path(str(args.install_hooks)).expanduser()
    if not target.is_dir():
        print(f"Worktree path does not exist: {target}", file=sys.stderr)
        return 1
    target_abs = target.resolve()
    repo_abs = repo_dir.resolve()
    if target_abs == repo_abs:
        print(
            f"Refused: {target_abs} is the main repository checkout, not a linked worktree.",
            file=sys.stderr,
        )
        return 1

    wt_gd = subprocess.run(
        ["git", "-C", str(target_abs), "rev-parse", "--path-format=absolute", "--git-dir"],
        capture_output=True,
        text=True,
    )
    wt_cd = subprocess.run(
        ["git", "-C", str(target_abs), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True,
        text=True,
    )
    repo_cd = subprocess.run(
        ["git", "-C", str(repo_abs), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True,
        text=True,
    )
    if (
        wt_gd.returncode != 0
        or wt_cd.returncode != 0
        or repo_cd.returncode != 0
        or Path(wt_gd.stdout.strip()).resolve() == Path(wt_cd.stdout.strip()).resolve()
        or Path(wt_cd.stdout.strip()).resolve() != Path(repo_cd.stdout.strip()).resolve()
    ):
        print(
            f"Refused: {target_abs} is not a linked worktree of {repo_abs}.",
            file=sys.stderr,
        )
        return 1

    if not _install_worktree_push_guard(target_abs, repo_abs):
        print(f"Failed to install push-guard hooks in {target_abs}.", file=sys.stderr)
        return 1

    payload = {"worktree": str(target_abs), "installed": True}
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Installed push-guard hooks in {target_abs}")
    return 0


def _git_worktree_prune_quiet(repo_dir: Path) -> None:
    subprocess.run(
        ["git", "-C", str(repo_dir), "worktree", "prune"], capture_output=True, text=True
    )


def _cmd_worktrees_create(
    args: argparse.Namespace, repo_dir: Path, cfg: dict[str, Any], base_branch: str
) -> int:
    started_mono = time.monotonic()
    issue_str, raw_slug = args.create
    issue_num = int(issue_str)
    slug = _sanitize_slug(raw_slug)
    branch = f"feat/{issue_num}-{slug}"

    if not args.offline:
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
        )
    default_base_ref = _resolve_git_base_ref(repo_dir, base_branch)
    explicit_base = getattr(args, "base", None)
    base_ref = explicit_base or default_base_ref
    reset_requested = bool(getattr(args, "reset", False))

    wt_root_cfg = args.worktree_root or cfg.get("worktree_root")
    wt_root = (
        Path(str(wt_root_cfg)).expanduser().resolve()
        if wt_root_cfg
        else (repo_dir.parent / ".coord-worktrees").resolve()
    )
    wt_root.mkdir(parents=True, exist_ok=True)
    wt_path = wt_root / f"{repo_dir.name}-{issue_num}-{slug}"

    existing_branch_sha = _rev_parse_commit(repo_dir, f"refs/heads/{branch}")
    remote_branch_ref = f"origin/{branch}"
    remote_branch_sha = (
        _rev_parse_commit(repo_dir, f"refs/remotes/{remote_branch_ref}")
        if existing_branch_sha is None and not reset_requested
        else None
    )
    resume_sha = existing_branch_sha or remote_branch_sha
    resume_label = branch if existing_branch_sha else remote_branch_ref
    target_base_sha: str | None = None
    if explicit_base is not None:
        target_base_sha = _rev_parse_commit(repo_dir, explicit_base)
        if target_base_sha is None:
            print(f"Cannot resolve --base ref '{explicit_base}'", file=sys.stderr)
            return 1

    def _has_conflicting_base() -> bool:
        if resume_sha is None or explicit_base is None or reset_requested:
            return False
        assert target_base_sha is not None
        default_sha = _rev_parse_commit(repo_dir, default_base_ref)
        default_mb = _git_merge_base(repo_dir, resume_sha, default_sha) if default_sha else None
        if target_base_sha == resume_sha or (
            default_mb is not None and target_base_sha == default_mb
        ):
            return False
        print(
            f"Refused to move existing branch {resume_label} ({resume_sha}) to "
            f"--base {explicit_base} ({target_base_sha}); pass --reset to overwrite.",
            file=sys.stderr,
        )
        return True

    resumed_from: str | None = None
    if wt_path.exists():
        cur_br = subprocess.run(
            ["git", "-C", str(wt_path), "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
        )
        if cur_br.returncode != 0 or cur_br.stdout.strip() != branch:
            found_br = cur_br.stdout.strip() if cur_br.returncode == 0 else "not a git worktree"
            print(
                f"Existing path {wt_path} is on '{found_br}', expected branch '{branch}'.",
                file=sys.stderr,
            )
            return 1
        if _has_conflicting_base():
            return 1
        if reset_requested:
            dirty = subprocess.run(
                ["git", "-C", str(wt_path), "status", "--porcelain"],
                capture_output=True,
                text=True,
            )
            if dirty.stdout.strip():
                print(
                    f"Refused --reset on {wt_path}: worktree has uncommitted changes.",
                    file=sys.stderr,
                )
                return 1
            reset_sha = _rev_parse_commit(repo_dir, base_ref)
            if reset_sha is None:
                print(f"Cannot resolve base ref '{base_ref}'", file=sys.stderr)
                return 1
            subprocess.run(
                ["git", "-C", str(wt_path), "reset", "--hard", reset_sha],
                check=True,
                capture_output=True,
                text=True,
            )
            action = "reset"
        else:
            action = "existing"
    elif existing_branch_sha is None:
        if remote_branch_sha is not None:
            if _has_conflicting_base():
                return 1
            _git_worktree_prune_quiet(repo_dir)
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo_dir),
                    "worktree",
                    "add",
                    "--track",
                    "-b",
                    branch,
                    str(wt_path),
                    remote_branch_ref,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            action = "resumed"
            resumed_from = remote_branch_ref
        else:
            if _rev_parse_commit(repo_dir, base_ref) is None:
                print(f"Cannot resolve base ref '{base_ref}'", file=sys.stderr)
                return 1
            _git_worktree_prune_quiet(repo_dir)
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo_dir),
                    "worktree",
                    "add",
                    "-b",
                    branch,
                    str(wt_path),
                    base_ref,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            action = "created"
    else:
        if _has_conflicting_base():
            return 1
        _git_worktree_prune_quiet(repo_dir)
        if reset_requested:
            if _rev_parse_commit(repo_dir, base_ref) is None:
                print(f"Cannot resolve base ref '{base_ref}'", file=sys.stderr)
                return 1
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo_dir),
                    "worktree",
                    "add",
                    "-B",
                    branch,
                    str(wt_path),
                    base_ref,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            action = "reset"
        else:
            subprocess.run(
                ["git", "-C", str(repo_dir), "worktree", "add", str(wt_path), branch],
                check=True,
                capture_output=True,
                text=True,
            )
            action = "resumed"
            resumed_from = branch

    _configure_worktree_git_defaults(
        wt_path, repo_dir, install_hooks=not getattr(args, "no_install_hooks", False)
    )
    head_oid = subprocess.run(
        ["git", "-C", str(wt_path), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    payload = {
        "issue": issue_num,
        "branch": branch,
        "base_ref": base_ref,
        "path": str(wt_path),
        "head": head_oid[:7],
        "head_oid": head_oid,
        "resumed": action == "resumed",
        "resumed_from": resumed_from,
        "reset": action == "reset",
        "existing": action == "existing",
    }
    cli_attr("record_workspace_ready", _telemetry.record_workspace_ready)(
        repo_dir, payload, started_mono
    )
    if args.json:
        print(json.dumps(payload, indent=2))
    elif action == "resumed":
        src_note = f"from {resumed_from} " if resumed_from == remote_branch_ref else ""
        print(
            f"Resumed existing branch {branch} {src_note}at worktree {wt_path} "
            f"(head {head_oid[:7]} / {head_oid})"
        )
    elif action == "reset":
        print(f"Reset branch {branch} to {base_ref} at worktree {wt_path} (head {head_oid[:7]})")
    elif action == "existing":
        print(f"Worktree {wt_path} already exists on branch {branch} (head {head_oid[:7]})")
    else:
        print(f"Created worktree {wt_path} on branch {branch} (base {base_ref})")
    return 0


def _parse_worktree_porcelain(raw_wt: str) -> list[dict[str, str]]:
    """Parse `git worktree list --porcelain` records into per-worktree dicts."""
    entries: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for line in raw_wt.splitlines() + [""]:
        if not line.strip():
            if "worktree" in cur:
                entries.append(cur)
            cur = {}
            continue
        key, sep, rest = line.partition(" ")
        if key == "locked":
            cur["locked"] = "true"
            if rest.strip():
                cur["lock_reason"] = rest.strip()
        else:
            cur[key] = rest if sep else "true"
    return entries


def _worktree_status_lines(wt_path: Path) -> tuple[list[str], str | None]:
    """Return (status_lines, error_reason) for wt_path, failing closed on git or OS errors."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(wt_path), "status", "--porcelain"],
            capture_output=True,
            text=True,
        )
    except OSError as exc:
        return [], str(exc) or exc.__class__.__name__
    if proc.returncode != 0:
        err_lines = [ln.strip() for ln in proc.stderr.splitlines() if ln.strip()]
        snippet = err_lines[0] if err_lines else f"exit code {proc.returncode}"
        return [], snippet
    return proc.stdout.splitlines(), None


def _git_worktree_remove(repo_dir: Path, target: Path) -> str | None:
    """Remove a worktree with `git worktree remove` (no --force). Returns error text or None."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "remove", str(target)],
            capture_output=True,
            text=True,
        )
    except OSError as exc:
        return str(exc) or exc.__class__.__name__
    if proc.returncode != 0:
        err_lines = [ln.strip() for ln in proc.stderr.splitlines() if ln.strip()]
        return err_lines[0] if err_lines else f"exit code {proc.returncode}"
    return None


def cmd_worktrees(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    # Always the main checkout, even when --repo-dir names a linked worktree. Otherwise the
    # linked worktree would be taken for the main one and the real main checkout would be
    # judged like any other worktree.
    repo_dir = repo_root
    base_branch = _configured_base_branch(cfg)

    if getattr(args, "install_hooks", None):
        if args.create or args.prune_merged or args.gc_apply:
            print(
                "--install-hooks cannot be combined with --create or --prune-merged.",
                file=sys.stderr,
            )
            return 1
        return _cmd_worktrees_install_hooks(args, repo_dir)

    if args.create:
        return _cmd_worktrees_create(args, repo_dir, cfg, base_branch)

    if not args.offline and not _view_only():
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
        )
    base_ref = _resolve_git_base_ref(repo_dir, base_branch)

    raw_wt = subprocess.run(
        ["git", "-C", str(repo_dir), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout

    entries = _parse_worktree_porcelain(raw_wt)

    wt_paths = [Path(e["worktree"]) for e in entries]
    live_procs = _find_live_processes_in_paths(wt_paths)

    open_branch_to_pr: dict[str, int] = {}
    open_oid_to_pr: dict[str, int] = {}
    merged_oids: set[str] = set()
    merged_branch_to_pr: dict[str, int] = {}
    # When the list of open pull requests cannot be read, nothing may be removed: a
    # worktree whose pull request is open would look unclaimed.
    pr_list_error: str | None = None
    if not args.offline and cli_attr("_try_git_origin", _try_git_origin)(repo_dir) is not None:
        use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
        try:
            (
                open_branch_to_pr,
                open_oid_to_pr,
                merged_oids,
                merged_branch_to_pr,
            ) = cli_attr("_fetch_pr_commit_sets", _fetch_pr_commit_sets)(
                remote,
                gh_cli=gh_cli,
                repo_root=repo_root,
                use_cache=use_cache,
            )
        except Exception as exc:
            pr_list_error = str(exc) or exc.__class__.__name__
    min_age_minutes = _resolve_worktree_prune_min_age(cfg, getattr(args, "min_age_minutes", None))
    now_ts = time.time()

    report: list[dict[str, Any]] = []
    for entry_idx, e in enumerate(entries):
        p = Path(e["worktree"])
        head = e.get("HEAD", "")
        branch_ref = e.get("branch", "")
        branch = branch_ref.removeprefix("refs/heads/") if branch_ref else None

        # git lists the main worktree first; it is never a candidate for removal.
        if p.resolve() == repo_dir or (entry_idx == 0 and "bare" not in e):
            report.append(
                {
                    "path": str(p),
                    "branch": branch,
                    "head": head[:7],
                    "is_main": True,
                    "verdict": "KEEP_MAIN",
                    "classification": "KEEP_MAIN",
                    "reason": "primary repository checkout",
                    "size_mb": 0.0,
                }
            )
            continue

        if "locked" in e:
            lock_reason = e.get("lock_reason", "").strip()
            reason = f"worktree is locked ({lock_reason})" if lock_reason else "worktree is locked"
            size_mb = _dir_size_mb(p) if (p.exists() and not args.skip_sizes) else 0.0
            report.append(
                {
                    "path": str(p),
                    "branch": branch,
                    "head": head[:7],
                    "is_main": False,
                    "verdict": "HOLD_LOCKED",
                    "classification": "HOLD_LOCKED",
                    "reason": reason,
                    "size_mb": size_mb,
                }
            )
            continue

        if not p.exists():
            report.append(
                {
                    "path": str(p),
                    "branch": branch,
                    "head": head[:7],
                    "is_main": False,
                    "verdict": "SAFE_TO_REMOVE",
                    "classification": "SAFE_TO_REMOVE",
                    "reason": "directory already missing on disk (prune metadata)",
                    "size_mb": 0.0,
                }
            )
            continue

        rp = p.resolve()
        procs = live_procs.get(rp, [])
        status_out, status_error = _worktree_status_lines(p)
        size_mb = _dir_size_mb(p) if not args.skip_sizes else 0.0
        commits_past_base = _commits_past_base(repo_dir, head, base_ref)
        age_minutes = _worktree_age_minutes(p, now_ts)

        if procs:
            verdict = "KEEP_LIVE_PROCESS"
            reason = f"active process: {procs[0]}"
        elif status_error is not None:
            verdict = "HOLD_GIT_ERROR"
            reason = f"git status failed: {status_error}"
        elif branch and branch in open_branch_to_pr:
            verdict = "KEEP_OPEN_PR"
            reason = f"open PR #{open_branch_to_pr[branch]} on branch {branch}"
        elif head in open_oid_to_pr:
            verdict = "KEEP_OPEN_PR"
            reason = f"commit in open PR #{open_oid_to_pr[head]}"
        elif status_out:
            sample = ", ".join(s.strip() for s in status_out[:3])
            verdict = "HOLD_DIRTY"
            reason = f"{len(status_out)} dirty/untracked path(s): {sample}"
        elif commits_past_base == 0:
            # A worktree with no commits of its own looks "already merged" to every git
            # test. It is most often a worker that has just started, so it is never pruned.
            verdict = "KEEP_NO_COMMITS"
            reason = (
                f"no commits past {base_ref} yet (a worker may have just started); "
                "remove it by hand with `git worktree remove` if it is abandoned"
            )
        else:
            ok, why = _is_commit_accounted_for(repo_dir, head, merged_oids, base_ref=base_ref)
            if commits_past_base is None:
                verdict = "HOLD_UNMERGED"
                reason = f"could not compare HEAD with {base_ref}"
            elif not ok:
                verdict = "HOLD_UNMERGED"
                reason = f"clean tree, but HEAD has commits not found in {base_ref} or merged PRs"
            elif pr_list_error is not None:
                verdict = "HOLD_PR_LIST_UNKNOWN"
                reason = "open pull requests could not be listed, so nothing is removed"
            elif age_minutes is None or age_minutes < min_age_minutes:
                verdict = "KEEP_TOO_NEW"
                age_txt = "unknown age" if age_minutes is None else f"{age_minutes:.0f} min old"
                reason = (
                    f"{age_txt}; pruning waits until a worktree is {min_age_minutes:g} min old "
                    "(worktree_prune_min_age_minutes or --min-age-minutes)"
                )
            else:
                pr_note = (
                    f" (merged PR #{merged_branch_to_pr[branch]})"
                    if branch and branch in merged_branch_to_pr
                    else ""
                )
                verdict = "SAFE_TO_REMOVE"
                reason = f"clean & accounted for: {why}{pr_note}"

        report.append(
            {
                "path": str(p),
                "branch": branch,
                "head": head[:7],
                "is_main": False,
                "verdict": verdict,
                "classification": verdict,
                "reason": reason,
                "size_mb": size_mb,
                "commits_past_base": commits_past_base,
                "age_minutes": round(age_minutes, 1) if age_minutes is not None else None,
            }
        )

    do_prune = bool(args.prune_merged or args.gc_apply)
    safe_rows = [r for r in report if r["verdict"] == "SAFE_TO_REMOVE"]
    kept_rows = [r for r in report if r["verdict"] != "SAFE_TO_REMOVE"]
    removed = 0
    freed_mb = 0.0
    pruned_branches: list[str] = []
    remove_errors: list[str] = []
    prune_aborted = bool(do_prune and pr_list_error is not None)
    if prune_aborted:
        print(
            "Pruning aborted: open pull requests could not be listed "
            f"({pr_list_error}). Nothing was deleted. Retry when the code host answers, "
            "or pass --offline to prune on local git state alone.",
            file=sys.stderr,
        )
    elif do_prune:
        failed_remove_paths: set[str] = set()
        for r in safe_rows:
            target = Path(r["path"])
            if target.exists() and target.resolve() != repo_dir:
                rm_err = _git_worktree_remove(repo_dir, target)
                if rm_err is not None:
                    remove_errors.append(f"{target}: {rm_err}")
                    failed_remove_paths.add(r["path"])
                    continue
                removed += 1
                freed_mb += float(r["size_mb"])
                cli_attr("record_workspace_pruned", _telemetry.record_workspace_pruned)(
                    repo_root, r
                )
        if failed_remove_paths:
            kept_rows = [
                r
                for r in report
                if r["verdict"] != "SAFE_TO_REMOVE" or r["path"] in failed_remove_paths
            ]
        for msg in remove_errors:
            print(f"Failed to remove worktree {msg}", file=sys.stderr)
        subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "prune"],
            check=True,
            capture_output=True,
        )
        pruned_branches = _prune_safe_local_branches(
            repo_dir,
            base_branch=base_branch,
            base_ref=base_ref,
            kept_rows=kept_rows,
            open_branch_to_pr=open_branch_to_pr,
            open_oid_to_pr=open_oid_to_pr,
            merged_oids=merged_oids,
            merged_branch_to_pr=merged_branch_to_pr,
        )

    exit_code = 2 if prune_aborted else (1 if remove_errors else 0)
    if args.json:
        print(json.dumps(report, indent=2))
        return exit_code

    by_verdict: dict[str, list[dict[str, Any]]] = {}
    for item in report:
        by_verdict.setdefault(item["verdict"], []).append(item)

    for v in (
        "SAFE_TO_REMOVE",
        "KEEP_OPEN_PR",
        "KEEP_LIVE_PROCESS",
        "KEEP_NO_COMMITS",
        "KEEP_TOO_NEW",
        "HOLD_LOCKED",
        "HOLD_GIT_ERROR",
        "HOLD_DIRTY",
        "HOLD_UNMERGED",
        "HOLD_PR_LIST_UNKNOWN",
        "KEEP_MAIN",
    ):
        rows = by_verdict.get(v, [])
        if not rows:
            continue
        tot_mb = sum(r["size_mb"] for r in rows)
        print(f"\n=== {v} ({len(rows)} worktree(s), {tot_mb:.0f} MB) ===")
        for r in rows:
            br = r["branch"] or "detached"
            sz = f"{r['size_mb']:>6.0f} MB " if not args.skip_sizes else ""
            print(f"  {sz}[{r['head']}] ({br}) {r['path']}\n            -> {r['reason']}")

    if do_prune and (safe_rows or pruned_branches):
        br_note = (
            f" and pruned {len(pruned_branches)} merged local branch ref(s)"
            if pruned_branches
            else ""
        )
        print(
            f"\nRemoved {removed} safe worktree(s) ({freed_mb:.0f} MB freed),"
            f" ran `git worktree prune`{br_note}."
        )
    elif safe_rows:
        tot_free = sum(r["size_mb"] for r in safe_rows)
        print(
            f"\nDry run complete: {len(safe_rows)} worktree(s) ({tot_free:.0f} MB)"
            " are SAFE_TO_REMOVE. Pass --prune-merged (or --gc-apply) to delete them cleanly."
        )
    return exit_code


def _read_head_oid(worktree: Path) -> str:
    """Return the committed HEAD SHA for `worktree`, or '' when unavailable."""
    proc = subprocess.run(
        ["git", "-C", str(worktree), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip() if proc.returncode == 0 else ""


def _collect_branch_diff_entries(
    worktree: Path,
    base_ref: str,
    *,
    head_ref: str = "HEAD",
    pin_to_head: bool = False,
) -> list[tuple[str, str, str]]:
    """Return list of (status_code, old_or_rel_path, new_or_rel_path) from base_ref to head/wt."""
    mb_proc = subprocess.run(
        ["git", "-C", str(worktree), "merge-base", base_ref, head_ref],
        capture_output=True,
        text=True,
    )
    anchor = (
        mb_proc.stdout.strip() if mb_proc.returncode == 0 and mb_proc.stdout.strip() else base_ref
    )

    diff_cmd = ["git", "-C", str(worktree), "diff", "--name-status", "-M", "-C", anchor]
    if pin_to_head:
        diff_cmd.append(head_ref)
    diff_proc = subprocess.run(
        diff_cmd,
        capture_output=True,
        text=True,
        check=True,
    )
    entries, seen_paths = parse_diff_name_status_lines(diff_proc.stdout)

    if not pin_to_head:
        untracked = subprocess.run(
            ["git", "-C", str(worktree), "ls-files", "--others", "--exclude-standard"],
            capture_output=True,
            text=True,
        )
        for ln in untracked.stdout.splitlines():
            rel_p = ln.strip()
            if rel_p and rel_p not in seen_paths:
                entries.append(("A", rel_p, rel_p))
    return entries


_SECRET_TOKEN_PREFIX_RE = re.compile(
    r"(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"
    r"|sk-(?:ant|proj)-[A-Za-z0-9_-]{16,}"
    r"|AIza[0-9A-Za-z_-]{32,}"
    r"|gh[pousr]_[A-Za-z0-9]{30,}"
    r"|github_pat_[A-Za-z0-9_]{30,}"
    r"|xox[baprs]-[0-9A-Za-z-]{20,})"
)
_HEX_LITERAL_RE = re.compile(r"(?<![0-9a-fA-F])([0-9a-fA-F]{32,128})(?![0-9a-fA-F])")


def _scan_branch_diff_for_secret_leaks(
    worktree: Path,
    base_ref: str,
    *,
    test_globs: list[str],
    head_ref: str = "HEAD",
    pin_to_head: bool = False,
) -> list[dict[str, str]]:
    mb_proc = subprocess.run(
        ["git", "-C", str(worktree), "merge-base", base_ref, head_ref],
        capture_output=True,
        text=True,
    )
    anchor = (
        mb_proc.stdout.strip() if mb_proc.returncode == 0 and mb_proc.stdout.strip() else base_ref
    )
    diff_cmd = ["git", "-C", str(worktree), "diff", "-U0", "--no-color", anchor]
    if pin_to_head:
        diff_cmd.append(head_ref)
    diff_proc = subprocess.run(
        diff_cmd,
        capture_output=True,
        text=True,
    )
    if diff_proc.returncode != 0:
        return []

    findings: list[dict[str, str]] = []
    cur_file = ""
    for line in diff_proc.stdout.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            continue
        if not line.startswith("+") or line.startswith("+++") or not cur_file:
            continue
        if cur_file.startswith(".agents/coordinator/runtime/"):
            continue
        added = line[1:]
        tok_match = _SECRET_TOKEN_PREFIX_RE.search(added)
        if tok_match:
            findings.append(
                {
                    "path": cur_file,
                    "kind": "secret_token_pattern",
                    "detail": f"Matched credential/key prefix ({tok_match.group(0)[:14]}...)",
                }
            )
            continue
        if matches_any_pattern(cur_file, test_globs):
            for hex_match in _HEX_LITERAL_RE.finditer(added):
                lit = hex_match.group(1)
                if len(set(lit.lower())) >= 8:
                    findings.append(
                        {
                            "path": cur_file,
                            "kind": "high_entropy_test_hex",
                            "detail": (
                                f"High-entropy {len(lit)}-char hex literal in test file"
                                " (use low-entropy placeholder like '0' * 64)"
                            ),
                        }
                    )
                    break
    return findings


_GHES_BAD_ARTIFACT_RE = re.compile(
    r"actions/(?:upload|download)-artifact@v(?:[4-9]|\d{2,})\b", re.IGNORECASE
)
_GIT_DIFF_NAME_ONLY_RE = re.compile(r"\bgit\s+diff\b[^\n]*\b--name-only\b")


def _scan_workflow_files_for_hazards(
    worktree: Path, changed_files: list[str], *, is_ghes: bool
) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    for rel_p in changed_files:
        if not (
            rel_p.startswith(".github/workflows/")
            and (rel_p.endswith(".yml") or rel_p.endswith(".yaml"))
        ):
            continue
        fp = worktree / rel_p
        if not fp.is_file():
            continue
        try:
            content = fp.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if is_ghes and _GHES_BAD_ARTIFACT_RE.search(content):
            findings.append(
                {
                    "path": rel_p,
                    "kind": "ghes_unsupported_artifact_v4",
                    "detail": (
                        "GHES rejects actions/upload-artifact@v4+ and download-artifact@v4+;"
                        " use @v3-node20 instead"
                    ),
                }
            )
        for m in _GIT_DIFF_NAME_ONLY_RE.finditer(content):
            if "--no-renames" not in m.group(0):
                findings.append(
                    {
                        "path": rel_p,
                        "kind": "git_diff_missing_no_renames",
                        "detail": (
                            "Workflow path-scoping 'git diff --name-only' omits '--no-renames'"
                            " (file moves hide source paths)"
                        ),
                    }
                )
                break
    return findings


_split_glob_patterns = split_glob_patterns


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            stat_txt = stat_path.read_text(encoding="utf-8", errors="replace")
            rparen = stat_txt.rfind(")")
            if rparen != -1 and stat_txt[rparen + 1 : rparen + 4] == " Z ":
                return False
        except OSError:
            pass
    return True


def _gate_queue_paths(repo_root: Path) -> tuple[Path, Path]:
    rt = _runtime_dir_path(repo_root)
    return rt / "gate_queue.json", rt / "gate_queue.lock"


def _read_gate_queue_unlocked(queue_path: Path) -> dict[str, Any]:
    if not queue_path.exists():
        return {"next_seq": 1, "entries": []}
    try:
        raw = json.loads(queue_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            entries = raw.get("entries")
            return {
                "next_seq": max(1, int(raw.get("next_seq") or 1)),
                "max_parallel_gates": raw.get("max_parallel_gates"),
                "entries": list(entries) if isinstance(entries, list) else [],
            }
    except (OSError, ValueError, TypeError):
        pass
    return {"next_seq": 1, "entries": []}


def _write_gate_queue_unlocked(queue_path: Path, data: dict[str, Any]) -> None:
    tmp_path = queue_path.with_name(f".gate_queue.json.tmp.{os.getpid()}")
    payload = {
        **data,
        "updated_at": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, queue_path)


def _prune_dead_gate_queue_entries(repo_root: Path) -> None:
    queue_path, lock_path = _gate_queue_paths(repo_root)
    if not queue_path.exists():
        return
    with lock_path.open("a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        try:
            data = _read_gate_queue_unlocked(queue_path)
            before = data.get("entries") or []
            alive = [
                e for e in before if isinstance(e, dict) and _is_pid_alive(int(e.get("pid") or 0))
            ]
            if len(alive) != len(before):
                data["entries"] = alive
                _write_gate_queue_unlocked(queue_path, data)
        finally:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)


@contextlib.contextmanager
def _verify_gate_fifo_slot(
    repo_root: Path,
    *,
    issue: int,
    worktree: Path,
    max_parallel_gates: int,
    timeout_seconds: int,
    usable_cpus: int | None = None,
) -> Iterator[tuple[int, float, int]]:
    queue_path, lock_path = _gate_queue_paths(repo_root)
    my_pid = os.getpid()
    my_seq = 0
    chosen_slot = 0
    active_running_gates = 1
    eff_usable_cpus = (
        max(2, int(usable_cpus))
        if usable_cpus is not None
        else int(detect_host_capacity()["usable_cpus"])
    )
    t_enqueue = time.monotonic()

    try:
        while True:
            with lock_path.open("a+", encoding="utf-8") as lfh:
                fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
                try:
                    data = _read_gate_queue_unlocked(queue_path)
                    entries = [
                        e
                        for e in (data.get("entries") or [])
                        if isinstance(e, dict) and _is_pid_alive(int(e.get("pid") or 0))
                    ]
                    now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")

                    if my_seq == 0:
                        max_seen = max((int(e.get("seq") or 0) for e in entries), default=0)
                        my_seq = max(int(data.get("next_seq") or 1), max_seen + 1)
                        data["next_seq"] = my_seq + 1
                        entries.append(
                            {
                                "seq": my_seq,
                                "issue": int(issue),
                                "pid": my_pid,
                                "worktree": str(worktree),
                                "state": "queued",
                                "slot": None,
                                "max_parallel_gates": max_parallel_gates,
                                "active_running_gates": None,
                                "workers_allocated": None,
                                "enqueued_at": now_iso,
                                "started_at": None,
                            }
                        )

                    running = [e for e in entries if e.get("state") == "running"]
                    queued = sorted(
                        [e for e in entries if e.get("state") == "queued"],
                        key=lambda x: int(x.get("seq") or 0),
                    )
                    avail = max_parallel_gates - len(running)
                    my_idx = next(
                        (
                            idx
                            for idx, e in enumerate(queued)
                            if int(e.get("seq") or 0) == my_seq and int(e.get("pid") or 0) == my_pid
                        ),
                        -1,
                    )

                    if avail > 0 and 0 <= my_idx < avail:
                        used_slots = {
                            int(r["slot"])
                            for r in running
                            if r.get("slot") is not None and str(r.get("slot")).isdigit()
                        }
                        chosen_slot = next(
                            (s for s in range(max_parallel_gates) if s not in used_slots),
                            len(running),
                        )
                        active_running_gates = max(1, len(running) + 1)
                        workers_allocated = max(2, min(28, eff_usable_cpus // active_running_gates))
                        for e in entries:
                            if (
                                int(e.get("seq") or 0) == my_seq
                                and int(e.get("pid") or 0) == my_pid
                            ):
                                e["state"] = "running"
                                e["slot"] = chosen_slot
                                e["max_parallel_gates"] = max_parallel_gates
                                e["active_running_gates"] = active_running_gates
                                e["workers_allocated"] = workers_allocated
                                e["started_at"] = now_iso
                                break
                        data["max_parallel_gates"] = max_parallel_gates
                        data["entries"] = entries
                        _write_gate_queue_unlocked(queue_path, data)
                        break

                    data["max_parallel_gates"] = max_parallel_gates
                    data["entries"] = entries
                    _write_gate_queue_unlocked(queue_path, data)
                finally:
                    fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)

            if time.monotonic() - t_enqueue > max(5, int(timeout_seconds)):
                raise TimeoutError(
                    f"Timed out after {timeout_seconds}s waiting for verify-gate FIFO slot"
                )
            time.sleep(0.05)

        queue_wait_s = round(time.monotonic() - t_enqueue, 2)
        yield chosen_slot, queue_wait_s, active_running_gates
    finally:
        if my_seq > 0:
            with lock_path.open("a+", encoding="utf-8") as lfh:
                fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
                try:
                    data = _read_gate_queue_unlocked(queue_path)
                    remaining = [
                        e
                        for e in (data.get("entries") or [])
                        if isinstance(e, dict)
                        and _is_pid_alive(int(e.get("pid") or 0))
                        and not (
                            int(e.get("seq") or 0) == my_seq and int(e.get("pid") or 0) == my_pid
                        )
                    ]
                    data["entries"] = remaining
                    _write_gate_queue_unlocked(queue_path, data)
                finally:
                    fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)


DEFAULT_GATE_TIMEOUT_SECONDS = 900
GATE_TIMEOUT_EXIT_CODE = 124
_GATE_KILL_GRACE_SECONDS = 5.0


def _resolve_gate_timeout_seconds(cfg: dict[str, Any], cli_value: Any) -> int:
    """Seconds one gate command may run: --timeout-seconds, else gate_timeout_seconds."""
    for raw in (cli_value, cfg.get("gate_timeout_seconds")):
        if raw is None or raw == "":
            continue
        try:
            value = int(float(raw))
        except (TypeError, ValueError):
            continue
        if value > 0:
            return value
    return DEFAULT_GATE_TIMEOUT_SECONDS


def _stop_process_group(proc: subprocess.Popen[Any]) -> None:
    """Stop a command and everything it started: ask, wait a short while, then force."""
    pgid = proc.pid  # the command was started as the leader of its own group

    def _group_alive() -> bool:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    deadline = time.monotonic() + _GATE_KILL_GRACE_SECONDS
    while time.monotonic() < deadline:
        try:
            proc.wait(timeout=0.1)
        except subprocess.TimeoutExpired:
            continue
        if not _group_alive():
            return
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        pass


_GATE_TAIL_READ_BYTES = 256 * 1024
_GATE_TAIL_MAX_CHARS = 8000


@contextlib.contextmanager
def _exit_cleanly_on_termination() -> Iterator[None]:
    """While a gate runs, turn SIGTERM and SIGHUP into an exit that runs cleanup.

    The gate runs in its own process group, so a signal sent to this command no longer
    reaches it. Without this, stopping the command would leave the gate running.
    """
    if threading.current_thread() is not threading.main_thread():
        yield
        return

    def _handler(signum: int, _frame: Any) -> None:
        raise SystemExit(128 + signum)

    previous: dict[int, Any] = {}
    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            previous[sig] = signal.signal(sig, _handler)
        except (ValueError, OSError):
            continue
    try:
        yield
    finally:
        for sig, old in previous.items():
            try:
                signal.signal(sig, old)
            except (ValueError, OSError):
                continue


def run_gate_command(
    command: str,
    *,
    cwd: Path,
    env: dict[str, str],
    timeout_seconds: int,
    tail_lines: int = 30,
) -> dict[str, Any]:
    """Run one gate command in its own process group, with a time limit.

    Test runners start child processes. Stopping only the shell would leave them running
    and holding CPU, so on a timeout the whole group is stopped. The same happens when
    this command is itself told to stop. Output goes to a file, not a pipe, so a child
    that outlives the shell cannot keep this call waiting, and only its end is read back.
    """
    started = time.monotonic()
    timed_out = False
    with tempfile.TemporaryFile(mode="w+b") as sink, _exit_cleanly_on_termination():
        proc = subprocess.Popen(
            command,
            shell=True,
            cwd=str(cwd),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=sink,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            try:
                exit_code = proc.wait(timeout=timeout_seconds)
            except subprocess.TimeoutExpired:
                timed_out = True
                _stop_process_group(proc)
                exit_code = GATE_TIMEOUT_EXIT_CODE
        finally:
            if proc.poll() is None:
                _stop_process_group(proc)
        duration = round(time.monotonic() - started, 2)
        size = sink.seek(0, os.SEEK_END)
        sink.seek(max(0, size - _GATE_TAIL_READ_BYTES))
        output = sink.read().decode("utf-8", errors="replace")
    tail = "\n".join(output.strip().splitlines()[-tail_lines:])[-_GATE_TAIL_MAX_CHARS:]
    if timed_out:
        note = (
            f"timed out after {timeout_seconds}s; the command and its child processes were "
            "stopped. Raise gate_timeout_seconds in coordinator.json or pass "
            "--timeout-seconds if the gate needs longer."
        )
        tail = f"{tail}\n{note}" if tail else note
    return {
        "exit_code": int(exit_code),
        "duration_seconds": duration,
        "output_tail": tail,
        "timed_out": timed_out,
    }


def cmd_verify_gate(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = _runtime_context(args)
    # Settings are read from the main checkout, not from the worktree under test. The gate
    # command itself runs in the worktree, so a gate script kept in the repository comes
    # from the branch being tested. The files used are shown so that this is never a guess.
    settings_files = config_files_in_use(
        repo_root, getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    )
    target_wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
    if target_wt != repo_root.resolve():
        _install_worktree_push_guard(target_wt, repo_root)
    if not args.skip_command:
        _prune_dead_gate_queue_entries(repo_root)
    base_branch = _configured_base_branch(cfg)
    base_ref = args.base or _resolve_git_base_ref(target_wt, base_branch)
    start_head_oid = _read_head_oid(target_wt)
    together = resolve_overlapping_tickets(cfg) == "together"
    base_error = None
    base_oids: dict[str, str | None] = {}
    if together:
        mode = str(cfg.get("delivery_mode") or "github_pr").strip().lower()
        base_ref, base_oids, base_error = gate_base_snapshot(
            target_wt, mode, base_branch, args.base, start_head_oid
        )
    diff_base = base_oids.get(base_ref) or (start_head_oid if base_error else base_ref)
    start_clean = cli_attr("_is_worktree_clean_for_receipt")(target_wt)
    pin_diff = bool(start_head_oid and start_clean)
    head_ref = start_head_oid or "HEAD"

    test_globs = [str(x) for x in (cfg.get("test_file_globs") or [])]
    fast_track_globs = [str(x) for x in (cfg.get("fast_track_globs") or [])]
    assigned_patterns = list(args.assigned_files or [])
    locked_patterns = list(args.locked_files or [])

    diff_entries = _collect_branch_diff_entries(
        target_wt, diff_base, head_ref=head_ref, pin_to_head=pin_diff
    )
    policy = evaluate_verify_gate_policy(
        diff_entries,
        cfg=cfg,
        test_globs=test_globs,
        fast_track_globs=fast_track_globs,
        assigned_patterns=assigned_patterns,
        locked_patterns=locked_patterns,
        cli_gate_command=args.gate_command,
        allow_peer_overlap=together,
        exclusive_locked_patterns=getattr(args, "exclusive_locked_files", None),
    )
    changed_files: list[str] = policy["changed_files"]
    touched_files: list[str] = policy["touched_files"]
    deleted_test_files: list[str] = policy["deleted_test_files"]
    assigned_file_drift: list[str] = policy["assigned_file_drift"]
    locked_file_collisions: list[str] = policy["locked_file_collisions"]
    fast_track_eligible: bool = policy["fast_track_eligible"]
    scoped_gate_pattern: str | None = policy["scoped_gate_pattern"]
    gate_cmd: str = policy["gate_command"]
    gate_command_source = _telemetry.classify_gate_command_source(
        cli_gate_command=args.gate_command,
        scoped_gate_pattern=scoped_gate_pattern,
        gate_cmd=gate_cmd,
        configured_gate_command=str(cfg.get("gate_command") or ""),
        skipped=bool(args.skip_command),
    )

    secret_leak_findings = (
        []
        if getattr(args, "allow_secret_literals", False)
        else _scan_branch_diff_for_secret_leaks(
            target_wt,
            diff_base,
            test_globs=test_globs,
            head_ref=head_ref,
            pin_to_head=pin_diff,
        )
    )
    speed = _speed.preflight(args, cfg, target_wt, diff_base, head_ref, pin_diff, test_globs)
    structure = _profiles.gate_preflight(args, cfg, target_wt, diff_entries, head_ref, pin_diff)
    is_ghes_host = bool(remote.host and remote.host not in {"github.com", "local"})
    workflow_hazard_findings = _scan_workflow_files_for_hazards(
        target_wt, touched_files, is_ghes=is_ghes_host
    )
    test_deletion_violation = bool(deleted_test_files and not args.allow_test_deletion)
    static_preflight_failed = bool(
        base_error
        or assigned_file_drift
        or locked_file_collisions
        or test_deletion_violation
        or secret_leak_findings
        or workflow_hazard_findings
        or speed["test_speed_findings"]
        or speed["gate_budget_error"]
        or structure["structural_failed"]
    )

    host_cap = detect_host_capacity()
    cpu_count = int(host_cap["cpu_count"])
    usable_cpus = int(host_cap["usable_cpus"])
    max_parallel_gates = _resolve_max_parallel_gates(
        cfg, getattr(args, "max_parallel_gates", None), host_capacity=host_cap
    )
    active_running_gates = 0
    pytest_workers = max(2, min(28, usable_cpus))
    vitest_workers = max(2, min(12, pytest_workers // 2))

    cmd_exit_code = 0
    cmd_duration_s = 0.0
    queue_wait_s = 0.0
    gate_slot: int | None = None
    output_tail = ""
    timed_out = False
    gate_timeout_s = _resolve_gate_timeout_seconds(cfg, getattr(args, "timeout_seconds", None))
    path_gate_results: list[dict[str, Any]] = []
    raw_path_gates = cfg.get("path_gates")

    head_moved_in_queue = False
    should_execute_commands = bool(
        not args.skip_command
        and not static_preflight_failed
        and (gate_cmd or isinstance(raw_path_gates, dict))
    )
    if should_execute_commands:
        with _verify_gate_fifo_slot(
            repo_root,
            issue=int(args.issue),
            worktree=target_wt,
            max_parallel_gates=max_parallel_gates,
            timeout_seconds=gate_timeout_s,
            usable_cpus=usable_cpus,
        ) as (slot_idx, waited_s, running_now):
            gate_slot = slot_idx
            queue_wait_s = waited_s
            active_running_gates = max(1, int(running_now))
            pytest_workers = max(2, min(28, usable_cpus // active_running_gates))
            vitest_workers = max(2, min(12, pytest_workers // 2))
            slot_head_oid = _read_head_oid(target_wt)
            head_moved_in_queue = bool(start_head_oid and slot_head_oid != start_head_oid)
            gate_env = dict(os.environ)
            gate_env["COORD_HOST_CPUS"] = str(cpu_count)
            gate_env["COORD_GATE_MAX_WORKERS"] = str(pytest_workers)
            cur_pytest_workers = gate_env.get("PYTEST_XDIST_AUTO_NUM_WORKERS", "").strip()
            auto_pytest_workers = gate_env.get("COORD_PYTEST_WORKERS_AUTO", "").strip()
            if not cur_pytest_workers or (
                auto_pytest_workers and cur_pytest_workers == auto_pytest_workers
            ):
                gate_env["PYTEST_XDIST_AUTO_NUM_WORKERS"] = str(pytest_workers)
                gate_env["COORD_PYTEST_WORKERS_AUTO"] = str(pytest_workers)
            else:
                gate_env.pop("COORD_PYTEST_WORKERS_AUTO", None)
            gate_env["VITEST_MAX_THREADS"] = str(vitest_workers)
            gate_env["VITEST_MIN_THREADS"] = "1"
            _profiles.run_affected_tests(structure, target_wt, touched_files, gate_env)
            if gate_cmd and not head_moved_in_queue:
                gate_run = run_gate_command(
                    gate_cmd, cwd=target_wt, env=gate_env, timeout_seconds=gate_timeout_s
                )
                cmd_duration_s = float(gate_run["duration_seconds"])
                cmd_exit_code = int(gate_run["exit_code"])
                output_tail = str(gate_run["output_tail"])
                timed_out = bool(gate_run["timed_out"])

            if cmd_exit_code == 0 and not head_moved_in_queue and isinstance(raw_path_gates, dict):
                scoped_pat_tuple = (
                    _split_glob_patterns(scoped_gate_pattern)
                    if scoped_gate_pattern is not None
                    else ()
                )
                for raw_pattern, extra_cmd in raw_path_gates.items():
                    pat_tuple = _split_glob_patterns(str(raw_pattern))
                    if scoped_pat_tuple and pat_tuple == scoped_pat_tuple:
                        continue
                    sub_patterns = list(pat_tuple)
                    cmd_str = str(extra_cmd or "").strip()
                    if not sub_patterns or not cmd_str:
                        continue
                    if any(matches_any_pattern(p, sub_patterns) for p in touched_files):
                        pg_run = run_gate_command(
                            cmd_str,
                            cwd=target_wt,
                            env=gate_env,
                            timeout_seconds=gate_timeout_s,
                            tail_lines=20,
                        )
                        path_gate_results.append(
                            {
                                "pattern": str(raw_pattern),
                                "command": cmd_str,
                                "exit_code": pg_run["exit_code"],
                                "duration_seconds": pg_run["duration_seconds"],
                                "output_tail": pg_run["output_tail"],
                                "timed_out": pg_run["timed_out"],
                            }
                        )
                        if pg_run["exit_code"] != 0:
                            cmd_exit_code = int(pg_run["exit_code"])
                            output_tail = str(pg_run["output_tail"])
                            timed_out = bool(pg_run["timed_out"])
                            break

    end_head_oid = _read_head_oid(target_wt)
    head_moved = bool(head_moved_in_queue or (start_head_oid and end_head_oid != start_head_oid))
    base_error = base_error or moved_gate_base(target_wt, base_oids)
    retry_required = bool(head_moved or base_error)
    passed = bool(cmd_exit_code == 0 and not static_preflight_failed and not retry_required)
    path_gates_seconds = round(
        sum(float(r.get("duration_seconds") or 0.0) for r in path_gate_results), 2
    )
    total_duration_s = round(cmd_duration_s + path_gates_seconds, 2)
    passed = passed and not _speed.apply_budget(speed, total_duration_s)

    clean_for_receipt = cli_attr("_is_worktree_clean_for_receipt")(target_wt)
    both_clean = bool(start_clean and clean_for_receipt)
    receipt_recorded = False
    receipt_warning: str | None = None
    if head_moved:
        receipt_warning = (
            f"HEAD moved during verify-gate from {start_head_oid} to "
            f"{end_head_oid or '<unknown>'} — no push receipt recorded! "
            f"Re-run verify-gate on {end_head_oid or 'the new commit'}."
        )
    elif not args.skip_command and passed and not both_clean:
        receipt_warning = (
            "Working tree has uncommitted changes outside .agents/coordinator/ — "
            "no push receipt recorded yet! Commit changes and re-run verify-gate before git push."
        )
    elif (
        not args.skip_command
        and start_head_oid
        and end_head_oid == start_head_oid
        and (
            (passed and both_clean)
            or (not passed and not static_preflight_failed and total_duration_s > 0)
        )
    ):
        receipt_path = cli_attr("_gate_receipts_file_path")(repo_root, ensure_dir=True)
        receipt_row = _telemetry.build_gate_receipt_row(
            ts=cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
            issue=int(args.issue),
            head_oid=start_head_oid,
            passed=passed,
            duration_seconds=total_duration_s,
            gate_cmd_seconds=cmd_duration_s,
            path_gates_seconds=path_gates_seconds,
            queue_wait_seconds=queue_wait_s,
            gate_command_source=gate_command_source,
            scoped_gate_pattern=scoped_gate_pattern,
            changed_files=changed_files,
            timed_out=timed_out,
            timeout_seconds=gate_timeout_s,
            extra_fields=_speed.receipt_fields(speed, passed, cmd_exit_code),
        )
        with receipt_path.open("a", encoding="utf-8") as rfh:
            fcntl.flock(rfh.fileno(), fcntl.LOCK_EX)
            try:
                rfh.write(json.dumps(receipt_row) + "\n")
                rfh.flush()
            finally:
                fcntl.flock(rfh.fileno(), fcntl.LOCK_UN)
        receipt_recorded = passed

    payload = {
        "issue": int(args.issue),
        "worktree": str(target_wt),
        "head_oid": end_head_oid or None,
        "start_head_oid": start_head_oid or None,
        "end_head_oid": end_head_oid or None,
        "head_moved": head_moved,
        "retry_required": retry_required,
        "receipt_recorded": receipt_recorded,
        "receipt_warning": receipt_warning,
        "base_ref": base_ref,
        "passed": passed,
        "fast_track_eligible": fast_track_eligible,
        "changed_files": changed_files,
        "touched_files": touched_files,
        "assigned_file_drift": assigned_file_drift,
        "locked_file_collisions": locked_file_collisions,
        "deleted_test_files": deleted_test_files,
        "secret_leak_findings": secret_leak_findings,
        "workflow_hazard_findings": workflow_hazard_findings,
        "path_gate_results": path_gate_results,
        "scoped_gate_pattern": scoped_gate_pattern,
        "gate_command": None if args.skip_command else gate_cmd,
        "gate_command_source": None if args.skip_command else gate_command_source,
        "settings_files": settings_files,
        "command_exit_code": cmd_exit_code,
        "timed_out": timed_out,
        "timeout_seconds": gate_timeout_s,
        "duration_seconds": total_duration_s,
        "gate_cmd_seconds": cmd_duration_s,
        "path_gates_seconds": path_gates_seconds,
        "queue_wait_seconds": queue_wait_s,
        "gate_slot": gate_slot,
        "max_parallel_gates": max_parallel_gates,
        "active_running_gates": active_running_gates,
        "workers_per_slot": pytest_workers,
        "vitest_workers": vitest_workers,
        "output_tail": output_tail,
        **speed,
        **structure,
    }
    if together:
        payload["base_error"] = base_error
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        verdict_label = "PASS" if passed else "FAIL"
        print(f"[verify-gate #{args.issue}] {verdict_label} ({len(changed_files)} file(s) changed)")
        if settings_files:
            print(f"  settings: {', '.join(settings_files)}")
        else:
            print(
                "  settings: built-in defaults "
                f"(no settings file at {resolve_config_path(repo_root, None)})"
            )
        if receipt_warning:
            print(f"  WARNING: {receipt_warning}")
        if base_error:
            print(f"  {base_error}")
        if assigned_file_drift:
            print(f"  assigned_file_drift: {assigned_file_drift}")
        if locked_file_collisions:
            print(f"  locked_file_collisions: {locked_file_collisions}")
        if test_deletion_violation:
            print(f"  deleted_test_files (unapproved): {deleted_test_files}")
        if secret_leak_findings:
            print(f"  secret_leak_findings: {secret_leak_findings}")
        if workflow_hazard_findings:
            print(f"  workflow_hazard_findings: {workflow_hazard_findings}")
        for speed_line in _speed.text_lines(speed) + _profiles.text_lines(structure):
            print(f"  {speed_line}")
        if timed_out:
            print(f"  gate timed out after {gate_timeout_s}s:\n{output_tail}")
        elif cmd_exit_code != 0:
            print(f"  gate_command exited {cmd_exit_code}:\n{output_tail}")
    return 0 if passed else 1


def cmd_check_push_receipt(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    if os.environ.get("COORD_ALLOW_UNGATED_PUSH") == "1" or not bool(
        cfg.get("enforce_push_receipts", True)
    ):
        return 0

    ref_name = str(args.ref or "").strip()
    if ref_name.startswith("refs/heads/prototype/"):
        return 0

    sha = str(args.sha or "").strip()
    wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
    if not sha:
        hp = subprocess.run(
            ["git", "-C", str(wt), "rev-parse", "HEAD"], capture_output=True, text=True
        )
        sha = hp.stdout.strip() if hp.returncode == 0 else ""

    if not sha or set(sha) == {"0"}:
        return 0

    verified_shas = cli_attr("_read_verified_gate_shas")(repo_root)
    ok = sha in verified_shas
    if args.json:
        print(json.dumps({"sha": sha, "verified": ok}, indent=2))
        return 0 if ok else 1

    if ok:
        return 0

    cli_path = (SCRIPT_DIR / "coord_cli.py").resolve()
    sys.stderr.write(
        f"[Swarm Coordinator pre-push] BLOCKED: commit {sha[:7]} has no verify-gate pass receipt!\n"
        "  Every pushed worker commit must pass 'coord_cli.py verify-gate' on committed HEAD.\n"
        "  (Post-gate edits like 'ruff --fix' or uncommitted files invalidate the receipt.)\n"
        "  Fix:\n"
        "    1. Ensure 'git status' is clean (commit all changes first).\n"
        f'    2. Run: python3 "{cli_path}" --repo-dir "{repo_root}" '
        'verify-gate --issue <N> --worktree "$(pwd)"\n'
        "    3. Confirm receipt_recorded=true, then run 'git push' again.\n"
    )
    return 1


_CI_PARITY_TOOL_PROBES: tuple[tuple[str, re.Pattern[str], bool], ...] = (
    ("ruff", re.compile(r"\bruff\b"), False),
    ("mypy", re.compile(r"\bmypy\b"), False),
    ("pytest", re.compile(r"\bpytest\b"), False),
    (
        "frontend_npm",
        re.compile(r"\b(?:npm|pnpm|yarn)\b[^\n]*\b(?:test|lint|typecheck|vitest|eslint)\b"),
        False,
    ),
    ("terraform", re.compile(r"\bterraform\s+(?:validate|fmt)\b"), False),
    ("gitleaks", re.compile(r"\bgitleaks\b"), True),
)


def cmd_audit_ci_parity(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    wf_dir = repo_root / ".github" / "workflows"
    wf_texts: list[str] = []
    wf_files: list[str] = []
    if wf_dir.is_dir():
        for wf in sorted([*wf_dir.glob("*.yml"), *wf_dir.glob("*.yaml")]):
            wf_files.append(wf.relative_to(repo_root).as_posix())
            wf_texts.append(wf.read_text(encoding="utf-8", errors="replace"))

    combined_ci = "\n".join(wf_texts)
    local_parts: list[str] = [str(cfg.get("gate_command") or "")]
    raw_sg = cfg.get("scoped_gates")
    if isinstance(raw_sg, dict):
        local_parts.extend(str(v) for v in raw_sg.values())
    raw_pg = cfg.get("path_gates")
    if isinstance(raw_pg, dict):
        local_parts.extend(str(v) for v in raw_pg.values())
    for hook_rel in (".githooks/pre-commit", ".githooks/pre-push", "scripts/local_gate.sh"):
        hp = repo_root / hook_rel
        if hp.is_file():
            local_parts.append(hp.read_text(encoding="utf-8", errors="replace"))
    combined_local = "\n".join(local_parts)

    covered: list[str] = []
    missing_gaps: list[str] = []
    for name, rx, builtin_covered in _CI_PARITY_TOOL_PROBES:
        if not rx.search(combined_ci):
            continue
        if builtin_covered or rx.search(combined_local):
            covered.append(name)
        else:
            missing_gaps.append(name)

    blind_spots = cli_attr("find_scoped_gate_blind_spots")(repo_root, cfg)
    ci_required = _ci_required(cfg)
    ci_hint = ""
    if ci_required and not wf_files:
        ci_hint = (
            "No workflow files were found under .github/workflows. If this repository has no "
            'CI at all, set "ci": "none" in .agents/coordinator/coordinator.json; otherwise '
            "every PR stays in WAITING_CI and promote-ready reports NO_PASSING_CHECKS."
        )
    elif not ci_required and wf_files:
        ci_hint = (
            f'"ci" is "none" but {len(wf_files)} workflow file(s) exist. Checks that report on '
            "a PR are still honoured; remove the setting if these workflows run on PRs."
        )
    config_warnings = fast_track_globs_warnings(cfg)
    out = {
        "ci": "auto" if ci_required else "none",
        "ci_hint": ci_hint,
        "workflows_scanned": wf_files,
        "covered": covered,
        "missing_gaps": missing_gaps,
        "scoped_gate_blind_spots": blind_spots,
        "config_warnings": config_warnings,
        "passed": len(missing_gaps) == 0 and not blind_spots,
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        problems = []
        if missing_gaps:
            problems.append(f"GAPS_FOUND ({', '.join(missing_gaps)})")
        if blind_spots:
            problems.append(f"SCOPED_GATE_BLIND_SPOTS ({len(blind_spots)})")
        status = "OK" if out["passed"] else "; ".join(problems)
        print(
            f"[audit-ci-parity] {status} — covered={covered} "
            f"across {len(wf_files)} workflow file(s)"
        )
        if ci_hint:
            print(f"  note: {ci_hint}")
        for warning in config_warnings:
            print(f"  warning: {warning}")
        for spot in blind_spots:
            print(
                f'  scoped gate "{spot["pattern"]}" skips {spot["test_file"]}, which reads '
                f"{spot['prefix']}/ ({spot['reference']}). {spot['fix']}"
            )
    return 0 if out["passed"] else 1


def _gate_receipts_file_path(repo_root: Path, *, ensure_dir: bool = True) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "gate_receipts.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "gate_receipts.jsonl").resolve()


def _read_gate_receipt_map(repo_root: Path) -> dict[str, dict[str, Any]]:
    p = cli_attr("_gate_receipts_file_path", _gate_receipts_file_path)(repo_root, ensure_dir=False)
    if not p.exists():
        return {}
    by_oid: dict[str, dict[str, Any]] = {}
    for ln in p.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        oid = str(row.get("head_oid") or "").strip()
        if row.get("passed") is True and oid:
            by_oid[oid] = _telemetry.parse_gate_receipt_row(row)
    return by_oid


def _read_verified_gate_shas(repo_root: Path) -> set[str]:
    return set(cli_attr("_read_gate_receipt_map", _read_gate_receipt_map)(repo_root).keys())


def _is_worktree_clean_for_receipt(target_wt: Path) -> bool:
    st = subprocess.run(
        ["git", "-C", str(target_wt), "status", "--porcelain"],
        capture_output=True,
        text=True,
    )
    if st.returncode != 0:
        return False
    for ln in st.stdout.splitlines():
        if len(ln) < 4:
            continue
        raw_path = ln[3:].strip()
        candidates = [p.strip().strip('"') for p in raw_path.split(" -> ")]
        for cand in candidates:
            norm = cand.rstrip("/")
            if (
                norm
                and norm != ".agents/coordinator"
                and not norm.startswith(".agents/coordinator/")
            ):
                return False
    return True
