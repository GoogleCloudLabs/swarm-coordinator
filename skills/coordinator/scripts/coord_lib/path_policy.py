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

"""Leaf path-matching, sensitive-path hard floor, and fast-track glob policy helpers."""

from __future__ import annotations

import re
import shlex
import subprocess
from fnmatch import fnmatchcase
from pathlib import Path, PurePosixPath
from typing import Any

DEFAULT_FAST_TRACK_GLOBS: tuple[str, ...] = (
    "[!.]*.md",
    "docs/**",
    "LICENSE",
    ".gitignore",
)

HARD_FLOOR_SENSITIVE_PATHS: tuple[str, ...] = (
    ".agents/coordinator/**",
    ".githooks/**",
)

DEFAULT_SENSITIVE_PATH_GLOBS: tuple[str, ...] = (
    "**/auth/**",
    "**/rbac/**",
    "**/permissions/**",
    "**/*auth*",
    "**/*acl*",
    "**/secrets/**",
    "**/*secret*",
    "**/*credential*",
    "**/*token*",
    "**/*.pem",
    "**/*.key",
    "**/migrations/**",
    "**/schema/**",
    "**/*.sql",
    "**/ddl/**",
    ".github/workflows/**",
    ".gitlab-ci.yml",
    "Jenkinsfile",
    ".circleci/**",
    "**/uv.lock",
    "**/poetry.lock",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/Cargo.lock",
    "**/go.sum",
    "**/Gemfile.lock",
    "**/composer.lock",
    "**/terraform/**",
    "**/*.tf",
    "**/*.tfvars",
    "**/k8s/**",
    "**/helm/**",
    "Dockerfile*",
    "docker-compose*.yml",
    *HARD_FLOOR_SENSITIVE_PATHS,
    "scripts/check.sh",
)

_UNSAFE_GATE_CHARS_RE = re.compile(r"[\\:*?\[\];&|$`<>]")

_LEGACY_BROAD_FAST_TRACK_EXACT: frozenset[str] = frozenset(
    {
        ".agents",
        ".agents/",
        ".agents/*",
        ".agents/**",
        ".agents/coordinator",
        ".agents/coordinator/",
        ".agents/coordinator/*",
        ".agents/coordinator/**",
        ".githooks",
        ".githooks/",
        ".githooks/*",
        ".githooks/**",
        ".github",
        ".github/",
        ".github/*",
        ".github/**",
        "**/*.md",
        "*.md",
        "**/*.mdx",
        "*.mdx",
        "**/*.rst",
        "*.rst",
        "**",
        "*",
        "**/*",
    }
)


def strip_dot_slash(path: str, *, strip_leading_slash: bool = False) -> str:
    """Strip leading `./` segments without stripping leading dots from dotfiles."""
    cleaned = str(path or "").strip()
    if strip_leading_slash:
        return re.sub(r"^(?:\./|/)+", "", cleaned)
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def matches_path_pattern(rel_path: str, pattern: str) -> bool:
    """Match a POSIX relative path against exact, `dir/**`, `**/glob`, or fnmatch patterns."""
    norm_path = strip_dot_slash(rel_path, strip_leading_slash=True)
    norm_pat = strip_dot_slash(pattern, strip_leading_slash=True)
    if not norm_path or not norm_pat:
        return False
    if norm_path == norm_pat:
        return True
    if norm_pat.endswith("/**"):
        prefix = norm_pat[:-3].rstrip("/")
        if norm_path == prefix or norm_path.startswith(f"{prefix}/"):
            return True
    if norm_pat.endswith("/"):
        prefix = norm_pat.rstrip("/")
        if norm_path == prefix or norm_path.startswith(f"{prefix}/"):
            return True
    if norm_pat.startswith("**/"):
        tail = norm_pat[3:]
        if matches_path_pattern(norm_path, tail):
            return True
    return fnmatchcase(norm_path, norm_pat)


def matches_any_pattern(rel_path: str, patterns: list[str] | tuple[str, ...]) -> bool:
    """Return True if `rel_path` matches at least one pattern in `patterns`."""
    return any(matches_path_pattern(rel_path, pat) for pat in patterns)


def extract_gate_command_script_path(gate_command: Any) -> str | None:
    """Return a repo-relative script path from `gate_command`, or None when not applicable."""
    if not isinstance(gate_command, str) or not gate_command.strip():
        return None
    try:
        tokens = shlex.split(gate_command)
    except ValueError:
        return None
    if not tokens:
        return None
    raw_tok = tokens[0].strip()
    if (
        not raw_tok
        or raw_tok.startswith(("/", "~"))
        or "/" not in raw_tok
        or _UNSAFE_GATE_CHARS_RE.search(raw_tok)
    ):
        return None
    cleaned = strip_dot_slash(raw_tok)
    if (
        not cleaned
        or cleaned.startswith("/")
        or cleaned.endswith("/")
        or cleaned in {".", ".."}
        or ".." in PurePosixPath(cleaned).parts
    ):
        return None
    return cleaned


def _union_hard_floor(patterns: list[str]) -> list[str]:
    out = list(patterns)
    for floor_pat in HARD_FLOOR_SENSITIVE_PATHS:
        if floor_pat not in out:
            out.append(floor_pat)
    return out


def resolve_effective_sensitive_paths(cfg: dict[str, Any] | None) -> list[str]:
    """Resolve effective `sensitive_paths` always unioned with the coordinator/hook hard floor."""
    conf = cfg or {}
    raw = conf.get("sensitive_paths")
    if isinstance(raw, (list, tuple)):
        if len(raw) == 0:
            return list(HARD_FLOOR_SENSITIVE_PATHS)
        cleaned = [str(p).strip() for p in raw if isinstance(p, str) and str(p).strip()]
        if cleaned:
            return _union_hard_floor(cleaned)

    defaults = list(DEFAULT_SENSITIVE_PATH_GLOBS)
    gate_script = extract_gate_command_script_path(conf.get("gate_command"))
    if gate_script and gate_script not in defaults:
        defaults.append(gate_script)
    return _union_hard_floor(defaults)


def is_effective_sensitive_path(rel_path: str, cfg: dict[str, Any] | None) -> bool:
    """Return True if `rel_path` matches effective `sensitive_paths` or the hard floor."""
    norm = strip_dot_slash(rel_path, strip_leading_slash=True)
    if not norm:
        return False
    return matches_any_pattern(norm, resolve_effective_sensitive_paths(cfg))


def is_path_fast_track_eligible(
    rel_path: str,
    cfg: dict[str, Any] | None,
    *,
    fast_track_globs: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Return True only if `rel_path` matches `fast_track_globs` and is not sensitive."""
    if is_effective_sensitive_path(rel_path, cfg):
        return False
    if fast_track_globs is not None:
        globs = [str(x) for x in fast_track_globs]
    else:
        raw = (cfg or {}).get("fast_track_globs")
        globs = [str(x) for x in raw] if isinstance(raw, (list, tuple)) else []
    return matches_any_pattern(rel_path, globs)


def find_legacy_fast_track_globs(
    fast_track_globs: list[str] | tuple[str, ...] | None,
) -> list[str]:
    """Return legacy broad patterns in `fast_track_globs` that match sensitive dot-directories."""
    if not fast_track_globs:
        return []
    found: list[str] = []
    for raw in fast_track_globs:
        pat = str(raw or "").strip()
        if not pat:
            continue
        norm = strip_dot_slash(pat, strip_leading_slash=True)
        is_legacy = norm in _LEGACY_BROAD_FAST_TRACK_EXACT or norm.startswith(
            (".agents/", ".githooks/", ".github/")
        )
        if is_legacy and pat not in found:
            found.append(pat)
    return found


def fast_track_globs_warnings(cfg: dict[str, Any] | None) -> list[str]:
    """Return config warnings when `fast_track_globs` retains legacy broad patterns."""
    raw = (cfg or {}).get("fast_track_globs")
    if not isinstance(raw, (list, tuple)):
        return []
    legacy = find_legacy_fast_track_globs([str(x) for x in raw])
    if not legacy:
        return []
    joined = ", ".join(legacy)
    return [
        f"fast_track_globs contains legacy broad pattern(s) ({joined}); sensitive paths are "
        f"never fast-tracked in code, and tighter defaults are {list(DEFAULT_FAST_TRACK_GLOBS)} "
        "(use '[!.]*.md' instead of '**/*.md' and omit '.agents/**')."
    ]


IGNORED_COORD_DIFF_PREFIX = ".agents/coordinator/runtime/"
IGNORED_COORD_DIFF_FILES: frozenset[str] = frozenset(
    {
        ".agents/coordinator/coordinator.local.json",
        ".agents/coordinator/nit-backlog.md",
        ".agents/coordinator/review-pitfalls.md.lock",
    }
)


def split_glob_patterns(raw: str) -> tuple[str, ...]:
    """Split a comma-separated glob string into trimmed non-empty patterns."""
    return tuple(p.strip() for p in str(raw or "").split(",") if p.strip())


def is_ignored_coord_diff_path(rel_path: str) -> bool:
    """Return True for coordinator runtime/local files excluded from diff policy lists."""
    norm = strip_dot_slash(rel_path, strip_leading_slash=True)
    return bool(
        norm and (norm.startswith(IGNORED_COORD_DIFF_PREFIX) or norm in IGNORED_COORD_DIFF_FILES)
    )


def parse_diff_name_status_lines(raw_output: str) -> tuple[list[tuple[str, str, str]], set[str]]:
    """Parse `git diff --name-status -M -C` output into `(code, old_p, new_p)` tuples."""
    entries: list[tuple[str, str, str]] = []
    seen_paths: set[str] = set()
    for line in raw_output.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        code = parts[0].strip()
        if not code:
            continue
        if code[0] in {"R", "C"} and len(parts) >= 3:
            old_p, new_p = parts[1].strip(), parts[2].strip()
            entries.append((code[0], old_p, new_p))
            seen_paths.update(p for p in (old_p, new_p) if p)
        elif len(parts) >= 2:
            rel_p = parts[1].strip()
            entries.append((code[0], rel_p, rel_p))
            if rel_p:
                seen_paths.add(rel_p)
    return entries, seen_paths


def collect_touched_paths(
    diff_entries: list[tuple[str, str, str]],
    *,
    include_ignored: bool = False,
) -> list[str]:
    """Return sorted paths touched by `diff_entries`, including both sides of renames/copies."""
    touched: set[str] = set()
    for code, old_p, new_p in diff_entries:
        tag = str(code or "")[:1]
        if tag in {"R", "C"}:
            candidates = (old_p, new_p)
        elif tag == "D":
            candidates = (old_p or new_p,)
        else:
            candidates = (new_p or old_p,)
        for path in candidates:
            if not path:
                continue
            if not include_ignored and is_ignored_coord_diff_path(path):
                continue
            touched.add(path)
    return sorted(touched)


def collect_changed_dest_paths(diff_entries: list[tuple[str, str, str]]) -> list[str]:
    """Return sorted non-ignored destination paths from `diff_entries`."""
    return sorted(
        {new_p for _, _, new_p in diff_entries if new_p and not is_ignored_coord_diff_path(new_p)}
    )


def evaluate_verify_gate_policy(
    diff_entries: list[tuple[str, str, str]],
    *,
    cfg: dict[str, Any],
    test_globs: list[str],
    fast_track_globs: list[str],
    assigned_patterns: list[str],
    locked_patterns: list[str],
    cli_gate_command: str | None,
    allow_peer_overlap: bool = False,
    exclusive_locked_patterns: list[str] | None = None,
) -> dict[str, Any]:
    """Evaluate path-based verify-gate policies from branch diff entries."""
    changed_files = collect_changed_dest_paths(diff_entries)
    touched_files = collect_touched_paths(diff_entries)

    deleted_tests: list[str] = []
    for code, old_p, new_p in diff_entries:
        if code == "D" and matches_any_pattern(old_p, test_globs):
            deleted_tests.append(old_p)
        elif (
            code == "R"
            and matches_any_pattern(old_p, test_globs)
            and not matches_any_pattern(new_p, test_globs)
        ):
            deleted_tests.append(old_p)
    deleted_test_files = sorted(set(deleted_tests))

    assigned_file_drift = (
        [
            p
            for p in touched_files
            if not matches_any_pattern(p, test_globs)
            and not matches_any_pattern(p, assigned_patterns)
        ]
        if assigned_patterns
        else []
    )
    locked_file_collisions = [
        p
        for p in touched_files
        if matches_any_pattern(p, exclusive_locked_patterns or [])
        or (
            matches_any_pattern(p, locked_patterns)
            and (not allow_peer_overlap or is_effective_sensitive_path(p, cfg))
        )
    ]

    all_diff_paths = collect_touched_paths(diff_entries, include_ignored=True)
    touches_sensitive = any(is_effective_sensitive_path(p, cfg) for p in all_diff_paths)
    fast_track_eligible = bool(
        touched_files
        and not deleted_test_files
        and not touches_sensitive
        and all(
            is_path_fast_track_eligible(p, cfg, fast_track_globs=fast_track_globs)
            for p in touched_files
        )
    )

    scoped_gate_pattern: str | None = None
    gate_cmd = cli_gate_command or str(cfg.get("gate_command") or "")
    raw_scoped_gates = cfg.get("scoped_gates")
    if touched_files and not cli_gate_command and isinstance(raw_scoped_gates, dict):
        for raw_pattern, fast_cmd in raw_scoped_gates.items():
            sub_patterns = list(split_glob_patterns(str(raw_pattern)))
            cmd_str = str(fast_cmd or "").strip()
            if not sub_patterns or not cmd_str:
                continue
            if all(matches_any_pattern(p, sub_patterns) for p in touched_files):
                scoped_gate_pattern = str(raw_pattern)
                gate_cmd = cmd_str
                break

    return {
        "changed_files": changed_files,
        "touched_files": touched_files,
        "deleted_test_files": deleted_test_files,
        "assigned_file_drift": assigned_file_drift,
        "locked_file_collisions": locked_file_collisions,
        "fast_track_eligible": fast_track_eligible,
        "scoped_gate_pattern": scoped_gate_pattern,
        "gate_command": gate_cmd,
    }


WORKTREE_SYMLINK_EXCLUDES = (".venv", "venv", "node_modules")
WORKTREE_SYMLINK_EXCLUDE_HEADER = "# swarm-coordinator worktree dependency symlinks"


def ensure_worktree_symlink_excludes(repo_root: Path) -> None:
    """Ensure trailing-slash-free excludes so symlinked envs stay untracked-clean."""
    gd = subprocess.run(
        ["git", "-C", str(repo_root), "rev-parse", "--git-common-dir"],
        capture_output=True,
        text=True,
        check=False,
    )
    if gd.returncode != 0 or not gd.stdout.strip():
        return
    common_dir = Path(gd.stdout.strip())
    if not common_dir.is_absolute():
        common_dir = (repo_root / common_dir).resolve()
    exclude_path = common_dir / "info" / "exclude"
    try:
        exclude_path.parent.mkdir(parents=True, exist_ok=True)
        existing_text = exclude_path.read_text(encoding="utf-8") if exclude_path.exists() else ""
        existing_lines = {ln.strip() for ln in existing_text.splitlines()}
        missing = [entry for entry in WORKTREE_SYMLINK_EXCLUDES if entry not in existing_lines]
        if not missing:
            return
        prefix = "" if not existing_text or existing_text.endswith("\n") else "\n"
        block_lines = (
            [WORKTREE_SYMLINK_EXCLUDE_HEADER, *missing]
            if WORKTREE_SYMLINK_EXCLUDE_HEADER not in existing_lines
            else missing
        )
        exclude_path.write_text(
            existing_text + prefix + "\n".join(block_lines) + "\n",
            encoding="utf-8",
        )
    except OSError:
        return
