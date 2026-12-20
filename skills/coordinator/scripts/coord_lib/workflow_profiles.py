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

"""Workflow profiles, Level-2 agent-optimized settings, and structural `verify-gate` checks.

Holds the defaults for `workflow_profile`, `review_surface`, `protected_wiring_files`,
`max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`,
`semantic_graph_path`, `semantic_graph_check_cmd`, `capsule_test_cmd`, `unattended`,
`quota_fallback_models`, and `quota_threshold_pct`, checks them for `info`, writes the
`init --profile` preset and the starter `AGENTS.md`, auto-detects `.agent/graph.json`,
formats `capsule_test_cmd`, and checks a branch diff against the structural rules those
settings turn on. A setting that cannot be used refuses the gate rather than turning its
check off. This module never imports `coord_lib.config`, so `config.py` can import it for
its defaults.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import shlex
import subprocess
import sys
from pathlib import Path, PurePosixPath
from typing import Any

from coord_lib.gate_settings import resolve_gate_budget
from coord_lib.path_policy import (
    collect_touched_paths,
    is_ignored_coord_diff_path,
    matches_any_pattern,
    strip_dot_slash,
)

DEFAULT_SEMANTIC_GRAPH_PATH = ".agent/graph.json"
SHARDED_SEMANTIC_GRAPH_INDEX = ".agent/graph.index.json"
DEFAULT_FACADE_MAX_LINES = 150
_SAFE_CAPSULE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_CAPSULE_PLACEHOLDERS = ("<name>", "{capsule}", "{name}")

WORKFLOW_PROFILE_DEFAULTS: dict[str, Any] = {
    "workflow_profile": "traditional",
    "review_surface": "github",
    "protected_wiring_files": [],
    "max_unit_lines": None,
    "forbid_barrel_files": False,
    "require_agent_unit_headers": False,
    "semantic_graph_path": DEFAULT_SEMANTIC_GRAPH_PATH,
    "semantic_graph_check_cmd": None,
    "capsule_test_cmd": None,
    "unattended": False,
    "quota_fallback_models": [],
    "quota_threshold_pct": None,
}
WORKFLOW_PROFILES = ("traditional", "agent_optimized")
REVIEW_SURFACES = ("github", "coordinator_ui")
INIT_PROFILE_CHOICES = ("traditional", "agent-optimized")
PROFILE_PRESETS: dict[str, dict[str, Any]] = {
    "traditional": {
        "workflow_profile": "traditional",
        "delivery_mode": "github_pr",
        "review_surface": "github",
    },
    "agent_optimized": {
        "workflow_profile": "agent_optimized",
        "delivery_mode": "wave_preview",
        "review_surface": "coordinator_ui",
        "gate_budget_seconds": 60,
        "gate_budget_mode": "fail",
        "max_unit_lines": 150,
        "forbid_barrel_files": True,
        "require_agent_unit_headers": True,
        "auto_merge": False,
    },
}
STRUCTURAL_KEYS = (
    "protected_wiring_files",
    "max_unit_lines",
    "forbid_barrel_files",
    "require_agent_unit_headers",
    "capsule_test_cmd",
)
AGENTS_MD = "AGENTS.md"
AGENTS_TEMPLATE = Path(__file__).resolve().parents[2] / "templates" / "AGENTS.starter.md"
AGENT_UNIT_MARKER = "AGENT_UNIT:"
BARREL_FILE_NAMES = frozenset({"index.ts", "index.tsx"})
# Files written in a programming language. Only these are production units: a header line
# or a line cap means nothing for Markdown, JSON or images.
SOURCE_SUFFIXES = frozenset(
    {
        ".py", ".pyi", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts",
        ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".rb", ".php", ".cs", ".swift",
        ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".m", ".mm", ".sh", ".bash", ".zsh",
        ".lua", ".dart", ".ex", ".exs", ".erl", ".clj", ".vue", ".svelte",
    }
)  # fmt: skip
_MISSING = object()


def _resolve_enum(
    cfg: dict[str, Any], key: str, options: tuple[str, ...]
) -> tuple[Any, str | None]:
    """(value, error). Missing or blank means the default, so blank never turns it off."""
    default = WORKFLOW_PROFILE_DEFAULTS[key]
    raw = cfg.get(key)
    if raw is None:
        return default, None
    if not isinstance(raw, str):
        return raw, f"{key} must be one of {', '.join(options)} (got {raw!r})."
    norm = raw.strip().lower()
    if not norm:
        return default, None
    if norm not in options:
        return raw, f"{key} {raw!r} is unknown; use one of {', '.join(options)}."
    return norm, None


def _resolve_wiring(raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING:
        return [], None
    error = "protected_wiring_files must be a list of non-blank repo-relative paths or globs"
    if not isinstance(raw, list):
        return raw, f"{error} (got {raw!r})."
    clean: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            return raw, f"{error} (bad entry {item!r})."
        clean.append(strip_dot_slash(item.strip()))
    return clean, None


def _resolve_max_unit_lines(raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING or raw is None:
        return None, None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        return raw, f"max_unit_lines must be null or a positive integer (got {raw!r})."
    return raw, None


def _resolve_flag(key: str, raw: Any, *, fail_closed_false: bool = False) -> tuple[Any, str | None]:
    if raw is _MISSING:
        return False, None
    if not isinstance(raw, bool):
        return (False if fail_closed_false else raw), f"{key} must be true or false (got {raw!r})."
    return raw, None


def _resolve_semantic_graph_path(raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING or raw is None:
        return DEFAULT_SEMANTIC_GRAPH_PATH, None
    error = "semantic_graph_path must be null or a safe non-blank repo-relative path"
    if not isinstance(raw, str) or not raw.strip():
        return raw, f"{error} (got {raw!r})."
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return raw, f"{error} (got {raw!r})."
    cleaned = raw.strip()
    if (
        cleaned.startswith(("/", "~"))
        or "\\" in cleaned
        or cleaned.endswith("/")
        or (len(cleaned) >= 2 and cleaned[0].isalpha() and cleaned[1] == ":")
    ):
        return raw, f"{error} (got {raw!r})."
    norm = strip_dot_slash(cleaned)
    raw_parts = norm.split("/") if norm else []
    if (
        not norm
        or norm.startswith("/")
        or norm.endswith("/")
        or any(part in ("", ".", "..") for part in raw_parts)
    ):
        return raw, f"{error} (got {raw!r})."
    return norm, None


def _resolve_optional_command(key: str, raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING or raw is None:
        return None, None
    if not isinstance(raw, str) or not raw.strip():
        return raw, f"{key} must be null or a non-blank command string (got {raw!r})."
    return raw.strip(), None


def _resolve_quota_fallback_models(raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING or raw is None:
        return [], None
    error = "quota_fallback_models must be a list of non-blank model IDs or labels"
    if not isinstance(raw, list):
        return raw, f"{error} (got {raw!r})."
    clean: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            return raw, f"{error} (bad entry {item!r})."
        norm = item.strip()
        key = norm.lower()
        if key not in seen:
            seen.add(key)
            clean.append(norm)
    return clean, None


def _resolve_quota_threshold_pct(raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING or raw is None:
        return None, None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1 or raw > 100:
        return (
            raw,
            f"quota_threshold_pct must be null or an integer between 1 and 100 (got {raw!r}).",
        )
    return raw, None


def resolve_workflow_settings(cfg: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str]]:
    """(values, errors by key). Invalid `unattended` stays False fail-closed."""
    resolved = {
        "workflow_profile": _resolve_enum(cfg, "workflow_profile", WORKFLOW_PROFILES),
        "review_surface": _resolve_enum(cfg, "review_surface", REVIEW_SURFACES),
        "protected_wiring_files": _resolve_wiring(cfg.get("protected_wiring_files", _MISSING)),
        "max_unit_lines": _resolve_max_unit_lines(cfg.get("max_unit_lines", _MISSING)),
        **{
            key: _resolve_flag(key, cfg.get(key, _MISSING))
            for key in ("forbid_barrel_files", "require_agent_unit_headers")
        },
        "semantic_graph_path": _resolve_semantic_graph_path(
            cfg.get("semantic_graph_path", _MISSING)
        ),
        "semantic_graph_check_cmd": _resolve_optional_command(
            "semantic_graph_check_cmd", cfg.get("semantic_graph_check_cmd", _MISSING)
        ),
        "capsule_test_cmd": _resolve_optional_command(
            "capsule_test_cmd", cfg.get("capsule_test_cmd", _MISSING)
        ),
        "unattended": _resolve_flag(
            "unattended", cfg.get("unattended", _MISSING), fail_closed_false=True
        ),
        "quota_fallback_models": _resolve_quota_fallback_models(
            cfg.get("quota_fallback_models", _MISSING)
        ),
        "quota_threshold_pct": _resolve_quota_threshold_pct(
            cfg.get("quota_threshold_pct", _MISSING)
        ),
    }
    values = {key: value for key, (value, _err) in resolved.items()}
    errors = {key: err for key, (_value, err) in resolved.items() if err}
    return values, errors


def resolve_semantic_graph_settings(cfg: dict[str, Any]) -> tuple[str, str | None, list[str]]:
    """Return `(semantic_graph_path, semantic_graph_check_cmd, errors)` for `verify-wave`."""
    values, errors = resolve_workflow_settings(cfg)
    graph_errors = [
        errors[k] for k in ("semantic_graph_path", "semantic_graph_check_cmd") if k in errors
    ]
    path = (
        DEFAULT_SEMANTIC_GRAPH_PATH
        if "semantic_graph_path" in errors
        else str(values["semantic_graph_path"])
    )
    cmd = None if "semantic_graph_check_cmd" in errors else values["semantic_graph_check_cmd"]
    return path, cmd, graph_errors


def resolve_quota_fallback_settings(
    cfg: dict[str, Any],
) -> tuple[list[str], int | None, list[str]]:
    """Return `(quota_fallback_models, quota_threshold_pct, errors)` for `models`."""
    values, errors = resolve_workflow_settings(cfg)
    quota_errors = [
        errors[k] for k in ("quota_fallback_models", "quota_threshold_pct") if k in errors
    ]
    fb_models = (
        [] if "quota_fallback_models" in errors else list(values["quota_fallback_models"] or [])
    )
    threshold = None if "quota_threshold_pct" in errors else values["quota_threshold_pct"]
    return fb_models, threshold, quota_errors


def _read_json_graph_file(repo_root: Path, rel_path: str) -> tuple[bool, str | None]:
    """Return `(is_valid_present, warning)`. Escapes, bad symlinks, or corrupt JSON fail closed."""
    target = repo_root / rel_path
    if not target.exists() and not target.is_symlink():
        return False, None
    try:
        root_real = repo_root.resolve(strict=True)
        target_real = target.resolve(strict=True)
        target_real.relative_to(root_real)
    except (OSError, ValueError):
        return (
            False,
            f"semantic_graph_path {rel_path!r} resolves outside the repository or is a broken "
            "symlink; refusing to read.",
        )
    if not target_real.is_file():
        return (
            False,
            f"semantic_graph_path {rel_path!r} exists but is not a readable regular file.",
        )
    try:
        parsed = json.loads(target_real.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        return (
            False,
            f"semantic_graph_path {rel_path!r} exists but could not be read or parsed as JSON "
            f"({exc}).",
        )
    if not isinstance(parsed, (dict, list)):
        return (
            False,
            f"semantic_graph_path {rel_path!r} must contain a JSON object or array.",
        )
    return True, None


def detect_semantic_graph(repo_root: Path, cfg: dict[str, Any]) -> dict[str, Any]:
    """Auto-detect `.agent/graph.json` (or 2-tier `.agent/graph.index.json`) in `repo_root`."""
    empty: dict[str, Any] = {
        "semantic_graph_present": False,
        "semantic_graph_detected_path": None,
        "semantic_graph_sharded": False,
        "semantic_graph_orientation": None,
        "semantic_graph_warning": None,
    }
    values, errors = resolve_workflow_settings(cfg)
    if "semantic_graph_path" in errors:
        return empty
    configured = str(values["semantic_graph_path"])
    candidates = [configured]
    if configured == DEFAULT_SEMANTIC_GRAPH_PATH:
        candidates.append(SHARDED_SEMANTIC_GRAPH_INDEX)
    for rel_path in candidates:
        valid, warning = _read_json_graph_file(repo_root, rel_path)
        if warning:
            return {**empty, "semantic_graph_warning": warning}
        if valid:
            sharded = PurePosixPath(rel_path).name == "graph.index.json"
            if sharded:
                orientation = (
                    f"Turn-1 orientation: read `{rel_path}` first on Turn 1 to locate relevant "
                    "domains, then load only matching `.agent/graphs/<domain>.json` shard(s) "
                    "instead of scanning directories."
                )
            else:
                orientation = (
                    f"Turn-1 orientation: read `{rel_path}` first on Turn 1 to locate relevant "
                    "units, contracts, and tests instead of scanning directories."
                )
            return {
                "semantic_graph_present": True,
                "semantic_graph_detected_path": rel_path,
                "semantic_graph_sharded": sharded,
                "semantic_graph_orientation": orientation,
                "semantic_graph_warning": None,
            }
    return empty


def resolve_capsule_test_command(
    cfg: dict[str, Any], capsule_name: str
) -> tuple[str | None, str | None]:
    """Safely format `capsule_test_cmd` for `capsule_name`, rejecting unsafe names."""
    values, errors = resolve_workflow_settings(cfg)
    if "capsule_test_cmd" in errors:
        return None, errors["capsule_test_cmd"]
    template = values["capsule_test_cmd"]
    if template is None:
        return None, None
    raw_name = str(capsule_name or "").strip() if isinstance(capsule_name, str) else ""
    if not raw_name or raw_name.startswith(("/", "~")) or "\\" in raw_name:
        return None, f"Invalid capsule name {capsule_name!r}: expected safe relative name."
    segments = raw_name.split("/")
    if not segments or any(
        seg in {"", ".", ".."} or not _SAFE_CAPSULE_SEGMENT_RE.fullmatch(seg) for seg in segments
    ):
        return None, f"Invalid capsule name {capsule_name!r}: unsafe path or shell characters."
    quoted = shlex.quote(raw_name)
    for placeholder in _CAPSULE_PLACEHOLDERS:
        if placeholder in template:
            return template.replace(placeholder, quoted), None
    return f"{template} {quoted}", None


def detect_touched_capsules(touched_paths: list[str]) -> list[str]:
    """Return sorted capsule names touched under `units/<name>/` or `units/<domain>/<name>/`."""
    unit_parts = [
        PurePosixPath(strip_dot_slash(p)).parts
        for p in touched_paths
        if strip_dot_slash(p).startswith("units/")
    ]
    flat = {parts[1] for parts in unit_parts if len(parts) == 3 and parts[0] == "units"}
    capsules = set(flat)
    for parts in unit_parts:
        if len(parts) >= 4 and parts[0] == "units" and parts[1] not in flat:
            capsules.add(f"{parts[1]}/{parts[2]}")
    return sorted(capsules)


def apply_workflow_profile_info(
    payload: dict[str, Any], cfg: dict[str, Any], *, repo_root: Path | None = None
) -> None:
    """Add workflow/Level-2 settings, semantic graph detection, and config warnings to `info`."""
    values, errors = resolve_workflow_settings(cfg)
    payload.update(values)
    warnings = list(payload.get("config_warnings") or []) + list(errors.values())
    root = repo_root
    if root is None and payload.get("repo_root"):
        root = Path(str(payload["repo_root"]))
    if root is not None:
        graph = detect_semantic_graph(root, cfg)
        payload["semantic_graph_present"] = graph["semantic_graph_present"]
        payload["semantic_graph_detected_path"] = graph["semantic_graph_detected_path"]
        payload["semantic_graph_sharded"] = graph["semantic_graph_sharded"]
        payload["semantic_graph_orientation"] = graph["semantic_graph_orientation"]
        if graph["semantic_graph_warning"]:
            warnings.append(graph["semantic_graph_warning"])
    payload["config_warnings"] = warnings


def _profile_key(args: argparse.Namespace) -> str:
    return str(getattr(args, "profile", None) or "traditional").replace("-", "_")


def init_profile_preset(args: argparse.Namespace) -> dict[str, Any]:
    """The settings `init --profile` writes into a new `coordinator.json`."""
    return dict(PROFILE_PRESETS[_profile_key(args)])


def finish_init_profile(
    repo_root: Path,
    args: argparse.Namespace,
    wrote_config: bool,
    created: list[str],
    skipped: list[str],
) -> dict[str, Any]:
    """Write the starter AGENTS.md for the agent-optimized profile; never replace one.

    Returns the profile fields for the `init` payload. A profile asked for on a project
    whose settings file was kept is not applied, and the reply says how to apply it.
    """
    profile = _profile_key(args)
    if profile == "agent_optimized":
        agents_path = repo_root / AGENTS_MD
        if agents_path.exists() or agents_path.is_symlink():
            skipped.append(AGENTS_MD)
        else:
            agents_path.write_text(AGENTS_TEMPLATE.read_text(encoding="utf-8"), encoding="utf-8")
            created.append(AGENTS_MD)
    if getattr(args, "profile", None) and not wrote_config:
        print(
            f"NOTE (profile): the existing settings file was kept, so the {profile} preset "
            "was not written. Run init again with --force to write it.",
            file=sys.stderr,
        )
    return {"workflow_profile": profile, "profile_applied": wrote_config}


def is_production_source(rel_path: str, cfg: dict[str, Any]) -> bool:
    """A source file that is not a test, not generated and not coordinator state."""
    if PurePosixPath(rel_path).suffix.lower() not in SOURCE_SUFFIXES:
        return False
    if is_ignored_coord_diff_path(rel_path):
        return False
    test_globs = [str(x) for x in (cfg.get("test_file_globs") or [])]
    raw_generated = cfg.get("generated_file_globs")
    generated = [str(x) for x in raw_generated] if isinstance(raw_generated, list) else []
    return not matches_any_pattern(rel_path, test_globs + generated)


def _read_new_side(worktree: Path, rel_path: str, head_ref: str, pin_to_head: bool) -> str | None:
    """The file as the branch has it, or None when it cannot be read."""
    if pin_to_head:
        proc = subprocess.run(
            ["git", "-C", str(worktree), "show", f"{head_ref}:{rel_path}"],
            capture_output=True,
        )
        if proc.returncode != 0:
            return None
        raw = proc.stdout
    else:
        try:
            raw = (worktree / rel_path).read_bytes()
        except OSError:
            return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _path_exists_in_tree(worktree: Path, rel_path: str, head_ref: str, pin_to_head: bool) -> bool:
    """True when `rel_path` exists as a file on the inspected side (fail-closed False)."""
    if pin_to_head:
        proc = subprocess.run(
            ["git", "-C", str(worktree), "cat-file", "-e", f"{head_ref}:{rel_path}"],
            capture_output=True,
        )
        return proc.returncode == 0
    return (worktree / rel_path).is_file()


def _has_child_subpackage(worktree: Path, pkg_dir: str, head_ref: str, pin_to_head: bool) -> bool:
    """True when `pkg_dir` contains any child `__init__.py` (or tree cannot be read)."""
    self_init = f"{pkg_dir}/__init__.py"
    if pin_to_head:
        proc = subprocess.run(
            ["git", "-C", str(worktree), "ls-tree", "-r", "--name-only", head_ref, "--", pkg_dir],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            return True
        for raw_line in proc.stdout.splitlines():
            rel = raw_line.strip()
            if rel and rel != self_init and PurePosixPath(rel).name == "__init__.py":
                return True
        return False
    target_dir = worktree / pkg_dir
    if not target_dir.is_dir():
        return True
    try:
        for child in target_dir.rglob("__init__.py"):
            rel = child.relative_to(worktree).as_posix()
            if rel != self_init:
                return True
    except OSError:
        return True
    return False


def _is_python_barrel(text: str) -> bool:
    """True when an `__init__.py` imports or sets `__all__`; raises SyntaxError if unparsable."""
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            return True
        if isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
                return True
    return False


def _is_local_sibling_reexport_only(text: str) -> bool:
    """True when every import in `text` is a direct sibling relative import (`from .mod ...`)."""
    tree = ast.parse(text)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            return False
        if isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module == "__future__":
                continue
            if node.level != 1 or not node.module or "." in node.module:
                return False
    return True


def _is_allowed_python_leaf_facade(
    *,
    rel_path: str,
    text: str,
    worktree: Path,
    head_ref: str,
    pin_to_head: bool,
    facade_cap: int,
    deleted_or_moved_sources: set[str],
) -> bool:
    """Allow small `<=cap` Python leaf subpackage or strangler-fig `__init__.py` facades."""
    if len(text.splitlines()) > facade_cap:
        return False
    if not _is_local_sibling_reexport_only(text):
        return False
    pkg_dir = PurePosixPath(rel_path).parent
    pkg_dir_str = pkg_dir.as_posix()
    if not pkg_dir_str or pkg_dir_str == ".":
        return False
    parent_dir = pkg_dir.parent
    is_subpackage = parent_dir.as_posix() != "." and _path_exists_in_tree(
        worktree, f"{parent_dir.as_posix()}/__init__.py", head_ref, pin_to_head
    )
    is_capsule_pkg = pkg_dir.parts[0] == "units" and len(pkg_dir.parts) in {2, 3}
    is_strangler_conversion = f"{pkg_dir_str}.py" in deleted_or_moved_sources
    if not (is_subpackage or is_capsule_pkg or is_strangler_conversion):
        return False
    return not _has_child_subpackage(worktree, pkg_dir_str, head_ref, pin_to_head)


def _has_unit_header(text: str) -> bool:
    lines = text.splitlines()
    first = lines[0] if lines else ""
    if first.startswith("#!"):
        first = lines[1] if len(lines) > 1 else ""
    return AGENT_UNIT_MARKER in first


def _finding(path: str, kind: str, detail: str) -> dict[str, Any]:
    return {"path": path, "kind": kind, "detail": detail}


def check_structure(
    args: argparse.Namespace,
    cfg: dict[str, Any],
    worktree: Path,
    diff_entries: list[tuple[str, str, str]],
    head_ref: str,
    pin_to_head: bool,
) -> dict[str, Any]:
    """The structural facts `verify-gate` reports, before its command runs."""
    values, errors = resolve_workflow_settings(cfg)
    findings = [
        _finding("", "invalid_setting", errors[key]) for key in STRUCTURAL_KEYS if key in errors
    ]
    allow_wiring = bool(getattr(args, "allow_wiring_edit", False))
    wiring = [] if "protected_wiring_files" in errors else values["protected_wiring_files"]
    touched = collect_touched_paths(diff_entries)
    if wiring and not allow_wiring:
        findings += [
            _finding(p, "protected_wiring_edit", f"{p} is a protected wiring file "
                     "(pass --allow-wiring-edit only when the ticket is about this wiring)")
            for p in touched
            if matches_any_pattern(p, wiring)
        ]  # fmt: skip
    forbid_barrels = values["forbid_barrel_files"] is True
    need_headers = values["require_agent_unit_headers"] is True
    cap = None if "max_unit_lines" in errors else values["max_unit_lines"]
    facade_cap = cap if cap is not None else DEFAULT_FACADE_MAX_LINES
    deleted_or_moved_sources = {
        old_p for code, old_p, _ in diff_entries if str(code or "")[:1] in {"D", "R"} and old_p
    }
    unit_findings: list[dict[str, Any]] = []
    for code, old_p, new_p in diff_entries:
        tag = str(code or "")[:1]
        if tag == "D" or not new_p or not is_production_source(new_p, cfg):
            continue
        name = PurePosixPath(new_p).name
        is_new = tag in {"A", "C"}
        renamed_into_barrel = tag == "R" and PurePosixPath(old_p).name != name
        barrel_candidate = forbid_barrels and (is_new or renamed_into_barrel)
        barrel_candidate = barrel_candidate and (name in BARREL_FILE_NAMES or name == "__init__.py")
        if not (barrel_candidate or (need_headers and is_new) or cap is not None):
            continue
        text = _read_new_side(worktree, new_p, head_ref, pin_to_head)
        if text is None:
            findings.append(_finding(new_p, "unreadable_file", f"{new_p} could not be read."))
            continue
        if barrel_candidate:
            try:
                if name in BARREL_FILE_NAMES:
                    barrel = True
                elif _is_python_barrel(text):
                    barrel = not _is_allowed_python_leaf_facade(
                        rel_path=new_p,
                        text=text,
                        worktree=worktree,
                        head_ref=head_ref,
                        pin_to_head=pin_to_head,
                        facade_cap=facade_cap,
                        deleted_or_moved_sources=deleted_or_moved_sources,
                    )
                else:
                    barrel = False
            except (SyntaxError, ValueError):
                findings.append(_finding(new_p, "unreadable_file", f"{new_p} could not be parsed."))
                continue
            if barrel:
                findings.append(
                    _finding(new_p, "barrel_file", f"{new_p} is a new re-export barrel file.")
                )
        if need_headers and is_new and text.strip() and not _has_unit_header(text):
            findings.append(
                _finding(
                    new_p,
                    "missing_agent_unit_header",
                    f"{new_p} must start with an {AGENT_UNIT_MARKER} header on line 1.",
                )
            )
        line_count = len(text.splitlines())
        if cap is not None and line_count > cap:
            unit_findings.append({"path": new_p, "lines": line_count, "max_unit_lines": cap})
    mode = "fail" if resolve_gate_budget(cfg)[1] == "fail" else "warn"
    findings.sort(key=lambda f: (f["kind"], f["path"]))
    unit_findings.sort(key=lambda f: f["path"])
    return {
        "structural_findings": findings,
        "unit_line_findings": unit_findings,
        "unit_lines_mode": mode,
        "wiring_edit_allowed": allow_wiring,
        "structural_failed": bool(findings or (unit_findings and mode == "fail")),
        "capsule_test_cmd": None if "capsule_test_cmd" in errors else values["capsule_test_cmd"],
        "touched_capsules": detect_touched_capsules(touched),
    }


def text_lines(structure: dict[str, Any]) -> list[str]:
    """Lines `verify-gate` prints in text mode about the structural checks."""
    lines = [
        f"structural_findings: {f['path'] or 'settings'} {f['detail']}"
        for f in structure.get("structural_findings") or []
    ]
    verdict = "failing the gate" if structure.get("unit_lines_mode") == "fail" else "warn only"
    lines += [
        f"WARNING: {f['path']} has {f['lines']} lines, over max_unit_lines "
        f"{f['max_unit_lines']} ({verdict})."
        for f in structure.get("unit_line_findings") or []
    ]
    return lines
