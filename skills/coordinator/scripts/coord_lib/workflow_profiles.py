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

"""Workflow profiles, the review surface, and the structural checks `verify-gate` runs.

Holds the defaults for `workflow_profile`, `review_surface`, `protected_wiring_files`,
`max_unit_lines`, `forbid_barrel_files` and `require_agent_unit_headers`, checks them for
`info`, writes the `init --profile` preset and the starter `AGENTS.md`, and checks a branch
diff against the structural rules those settings turn on. A setting that cannot be used
refuses the gate rather than turning its check off. This module never imports
`coord_lib.config`, so `config.py` can import it for its defaults.
"""

from __future__ import annotations

import argparse
import ast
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

WORKFLOW_PROFILE_DEFAULTS: dict[str, Any] = {
    "workflow_profile": "traditional",
    "review_surface": "github",
    "protected_wiring_files": [],
    "max_unit_lines": None,
    "forbid_barrel_files": False,
    "require_agent_unit_headers": False,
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


def _resolve_flag(key: str, raw: Any) -> tuple[Any, str | None]:
    if raw is _MISSING:
        return False, None
    if not isinstance(raw, bool):
        return raw, f"{key} must be true or false (got {raw!r})."
    return raw, None


def resolve_workflow_settings(cfg: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str]]:
    """(values, errors by key). An invalid value is kept as given so `info` shows it."""
    resolved = {
        "workflow_profile": _resolve_enum(cfg, "workflow_profile", WORKFLOW_PROFILES),
        "review_surface": _resolve_enum(cfg, "review_surface", REVIEW_SURFACES),
        "protected_wiring_files": _resolve_wiring(cfg.get("protected_wiring_files", _MISSING)),
        "max_unit_lines": _resolve_max_unit_lines(cfg.get("max_unit_lines", _MISSING)),
        **{
            key: _resolve_flag(key, cfg.get(key, _MISSING))
            for key in ("forbid_barrel_files", "require_agent_unit_headers")
        },
    }
    values = {key: value for key, (value, _err) in resolved.items()}
    errors = {key: err for key, (_value, err) in resolved.items() if err}
    return values, errors


def apply_workflow_profile_info(payload: dict[str, Any], cfg: dict[str, Any]) -> None:
    """Add the six workflow settings, and a warning for each one that cannot be used."""
    values, errors = resolve_workflow_settings(cfg)
    payload.update(values)
    payload["config_warnings"] = list(payload.get("config_warnings") or []) + list(errors.values())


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
    if wiring and not allow_wiring:
        findings += [
            _finding(p, "protected_wiring_edit", f"{p} is a protected wiring file "
                     "(pass --allow-wiring-edit only when the ticket is about this wiring)")
            for p in collect_touched_paths(diff_entries)
            if matches_any_pattern(p, wiring)
        ]  # fmt: skip
    forbid_barrels = values["forbid_barrel_files"] is True
    need_headers = values["require_agent_unit_headers"] is True
    cap = None if "max_unit_lines" in errors else values["max_unit_lines"]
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
                barrel = name in BARREL_FILE_NAMES or _is_python_barrel(text)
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
