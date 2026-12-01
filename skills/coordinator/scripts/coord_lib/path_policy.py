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
from fnmatch import fnmatchcase
from pathlib import PurePosixPath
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
