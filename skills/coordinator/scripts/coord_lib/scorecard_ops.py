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

"""Scorecard CLI, operator actions, area labeling, pitfalls, and project data audit."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.backlog import (
    _config_str_list,
    _extract_mentioned_files,
    _list_tracked_repo_files,
    load_command_tickets,
    load_local_markdown_tickets,
    split_code_and_reference_files,
)
from coord_lib.config import (
    BOUNCE_ORIGIN_BUCKETS,
    DEFAULT_CONFIG,
    DEFAULT_PITFALLS_REL,
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    UTC,
    GraphQLRateLimitError,
    _is_graphql_rate_limit_error,
    _observe_graphql_rate_limit,
    _probe_graphql_budget_if_needed,
    _record_graphql_cooldown,
    _resolve_graphql_min_remaining,
    _runtime_context,
    _strip_dot_slash,
    discover_repo_root,
    gh_rest_json,
    gql,
    matches_any_pattern,
    read_gh_meta_cache,
    resolve_backlog_source,
    resolve_pitfalls_path,
    run_gh_cli,
)

AREA_TAG_RE = re.compile(
    r"(?:\[\s*)?\barea:([a-z0-9][a-z0-9_-]*)\b(?:\s*\])?",
    re.IGNORECASE,
)
GLOBAL_HEADING_HINTS: tuple[str, ...] = (
    "global",
    "general",
    "common",
    "secret",
    "scrub",
    "gitleaks",
    "security",
    "git",
    "worktree",
    "venv",
    "cleanup",
    "module constant",
    "setting",
    "hygiene",
)


def _normalize_area_slug(raw: str) -> str:
    cleaned = raw.strip().lower()
    if cleaned.startswith("area:"):
        cleaned = cleaned[5:]
    cleaned = re.sub(r"[\s_]+", "-", cleaned).strip("-")
    return cleaned


def filter_pitfalls_markdown(
    markdown_text: str,
    areas: list[str],
    *,
    include_all: bool = False,
) -> dict[str, Any]:
    """Return global/cross-cutting sections + sections/bullets matching requested area:* slugs."""
    requested_slugs = {_normalize_area_slug(a) for a in areas if _normalize_area_slug(a)} - {"all"}

    lines = markdown_text.splitlines()
    preamble: list[str] = []
    raw_sections: list[tuple[str, list[str]]] = []
    cur_heading: str | None = None
    cur_body: list[str] = []

    for ln in lines:
        if ln.startswith("## "):
            if cur_heading is not None:
                raw_sections.append((cur_heading, cur_body))
            cur_heading = ln
            cur_body = []
        else:
            if cur_heading is None:
                preamble.append(ln)
            else:
                cur_body.append(ln)
    if cur_heading is not None:
        raw_sections.append((cur_heading, cur_body))

    if include_all or not requested_slugs:
        return {
            "filtered": False,
            "sections_kept": len(raw_sections),
            "sections_total": len(raw_sections),
            "markdown": markdown_text,
        }

    kept_chunks: list[str] = []
    preamble_str = "\n".join(preamble).strip()
    if preamble_str:
        kept_chunks.append(preamble_str)

    sections_kept = 0
    for heading_line, body_lines in raw_sections:
        heading_tags = {
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(heading_line)
        }
        heading_clean = AREA_TAG_RE.sub("", heading_line[3:]).strip().lower()
        heading_words = re.sub(r"[^a-z0-9]+", " ", heading_clean).strip()

        section_is_global = "global" in heading_tags or (
            not heading_tags and any(hint in heading_clean for hint in GLOBAL_HEADING_HINTS)
        )
        section_matches_area = bool(heading_tags & requested_slugs)
        if not section_matches_area and not heading_tags:
            for slug in requested_slugs:
                phrase = slug.replace("-", " ")
                if phrase and re.search(rf"\b{re.escape(phrase)}\b", heading_words):
                    section_matches_area = True
                    break

        # Group body into bullet blocks (`- ` / `* `) or standalone prose lines
        blocks: list[tuple[bool, list[str]]] = []
        for bln in body_lines:
            stripped = bln.lstrip()
            if stripped.startswith("- ") or stripped.startswith("* "):
                blocks.append((True, [bln]))
            elif blocks and blocks[-1][0] and (bln.startswith("  ") or bln.startswith("\t")):
                blocks[-1][1].append(bln)
            elif stripped:
                blocks.append((False, [bln]))

        kept_block_lines: list[str] = []
        for is_bullet, blk_lines in blocks:
            blk_text = "\n".join(blk_lines)
            bullet_tags = (
                {_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(blk_text)}
                if is_bullet
                else set()
            )
            if bullet_tags:
                include_blk = "global" in bullet_tags or bool(bullet_tags & requested_slugs)
            else:
                include_blk = section_is_global or section_matches_area
            if include_blk:
                kept_block_lines.extend(blk_lines)

        if kept_block_lines:
            sections_kept += 1
            kept_chunks.append("\n".join([heading_line, *kept_block_lines]))

    out_md = ("\n\n".join(kept_chunks).rstrip() + "\n") if kept_chunks else ""
    return {
        "filtered": True,
        "sections_kept": sections_kept,
        "sections_total": len(raw_sections),
        "markdown": out_md,
    }


PITFALL_MAX_BULLETS = 35
PITFALL_MAX_BYTES = 12 * 1024
PITFALL_TARGET_BYTES = 10 * 1024

_AREA_DIR_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("docs", ("docs", "doc", "documentation")),
    ("infra", (".github", "infra", "terraform", "deploy", "ops", "ci", "k8s", "helm")),
    ("mobile", ("ios", "android", "mobile")),
    ("frontend", ("frontend", "web", "ui", "dashboard", "client", "components", "pages", "styles")),
    ("server", ("server", "backend", "api", "services", "worker", "workers", "db", "migrations")),
    ("tests", ("tests", "test", "e2e", "__tests__")),
)
_AREA_EXT_HINTS: dict[str, str] = {
    "md": "docs",
    "mdx": "docs",
    "rst": "docs",
    "tf": "infra",
    "tsx": "frontend",
    "jsx": "frontend",
    "css": "frontend",
    "scss": "frontend",
    "html": "frontend",
    "vue": "frontend",
    "svelte": "frontend",
    "swift": "mobile",
    "kt": "mobile",
    "py": "server",
    "go": "server",
    "rs": "server",
    "java": "server",
    "rb": "server",
    "sql": "server",
}
_AREA_TITLE_HINTS: tuple[tuple[str, str], ...] = (
    ("docs", r"\b(?:docs?|documentation|readme|guide|glossary)\b"),
    ("infra", r"\b(?:ci|deploy(?:ment)?|terraform|pipeline|workflow|docker)\b"),
    ("mobile", r"\b(?:ios|android|mobile)\b"),
    ("frontend", r"\b(?:ui|screen|button|page|layout|css|component|dashboard|theme)\b"),
    ("server", r"\b(?:api|endpoint|server|backend|database|migration|queue|worker)\b"),
)


def infer_area_slug(paths: list[str], title: str = "") -> str:
    """Guess a subsystem slug (docs, frontend, server, ...) from file paths, then the title."""
    votes: dict[str, int] = {}
    for raw in paths or []:
        norm = str(raw or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if not norm:
            continue
        parts = norm.split("/")
        slug = ""
        for seg in parts[:-1]:
            hit = next((area for area, names in _AREA_DIR_HINTS if seg in names), "")
            if hit:
                slug = hit
            if slug and slug != "tests":
                break
        if not slug or slug == "tests":
            ext = parts[-1].rsplit(".", 1)[-1] if "." in parts[-1] else ""
            slug = _AREA_EXT_HINTS.get(ext, slug)
        if slug:
            votes[slug] = votes.get(slug, 0) + 1
    if votes:
        # Tests ride along with the code they cover, so they only win when alone.
        non_test = {k: v for k, v in votes.items() if k != "tests"}
        pool = non_test or votes
        return sorted(pool.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    for area, pattern in _AREA_TITLE_HINTS:
        if re.search(pattern, title or "", re.IGNORECASE):
            return area
    return ""


def file_matches_area_slug(file_path: str, slug: str) -> bool:
    """Return True when slug is a folder segment of file_path or single-file inference matches."""
    clean_slug = str(slug or "").strip().lower()
    norm = str(file_path or "").strip().lower()
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or not clean_slug:
        return False
    parts = [p for p in norm.split("/") if p]
    if clean_slug in parts[:-1]:
        return True
    return infer_area_slug([norm], "") == clean_slug


def choose_area_label(labels: list[str], files: list[str]) -> str:
    """Pick one area:* label using changed-file matches, breaking ties lexicographically."""
    seen_lower: set[str] = set()
    candidates: list[str] = []
    for raw in labels or []:
        lbl = str(raw or "").strip()
        if not lbl.lower().startswith("area:"):
            continue
        key = lbl.lower()
        if key not in seen_lower:
            seen_lower.add(key)
            candidates.append(lbl)
    if not candidates:
        return ""
    if len(candidates) == 1:
        return candidates[0]
    unique_files: list[str] = []
    seen_files: set[str] = set()
    for raw_f in files or []:
        norm = str(raw_f or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if norm and norm not in seen_files:
            seen_files.add(norm)
            unique_files.append(norm)

    def _score(lbl: str) -> tuple[int, str]:
        slug = lbl[5:].strip().lower()
        matches = sum(1 for f in unique_files if file_matches_area_slug(f, slug))
        return (-matches, lbl)

    return min(candidates, key=_score)


def audit_pitfalls_markdown(markdown_text: str) -> dict[str, Any]:
    """Size and tag health of review-pitfalls.md.

    Every bullet is prompt text that workers read, so the file has a budget: at most 35
    bullets and 12 KiB. Bullets need an [area:<slug>] tag (on the bullet or its heading) so
    `pitfalls --area` can leave out rules that do not apply to a ticket.
    """
    bullet_count = 0
    untagged = 0
    by_area: dict[str, int] = {}
    heading_tags: list[str] = []
    for line in (markdown_text or "").splitlines():
        if line.startswith("## "):
            heading_tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)]
            if not heading_tags:
                clean = line[3:].strip().lower()
                if any(hint in clean for hint in GLOBAL_HEADING_HINTS):
                    heading_tags = ["global"]
            continue
        if not re.match(r"^ ?[-*]\s+\S", line):
            continue
        bullet_count += 1
        tags = [
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)
        ] or heading_tags
        if not tags:
            untagged += 1
            by_area["untagged"] = by_area.get("untagged", 0) + 1
        for tag in tags:
            by_area[tag] = by_area.get(tag, 0) + 1
    byte_size = len((markdown_text or "").encode("utf-8"))
    bloated = bullet_count > PITFALL_MAX_BULLETS or byte_size > PITFALL_MAX_BYTES
    return {
        "bulletCount": bullet_count,
        "byteSize": byte_size,
        "approxTokens": byte_size // 4,
        "byAreaCounts": dict(sorted(by_area.items(), key=lambda kv: (-kv[1], kv[0]))),
        "untaggedBullets": untagged,
        "status": "bloated" if bloated else "healthy",
        "maxBullets": PITFALL_MAX_BULLETS,
        "maxBytes": PITFALL_MAX_BYTES,
        "targetBytes": PITFALL_TARGET_BYTES,
    }


PITFALL_RAW_NOTE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:ADV_LGTM|ADV_CHANGES_NEEDED|TESTS_APPROVED|TESTS_CHANGES_NEEDED|LGTM|CHANGES_REQUESTED)\b"
    ),
    re.compile(r"\bRound\s+\d+\b", re.IGNORECASE),
    re.compile(r"(?:^|\s)(?:\*\*)?B\d+(?:\*\*)?\s*[:.—)-]"),
    re.compile(r"\bBlocking\s+#?\d+\b", re.IGNORECASE),
    re.compile(r"\(\s*seen\s+in\s+PR\b", re.IGNORECASE),
    re.compile(r"\b(?:PR|pull\s+request)\s*#\d+\b", re.IGNORECASE),
    re.compile(r"#issuecomment-\d+|#discussion_r\d+|\[bot\]", re.IGNORECASE),
    re.compile(
        r"\b(?:please\s+fix|nits?:|looks\s+good|nice\s+progress|great\s+work|thanks\s+for|"
        r"addressed\s+in\s+[0-9a-f]{7}|(?:i|we)\s+found\s+that)\b",
        re.IGNORECASE,
    ),
    re.compile(r"@@\s+-\d+|Traceback \(most recent call last\)"),
)

PITFALL_CATCH_ALL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"^(?:always\s+|never\s+)?(?:"
        r"be\s+careful\b|"
        r"check\s+(?:all|every|everything)\b|"
        r"verify\s+(?:all|everything)\b|"
        r"ensure\s+(?:all\s+|proper\s+)?(?:correctness|quality|everything)\b|"
        r"avoid\s+(?:all\s+)?(?:bugs|regressions|errors|mistakes|issues)\b|"
        r"follow\s+best\s+practices\b|"
        r"review\s+.*\bcarefully$|"
        r"handle\s+(?:all\s+)?(?:errors|edge\s+cases)\s*(?:properly|carefully|correctly)?$"
        r")",
        re.IGNORECASE,
    ),
)

PITFALL_GENERIC_WORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "the",
        "and",
        "or",
        "of",
        "in",
        "on",
        "to",
        "for",
        "with",
        "when",
        "while",
        "before",
        "after",
        "from",
        "by",
        "as",
        "at",
        "is",
        "are",
        "be",
        "do",
        "not",
        "dont",
        "all",
        "any",
        "every",
        "each",
        "more",
        "good",
        "better",
        "proper",
        "properly",
        "careful",
        "carefully",
        "thorough",
        "thoroughly",
        "correct",
        "correctly",
        "always",
        "never",
        "make",
        "sure",
        "ensure",
        "verify",
        "check",
        "test",
        "tests",
        "testing",
        "review",
        "handle",
        "avoid",
        "prevent",
        "watch",
        "out",
        "follow",
        "best",
        "practices",
        "quality",
        "correctness",
        "edge",
        "case",
        "cases",
        "bug",
        "bugs",
        "error",
        "errors",
        "issue",
        "issues",
        "regression",
        "regressions",
        "mistake",
        "mistakes",
        "code",
        "change",
        "changes",
        "changing",
        "edit",
        "editing",
        "touching",
        "modifying",
        "opening",
        "pr",
        "prs",
        "pull",
        "request",
        "requests",
        "area",
        "module",
        "files",
        "file",
    }
)


def _iter_stored_review_notes(repo_root: Path) -> Iterator[str]:
    """Yield stored review-note lines from runtime JSONL files for verbatim-copy detection."""
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    if not runtime_dir.is_dir():
        return
    for fname in ("transitions.jsonl", "archive.jsonl"):
        fpath = runtime_dir / fname
        if not fpath.is_file():
            continue
        try:
            with fpath.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    reason = str(obj.get("reason") or "").strip()
                    for ln in reason.splitlines():
                        ln = ln.strip()
                        if len(ln) >= 25:
                            yield ln
        except OSError:
            continue
    escapes_path = runtime_dir / "human_escapes.jsonl"
    if escapes_path.is_file():
        try:
            with escapes_path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    for field in ("reviewer_comments", "inline_threads"):
                        for cm in obj.get(field) or []:
                            if not isinstance(cm, dict):
                                continue
                            body = str(cm.get("body") or cm.get("line") or "").strip()
                            for ln in body.splitlines():
                                ln = ln.strip()
                                if len(ln) >= 25:
                                    yield ln
        except OSError:
            pass


def _strip_pitfall_prefix(text: str) -> tuple[str, str]:
    """Return (origin_tag, clean_body) from a candidate bullet line."""
    body = re.sub(r"^\s*[-*]\s+", "", text.strip())
    found_origin = ""
    origin_m = re.match(r"^\*\*\[([A-Za-z_]+)\]\*\*\s*", body)
    if origin_m:
        found_origin = origin_m.group(1).upper()
        body = body[origin_m.end() :].strip()
    body = re.sub(r"^\[area:[a-z0-9][a-z0-9_-]*\]\s*", "", body, flags=re.IGNORECASE).strip()
    return found_origin, body


def validate_pitfall_addition(
    raw_rule: str,
    raw_areas: list[str] | None,
    *,
    origin: str = "",
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Validate a single-line pitfall rule before touching review-pitfalls.md."""
    # One line only. Unicode line and paragraph separators and other control characters
    # would turn into real line breaks the next time the file is read and written.
    if len(raw_rule.splitlines()) > 1 or any(
        unicodedata.category(ch) in {"Cc", "Zl", "Zp"} for ch in raw_rule
    ):
        return {
            "ok": False,
            "reason": "multiline",
            "error": "Pitfall bullet must be a single line (newlines are not allowed).",
        }
    slugs: list[str] = []
    for raw_item in raw_areas or []:
        if len(str(raw_item).splitlines()) > 1:
            return {
                "ok": False,
                "reason": "invalid_area",
                "error": "--area must be one area slug on one line.",
            }
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            # The board shows an area it worked out from the changed files as
            # "inferred:<slug>", and work with no area as "repo-wide".
            if norm.startswith("inferred:"):
                norm = norm[len("inferred:") :]
            if norm in {"repo-wide", "repo"}:
                norm = "global"
            if not norm or norm in {"unscoped", "untagged"}:
                continue
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", norm):
                return {
                    "ok": False,
                    "reason": "invalid_area",
                    "error": (
                        f"--area {part.strip()!r} is not an area slug. Use letters, digits "
                        "and dashes, as in the ticket's area:<slug> label."
                    ),
                }
            if norm not in slugs:
                slugs.append(norm)
    if not slugs:
        return {
            "ok": False,
            "reason": "missing_area",
            "error": "Pass exactly one concrete --area <slug> when adding a pitfall bullet.",
        }
    if len(slugs) > 1:
        return {
            "ok": False,
            "reason": "multiple_areas",
            "error": "Pass a single --area <slug> per bullet so each rule belongs to one section.",
        }
    area_slug = slugs[0]

    parsed_origin, clean_body = _strip_pitfall_prefix(raw_rule)
    eff_origin = (origin or parsed_origin or "").strip().upper()
    if eff_origin and eff_origin not in BOUNCE_ORIGIN_BUCKETS:
        return {
            "ok": False,
            "reason": "invalid_origin",
            "error": f"--origin must be one of {', '.join(BOUNCE_ORIGIN_BUCKETS)}.",
        }
    if len(clean_body) < 15:
        return {
            "ok": False,
            "reason": "too_short",
            "error": "Pitfall bullet is too short to state a concrete checkable rule.",
        }
    if len(clean_body) > 240:
        return {
            "ok": False,
            "reason": "too_long",
            "error": (
                "Pitfall bullet exceeds 240 characters; keep each bullet to one concise sentence."
            ),
        }
    if clean_body.startswith("#"):
        return {
            "ok": False,
            "reason": "invalid_format",
            "error": "Pitfall bullet cannot start with a markdown heading marker ('#').",
        }

    for pat in PITFALL_RAW_NOTE_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "raw_review_note",
                "error": (
                    "Refusing raw review-note text (PR numbers, round labels, or verdict prose). "
                    "Distill the general checkable rule in plain words."
                ),
            }

    if repo_root is not None:
        norm_candidate = " ".join(clean_body.lower().split())
        cand_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_candidate))
        for note_line in _iter_stored_review_notes(repo_root):
            norm_note = " ".join(note_line.lower().split())
            if len(norm_candidate) >= 25 and (
                norm_candidate in norm_note or norm_note in norm_candidate
            ):
                return {
                    "ok": False,
                    "reason": "raw_review_note",
                    "error": (
                        "Refusing verbatim copy of a stored review comment. "
                        "Rewrite the lesson as a concise general guardrail."
                    ),
                }
            if len(cand_tokens) >= 6:
                note_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_note))
                if note_tokens:
                    shared = len(cand_tokens & note_tokens)
                    if shared / len(cand_tokens) >= 0.85 and shared / len(note_tokens) >= 0.65:
                        return {
                            "ok": False,
                            "reason": "raw_review_note",
                            "error": (
                                "Refusing near-verbatim copy of a stored review comment. "
                                "Rewrite the lesson as a concise general guardrail."
                            ),
                        }

    for pat in PITFALL_CATCH_ALL_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "catch_all",
                "error": (
                    "Refusing whole-area catch-all exhortation. Name the specific invariant, "
                    "input, or state transition to check."
                ),
            }
    area_parts = set(re.findall(r"[a-z0-9]+", area_slug.lower())) | {area_slug.lower()}
    substantive_tokens = [
        tok
        for tok in re.findall(r"[a-z0-9_]{3,}", clean_body.lower())
        if tok not in PITFALL_GENERIC_WORDS and tok not in area_parts and not tok.isdigit()
    ]
    if len(set(substantive_tokens)) < 3:
        return {
            "ok": False,
            "reason": "catch_all",
            "error": (
                "Refusing vague whole-area catch-all. Name the specific technical invariant "
                "instead of general advice."
            ),
        }

    bullet_line = f"- **[{eff_origin}]** {clean_body}" if eff_origin else f"- {clean_body}"
    return {
        "ok": True,
        "areaSlug": area_slug,
        "areaTag": f"[area:{area_slug}]",
        "origin": eff_origin,
        "cleanBody": clean_body,
        "bulletLine": bullet_line,
    }


def _insert_pitfall_bullet_markdown(
    existing_md: str, area_slug: str, clean_body: str, bullet_line: str
) -> tuple[str, bool]:
    """Insert `bullet_line` under `## [area:<slug>]` (or return `(existing_md, True)` if dup)."""
    section_tag = "[area:global] Repo-wide" if area_slug == "global" else f"[area:{area_slug}]"
    norm_target = " ".join(clean_body.lower().split())
    if not existing_md.strip():
        return f"# Review Pitfalls\n\n## {section_tag}\n\n{bullet_line}\n", False

    lines = existing_md.splitlines()
    sec_start: int | None = None
    sec_end = len(lines)
    for idx, ln in enumerate(lines):
        if not ln.startswith("## "):
            continue
        tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(ln)]
        if not tags and area_slug == "global":
            clean_h = ln[3:].strip().lower()
            if any(hint in clean_h for hint in GLOBAL_HEADING_HINTS):
                tags = ["global"]
        if sec_start is None:
            if area_slug in tags:
                sec_start = idx
        else:
            sec_end = idx
            break

    if sec_start is None:
        base = existing_md.rstrip()
        return f"{base}\n\n## {section_tag}\n\n{bullet_line}\n", False

    last_bullet_idx: int | None = None
    for idx in range(sec_start + 1, sec_end):
        ln = lines[idx]
        if re.match(r"^ ?[-*]\s+\S", ln):
            last_bullet_idx = idx
            _, existing_body = _strip_pitfall_prefix(ln)
            if " ".join(existing_body.lower().split()) == norm_target:
                return existing_md, True

    insert_at = (last_bullet_idx + 1) if last_bullet_idx is not None else (sec_start + 1)
    updated_lines = lines[:insert_at] + [bullet_line] + lines[insert_at:]
    return "\n".join(updated_lines) + "\n", False


def _cmd_pitfalls_add(args: argparse.Namespace, *, repo_root: Path, pitfalls_path: Path) -> int:
    def _emit_err(payload: dict[str, Any]) -> int:
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(payload.get("error", "Refused pitfall addition."), file=sys.stderr)
        return 2

    check = cli_attr("validate_pitfall_addition", validate_pitfall_addition)(
        str(args.add),
        args.area,
        origin=str(getattr(args, "origin", "") or ""),
        repo_root=repo_root,
    )
    if not check.get("ok"):
        return _emit_err(check)

    pitfalls_path.parent.mkdir(parents=True, exist_ok=True)
    default_pitfalls = (repo_root / DEFAULT_PITFALLS_REL).resolve()
    if pitfalls_path.resolve() == default_pitfalls:
        lock_path = cli_attr("_runtime_dir_path")(repo_root) / f"{pitfalls_path.name}.lock"
    else:
        lock_path = pitfalls_path.with_name(f"{pitfalls_path.name}.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            existing_md = (
                pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
            )
            candidate_md, is_dup = _insert_pitfall_bullet_markdown(
                existing_md,
                check["areaSlug"],
                check["cleanBody"],
                check["bulletLine"],
            )
            post_health = cli_attr("audit_pitfalls_markdown", audit_pitfalls_markdown)(candidate_md)
            if post_health["status"] == "bloated":
                return _emit_err(
                    {
                        "ok": False,
                        "reason": "over_budget",
                        "error": (
                            f"Refusing to exceed review-pitfalls.md budget after insertion: "
                            f"{post_health['bulletCount']}/{post_health['maxBullets']} bullets, "
                            f"{post_health['byteSize']}/{post_health['maxBytes']} bytes. "
                            "Compact or graduate old bullets first."
                        ),
                        **post_health,
                    }
                )
            if not is_dup:
                with tempfile.NamedTemporaryFile(
                    "w",
                    encoding="utf-8",
                    dir=str(pitfalls_path.parent),
                    prefix=f".{pitfalls_path.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as tf:
                    tf.write(candidate_md)
                    tf.flush()
                    os.fsync(tf.fileno())
                    tmp_name = tf.name
                os.replace(tmp_name, pitfalls_path)
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)

    result = {
        "ok": True,
        "added": not is_dup,
        "duplicate": is_dup,
        "path": str(pitfalls_path),
        "area": f"area:{check['areaSlug']}" if check["areaSlug"] != "global" else "global",
        "bullet": check["bulletLine"],
        **post_health,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        verb = "Already present in" if is_dup else "Added bullet to"
        print(
            f"{verb} {pitfalls_path.name} ({result['bulletCount']}/{result['maxBullets']} bullets, "
            f"{result['byteSize']}/{result['maxBytes']} bytes)."
        )
    return 0


OPERATOR_ACTION_REPORT_STATES = ("acknowledged", "done", "declined")


def _collect_merged_prs(repo_root: Path) -> list[int]:
    """Every merged pull request on record: MERGED events and merged board history rows.

    The list is stored when a fix is marked done. The Scorecard counts only pull requests
    that are not in it as merged after the fix, and sorts them by area itself.
    """
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    merged_prs: set[int] = set()

    def _rows(path: Path) -> Iterator[dict[str, Any]]:
        if not path.is_file():
            return
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        row = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(row, dict):
                        yield row
        except OSError:
            return

    def _num(value: Any) -> int:
        try:
            return int(value or 0)
        except (TypeError, ValueError):
            return 0

    for fname in ("archive.jsonl", "transitions.jsonl"):
        for tr in _rows(runtime_dir / fname):
            if str(tr.get("event") or "").upper() == "MERGED" and _num(tr.get("pr")) > 0:
                merged_prs.add(_num(tr.get("pr")))
    for row in _rows(runtime_dir / "board_ledger.jsonl"):
        if not (row.get("merged") or _num(row.get("gate")) >= 6):
            continue
        pr_num = _num(row.get("prNumber"))
        if pr_num > 0:
            merged_prs.add(pr_num)
    return sorted(merged_prs)


def _board_action_measure(repo_root: Path, slot_id: str) -> float | None:
    """What a requested fix measures right now, as the board calculates it.

    None when the board code or Node.js is missing, the run fails, or there is nothing to
    measure yet.
    """
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not node_bin or not board_main.is_file():
        return None
    cmd = [node_bin, str(board_main), "--scorecard", "--repo-dir", str(repo_root)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        card = json.loads(proc.stdout) if proc.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return None
    measures = card.get("actionMeasures") if isinstance(card, dict) else None
    value = measures.get(slot_id) if isinstance(measures, dict) else None
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def cmd_operator_action(args: argparse.Namespace) -> int:
    """List or update Scorecard operator action outcomes in runtime/operator_state.json."""
    repo_root, _, _, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    state_path = (
        Path(args.state_file).expanduser().resolve()
        if getattr(args, "state_file", None)
        else (repo_root / DEFAULT_RUNTIME_REL / "operator_state.json")
    )

    def _fail(reason: str, message: str) -> int:
        if args.json:
            print(json.dumps({"ok": False, "reason": reason, "error": message}, indent=2))
        else:
            print(message, file=sys.stderr)
        return 2

    if getattr(args, "list_actions", False):
        if not state_path.is_file():
            payload = {"ok": True, "path": str(state_path), "actions": []}
            print(json.dumps(payload, indent=2) if args.json else "No recorded operator actions.")
            return 0
        try:
            parsed = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return _fail("unreadable_state", f"Could not read {state_path}: {exc}")
        raw_map = parsed.get("scorecardActions") if isinstance(parsed, dict) else {}
        items = [
            v
            for v in (raw_map.values() if isinstance(raw_map, dict) else [])
            if isinstance(v, dict)
        ]
        items.sort(
            key=lambda x: str(x.get("updatedAt") or x.get("requestedAt") or ""), reverse=True
        )
        if args.json:
            print(json.dumps({"ok": True, "path": str(state_path), "actions": items}, indent=2))
        elif not items:
            print("No recorded operator actions.")
        else:
            for item in items:
                extra = item.get("link") or item.get("reason") or ""
                suffix = f" -> {extra}" if extra else ""
                print(f"[{item.get('state', 'unknown')}] {item.get('id', '')}{suffix}")
        return 0

    target_state = str(getattr(args, "state", "") or "").strip()
    if target_state not in OPERATOR_ACTION_REPORT_STATES:
        return _fail(
            "missing_state",
            "Pass --list or --state <acknowledged|done|declined>.",
        )
    link_val = str(getattr(args, "link", "") or "").strip()
    reason_val = str(getattr(args, "reason", "") or "").strip()
    if target_state == "done" and not link_val:
        return _fail(
            "missing_link",
            "Reporting --state done requires --link <artifact-path-or-url>.",
        )
    if target_state == "declined" and not reason_val:
        return _fail(
            "missing_reason",
            "Reporting --state declined requires --reason <why>.",
        )

    # The measure is taken before the lock: the board code reads the same file.
    measured_now: float | None = None
    measure_slot = str(getattr(args, "action_id", "") or "").strip() or (
        f"{getattr(args, 'action_name', '')}::{getattr(args, 'item_key', '')}"
    )
    if (
        target_state == "done"
        and getattr(args, "baseline_value", None) is None
        and not getattr(args, "state_file", None)
    ):
        measured_now = _board_action_measure(repo_root, measure_slot)

    state_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = state_path.with_name(f"{state_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        doc: dict[str, Any]
        if state_path.is_file():
            try:
                loaded = json.loads(state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                return _fail("corrupt_state", f"Could not parse {state_path}: {exc}")
            if not isinstance(loaded, dict):
                return _fail("corrupt_state", f"{state_path} root must be a JSON object.")
            doc = dict(loaded)
        else:
            doc = {}

        for dict_field in (
            "pausedIssues",
            "dismissedEscalations",
            "promotedPitfalls",
            "scorecardActions",
        ):
            existing_sub = doc.get(dict_field)
            doc[dict_field] = dict(existing_sub) if isinstance(existing_sub, dict) else {}

        actions_map: dict[str, Any] = doc["scorecardActions"]
        raw_id = str(getattr(args, "action_id", "") or "").strip()
        raw_action = str(getattr(args, "action_name", "") or "").strip()
        raw_key = str(getattr(args, "item_key", "") or "").strip()

        slot_id = ""
        act_name = raw_action
        item_key = raw_key
        if raw_id:
            slot_id = raw_id
            if "::" in raw_id:
                head, tail = raw_id.split("::", 1)
                act_name = act_name or head
                item_key = item_key or tail
        elif raw_action and raw_key:
            slot_id = f"{raw_action}::{raw_key}"
        elif raw_key:
            matches = [
                sid
                for sid, rec in actions_map.items()
                if (isinstance(rec, dict) and str(rec.get("key") or "") == raw_key)
                or sid.endswith(f"::{raw_key}")
            ]
            if len(matches) == 1:
                slot_id = matches[0]
                if "::" in slot_id:
                    act_name, item_key = slot_id.split("::", 1)
            elif len(matches) > 1:
                return _fail(
                    "ambiguous_key",
                    f"Multiple actions match --key {raw_key!r}: {', '.join(matches)}. "
                    "Pass --id or --action.",
                )
            else:
                return _fail(
                    "missing_action",
                    f"No recorded action matches --key {raw_key!r}; "
                    "pass --id or both --action and --key.",
                )
        else:
            return _fail("missing_id", "Pass --id <action::key> or both --action and --key.")

        now_dt = datetime.now(UTC)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        now_ms = int(now_dt.timestamp() * 1000)

        prev = actions_map.get(slot_id)
        entry: dict[str, Any] = dict(prev) if isinstance(prev, dict) else {}
        entry["id"] = slot_id
        entry["action"] = act_name or str(entry.get("action") or "")
        entry["key"] = item_key or str(entry.get("key") or "")
        if not entry.get("requestedAt"):
            entry["requestedAt"] = now_iso
        if not entry.get("requestedAtMs"):
            entry["requestedAtMs"] = now_ms
        if getattr(args, "area", None):
            norm_a = _normalize_area_slug(str(args.area))
            if norm_a:
                entry["area"] = "global" if norm_a == "global" else f"area:{norm_a}"
        entry["state"] = target_state
        entry["updatedAt"] = now_iso
        entry["updatedAtMs"] = now_ms

        if target_state == "acknowledged":
            entry["acknowledgedAt"] = now_iso
            if reason_val:
                entry["reason"] = reason_val
        elif target_state == "done":
            entry["completedAt"] = now_iso
            entry["link"] = link_val
            entry["declinedAt"] = ""
            if reason_val:
                entry["reason"] = reason_val
            baseline = dict(entry["baseline"]) if isinstance(entry.get("baseline"), dict) else {}
            eff_area = str(entry.get("area") or baseline.get("area") or "").strip()
            prior_prs = {
                int(p)
                for p in (baseline.get("mergedPrsAtApply") or [])
                if str(p).isdigit() and int(p) > 0
            }
            if getattr(args, "metric", ""):
                baseline["metric"] = str(args.metric).strip()
            if eff_area and not baseline.get("area"):
                baseline["area"] = eff_area
            # Only a fix with a named measure is checked later. The measure and the pull
            # requests merged so far are stored now, when the fix is applied.
            if baseline.get("metric"):
                if getattr(args, "baseline_value", None) is not None:
                    baseline["value"] = float(args.baseline_value)
                elif measured_now is not None and slot_id == measure_slot:
                    baseline["value"] = measured_now
                baseline["appliedAt"] = now_iso
                baseline["mergedPrsAtApply"] = sorted(
                    prior_prs | set(_collect_merged_prs(repo_root))
                )
                entry["baseline"] = baseline
        elif target_state == "declined":
            entry["declinedAt"] = now_iso
            entry["reason"] = reason_val
            entry["completedAt"] = ""
            entry["link"] = ""
            eff_key = entry["key"]
            for legacy_k in (eff_key, f"brief:{eff_key}", f"analyze:{eff_key}", slot_id):
                doc["promotedPitfalls"].pop(legacy_k, None)

        actions_map[slot_id] = entry
        with tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=str(state_path.parent),
            prefix=f".{state_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tf:
            json.dump(doc, tf, indent=2)
            tf.write("\n")
            tf.flush()
            os.fsync(tf.fileno())
            tmp_name = tf.name
        os.replace(tmp_name, state_path)

    out = {"ok": True, "path": str(state_path), "action": entry}
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        detail = entry.get("link") or entry.get("reason") or ""
        suffix = f" ({detail})" if detail else ""
        print(f"Operator action {slot_id} -> {target_state}{suffix}")
    return 0


def _scoped_gate_prefixes(pattern_key: str) -> list[str]:
    """Literal directory prefixes governed by one scoped_gates key ("docs/**, web/**")."""
    out: list[str] = []
    for glob in str(pattern_key).split(","):
        literal = re.split(r"[*?\[]", _strip_dot_slash(glob, strip_leading_slash=True), maxsplit=1)[
            0
        ].strip("/")
        if literal and literal not in out:
            out.append(literal)
    return out


def _prefix_reference_regex(prefix: str) -> re.Pattern[str]:
    """Match a path prefix written as a literal ("docs/x") or joined ("a" / "b", join("a", "b"))."""
    segs = [re.escape(s) for s in prefix.split("/") if s]
    quoted = [rf"[\"']{s}[\"']" for s in segs]
    joined = r"\s*(?:/|,)\s*".join(quoted)
    literal = rf"[\"'`](?:\./)?{'/'.join(segs)}(?:/|[\"'`])"
    if len(segs) == 1:
        joined = rf"(?:/|,|\()\s*{quoted[0]}\s*(?:/|,|\))"
    return re.compile(rf"(?:{literal})|(?:{joined})")


def find_scoped_gate_blind_spots(
    repo_root: Path, cfg: dict[str, Any], tracked_files: list[str] | None = None
) -> list[dict[str, Any]]:
    """Test files that read a path governed by a scoped gate whose command does not run them.

    A scoped gate replaces the full gate when every changed file matches its globs. If a
    test elsewhere in the repo reads those files (a contract test over docs or a config
    folder, say), the fast gate would skip the one test that the change can break.
    """
    scoped = cfg.get("scoped_gates")
    if not isinstance(scoped, dict) or not scoped:
        return []
    files = tracked_files if tracked_files is not None else _list_tracked_repo_files(repo_root)
    test_globs = _config_str_list(cfg, "test_file_globs") or list(
        DEFAULT_CONFIG.get("test_file_globs") or []
    )
    test_files = [f for f in files if matches_any_pattern(f, test_globs)]
    texts: dict[str, str] = {}
    spots: list[dict[str, Any]] = []
    for pattern_key, command in scoped.items():
        cmd = str(command or "")
        cmd_tokens = {
            _strip_dot_slash(tok.strip("\"'"), strip_leading_slash=True).rstrip("/")
            for tok in cmd.split()
        }
        for prefix in _scoped_gate_prefixes(str(pattern_key)):
            ref_re = _prefix_reference_regex(prefix)
            for test_file in test_files:
                if test_file.startswith(prefix + "/"):
                    continue
                # The command already runs this test when it names the file or a folder above it.
                if any(
                    tok and (test_file == tok or test_file.startswith(tok + "/"))
                    for tok in cmd_tokens
                ):
                    continue
                if test_file not in texts:
                    try:
                        texts[test_file] = (repo_root / test_file).read_text(
                            encoding="utf-8", errors="replace"
                        )[:400_000]
                    except OSError:
                        texts[test_file] = ""
                match = ref_re.search(texts[test_file])
                if not match:
                    continue
                spots.append(
                    {
                        "pattern": str(pattern_key),
                        "prefix": prefix,
                        "command": cmd,
                        "test_file": test_file,
                        "reference": " ".join(match.group(0).split())[:80],
                        "fix": (
                            f'Extend scoped_gates["{pattern_key}"] so it also runs {test_file} '
                            f"(for example: {cmd} && <test runner> {test_file})."
                        ),
                    }
                )
    return spots


def cmd_label_areas(args: argparse.Namespace) -> int:
    """Propose (and with --apply, add) area:* labels for open issues that have none."""
    repo_root, cfg, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    tracked = frozenset(_list_tracked_repo_files(repo_root))
    backlog_source = resolve_backlog_source(repo_root, cfg)
    issues: list[dict[str, Any]] = []
    if backlog_source == "local":
        for t in load_local_markdown_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    elif backlog_source == "command":
        for t in load_command_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    else:
        for page in range(1, 6):
            batch = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues?state=open&per_page=100&page={page}",
                host=remote.host,
            )
            if not isinstance(batch, list) or not batch:
                break
            for it in batch:
                if not isinstance(it, dict) or it.get("pull_request"):
                    continue
                issues.append(
                    {
                        "number": int(it.get("number") or 0),
                        "title": str(it.get("title") or ""),
                        "body": str(it.get("body") or ""),
                        "labels": [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl)
                            for lbl in (it.get("labels") or [])
                        ],
                    }
                )
            if len(batch) < 100:
                break

    proposals: list[dict[str, Any]] = []
    labeled = 0
    for iss in issues:
        if any(str(lbl).lower().startswith("area:") for lbl in iss["labels"]):
            labeled += 1
            continue
        text = f"{iss['title']}\n{iss['body']}"
        files = _extract_mentioned_files(text, tracked)
        code_files = split_code_and_reference_files(files, cfg, text=text)
        slug = cli_attr("infer_area_slug", infer_area_slug)(
            code_files["code"] or code_files["docs"], iss["title"]
        )
        proposals.append(
            {
                "number": iss["number"],
                "title": iss["title"],
                "proposed_label": f"area:{slug}" if slug else None,
                "basis": "files"
                if (code_files["code"] or code_files["docs"]) and slug
                else "title",
                "files": (code_files["code"] or code_files["docs"])[:8],
            }
        )

    can_apply = (
        bool(args.apply) and backlog_source == "github" and not bool(cfg.get("dry_run", False))
    )
    applied: list[int] = []
    errors: list[str] = []
    if can_apply:
        for label in sorted({p["proposed_label"] for p in proposals if p["proposed_label"]}):
            try:
                cli_attr("run_gh_cli", run_gh_cli)(
                    gh_cli,
                    [
                        "label",
                        "create",
                        label,
                        "-R",
                        remote.gh_repo_arg,
                        "--force",
                        "--color",
                        "5319e7",
                    ],
                    retries=1,
                )
            except RuntimeError as exc:
                errors.append(f"{label}: {str(exc)[:120]}")
        for p in proposals:
            if not p["proposed_label"]:
                continue
            try:
                cli_attr("run_gh_cli", run_gh_cli)(
                    gh_cli,
                    [
                        "issue",
                        "edit",
                        str(p["number"]),
                        "-R",
                        remote.gh_repo_arg,
                        "--add-label",
                        p["proposed_label"],
                    ],
                    retries=1,
                )
                applied.append(p["number"])
            except RuntimeError as exc:
                errors.append(f"#{p['number']}: {str(exc)[:120]}")

    total = len(issues)
    payload = {
        "open_issues": total,
        "already_labeled": labeled,
        "unlabeled": total - labeled,
        "unlabeled_pct": round(100 * (total - labeled) / total) if total else 0,
        "proposals": proposals,
        "applied": applied,
        "apply_requested": bool(args.apply),
        "apply_skipped_reason": (
            ""
            if can_apply or not args.apply
            else "dry_run is on"
            if cfg.get("dry_run")
            else f"backlog_source is {backlog_source}; add the labels in that tracker"
        ),
        "errors": errors,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"{payload['unlabeled']} of {total} open issues have no area:* label "
            f"({payload['unlabeled_pct']}%)."
        )
        for p in proposals:
            mark = "applied" if p["number"] in applied else "proposed"
            print(
                f"  #{p['number']:<5} {p['proposed_label'] or '(no guess)':<18} [{mark}] "
                f"{p['title'][:60]}"
            )
        if args.apply and payload["apply_skipped_reason"]:
            print(f"Not applied: {payload['apply_skipped_reason']}.")
    return 0


def data_warning_lines(warning: dict[str, Any]) -> list[str]:
    """One board warning or notice as lines of plain text.

    On the board a notice is one short line with the rest under a toggle. Here there is no
    toggle, so the details are printed too: a conversion this command did itself is not
    reported again by the board.
    """
    label = "Note" if warning.get("level") == "info" else "Warning"
    lines = [f"{label}: {warning.get('message')}"]
    if warning.get("details"):
        lines.append(f"  {warning['details']}")
    return lines


def cmd_scorecard(args: argparse.Namespace) -> int:
    """Print the same Scorecard the board shows, by running the board's own calculation.

    The board code reads the same files the board does: the history file and the operator
    state in the project's runtime folder. The default answer keeps every number and cuts
    the long lists to their first items; --full gives every item.
    """
    repo_root, cfg, _, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    problem = ""
    if not board_main.is_file():
        problem = (
            f"The board sidecar was not found at {board_main}. The scorecard command needs "
            "the full plugin checkout, not the skill folder alone."
        )
    elif not node_bin:
        problem = "Node.js was not found on PATH. The scorecard is calculated by the board sidecar."
    if problem:
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    cmd = [
        str(node_bin),
        str(board_main),
        "--scorecard",
        "--repo-dir",
        str(repo_root),
        "--window",
        "last20" if str(args.window) == "last20" else "all",
    ]
    if getattr(args, "ledger_file", None):
        cmd += ["--ledger-file", str(Path(args.ledger_file).expanduser().resolve())]
    if getattr(args, "full", False):
        cmd.append("--full")
    # The scoped-gate blind-spot scan lives in this CLI; hand its result to the board code.
    spots_path = ""
    try:
        spots = cli_attr("find_scoped_gate_blind_spots", find_scoped_gate_blind_spots)(
            repo_root, cfg
        )
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(spots, tf)
            spots_path = tf.name
        cmd += ["--blind-spots-file", spots_path]
    except OSError:
        spots_path = ""
    try:
        # The first run after an upgrade may read a large history file from where older
        # versions kept it, once, so the limit is generous.
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
    except subprocess.TimeoutExpired:
        problem = "The board sidecar did not answer within 180 seconds."
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    finally:
        if spots_path:
            Path(spots_path).unlink(missing_ok=True)
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout).strip()[:500]
        if args.json:
            print(json.dumps({"ok": False, "error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 2
    try:
        card = json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(json.dumps({"ok": False, "error": "The board sidecar did not return JSON."}))
        return 2
    if args.json:
        print(json.dumps(card, indent=2))
        return 0
    # Runtime files that could not be read, were skipped or could not be saved. A number
    # built without them is never printed without saying so.
    for warning in card.get("dataWarnings") or []:
        for line in data_warning_lines(warning):
            print(line)
    kpis = card.get("kpis") or {}
    esc = kpis.get("humanEscapes") or {}
    work = kpis.get("workingMinutes") or {}
    paused = kpis.get("pausedOrOfflineMinutes") or {}

    def _pct_text(val: Any) -> str:
        return "—" if val is None else f"{val}%"

    print(
        f"Scorecard ({card.get('window')}, {kpis.get('trackedTickets', 0)} tickets): "
        f"clean first pass {_pct_text(kpis.get('cleanPassRatePct', 0))}, "
        f"bounce {_pct_text(kpis.get('bounceRatePct', 0))}, "
        + (
            "human escapes: no rate yet"
            if esc.get("ratePct") is None and "ratePct" in esc
            else f"human escapes {esc.get('ratePct', 0)}% "
            f"({esc.get('escapes', 0)} of {esc.get('mergedPrs', 0)} merged PRs)"
        )
    )
    if esc.get("rateReason"):
        print(esc["rateReason"])
    # Time figures are medians with their sample size, never bare averages. Time with no
    # sign of worker activity is counted apart as paused or offline.
    print(
        f"Working time per merged ticket: median {work.get('median', 0)}m, "
        f"p90 {work.get('p90', 0)}m (n={work.get('n', 0)}). "
        f"Paused or offline: median {paused.get('median', 0)}m, "
        f"p90 {paused.get('p90', 0)}m (n={paused.get('n', 0)})."
    )
    gate_runs = kpis.get("gateDurations") or {}

    def _secs_text(val: Any) -> str:
        num = float(val or 0)
        return f"{int(num)}s" if num.is_integer() else f"{num}s"

    if int(gate_runs.get("runs") or 0) > 0:
        budget = gate_runs.get("budgetSeconds")
        budget_txt = (
            f"; {int(gate_runs.get('overBudgetRuns') or 0)} over the {_secs_text(budget)} budget"
            if budget is not None
            else ""
        )
        trend = gate_runs.get("trend") or {}
        trend_txt = (
            f"; early tickets median {_secs_text(trend.get('earlyMedianSeconds'))} -> "
            f"recent {_secs_text(trend.get('recentMedianSeconds'))}"
            if trend
            else ""
        )
        print(
            f"Gate run time (passing verify-gate runs): "
            f"median {_secs_text(gate_runs.get('medianSeconds'))}, "
            f"min {_secs_text(gate_runs.get('minSeconds'))}, "
            f"max {_secs_text(gate_runs.get('maxSeconds'))} "
            f"(n={int(gate_runs.get('runs') or 0)}, {int(gate_runs.get('tickets') or 0)} tickets)"
            f"{budget_txt}{trend_txt}."
        )
    else:
        print("Gate run time: no record.")
    tokens = kpis.get("tokens") or {}
    if not tokens.get("known"):
        print("Token use: not known.")
    else:
        unc = tokens.get("uncached") or {}
        cache = tokens.get("cacheRead") or {}
        no_rec = int(tokens.get("noRecordCount") or 0)
        rec_units = int(tokens.get("recordedUnitCount") or unc.get("n") or 0)
        if rec_units == 0:
            no_rec_note = f" ({no_rec} no record)" if no_rec > 0 else ""
            print(f"Token use per merged unit: no record{no_rec_note}.")
            print("Token totals: no record.")
        else:
            no_rec_note = f"; {no_rec} no record" if no_rec > 0 else ""
            unc_med = int(round(unc.get("median") or 0))
            unc_p90 = int(round(unc.get("p90") or 0))
            cache_med = int(round(cache.get("median") or 0))
            cache_p90 = int(round(cache.get("p90") or 0))
            print(
                f"Token use per merged unit: median {unc_med:,} uncached "
                f"(p90 {unc_p90:,}), "
                f"median {cache_med:,} cache read "
                f"(p90 {cache_p90:,}, n={rec_units}{no_rec_note})."
            )
            tots = tokens.get("totals") or {}
            roles = tokens.get("byRole") or {}

            def _role_uncached_txt(role_key: str) -> str:
                r = roles.get(role_key) or {}
                if int(r.get("unitCount") or 0) <= 0:
                    return "no record"
                return f"{int(r.get('uncached_tokens') or 0):,}"

            print(
                f"Token totals: input {int(tots.get('input_tokens') or 0):,}, "
                f"output {int(tots.get('output_tokens') or 0):,}, "
                f"cache_read {int(tots.get('cache_read_tokens') or 0):,}, "
                f"uncached {int(tots.get('uncached_tokens') or 0):,} "
                f"(dev {_role_uncached_txt('developer')}, "
                f"test-rev {_role_uncached_txt('testReviewer')}, "
                f"adv-rev {_role_uncached_txt('codeReviewer')})."
            )
        coord_tok = tokens.get("coordinator")
        prmgr_tok = tokens.get("prMgr")
        coord_txt = (
            f"{int(coord_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(coord_tok.get('cache_read_tokens') or 0):,} cache read)"
            if coord_tok and coord_tok.get("known")
            else "no record"
        )
        prmgr_txt = (
            f"{int(prmgr_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(prmgr_tok.get('cache_read_tokens') or 0):,} cache read)"
            if prmgr_tok and prmgr_tok.get("known")
            else "no record"
        )
        print(f"Daemon tokens (apart, all time): coordinator {coord_txt}; pr-mgr {prmgr_txt}.")
    if esc.get("followUps"):
        print(f"Follow-ups after an approval: {esc.get('followUps')} (not in the escape rate).")
    if esc.get("unclassified"):
        print(
            f"{esc.get('unclassified')} escape records from an older version are not in the "
            "rate yet. Run: coord_cli.py escapes --reclassify"
        )
    forced = kpis.get("forcedReady") or {}
    forced_events = card.get("forcedReadyEvents") or []
    forced_prs = int(forced.get("forcedPrs") or 0)
    ready_prs = int(forced.get("readyPrs") or 0)
    forced_evt_count = int(forced.get("forcedEvents") or len(forced_events))
    min_merged = int(forced.get("minMergedPrs") or 5)
    unmatched_count = int(forced.get("unmatchedCount") or 0)
    unmatched_suffix = f"; {unmatched_count} could not be matched" if unmatched_count > 0 else ""
    if forced_prs == 0:
        print(f"Forced Ready checks: none (0 of {ready_prs} PRs marked Ready{unmatched_suffix}).")
    else:
        print(
            f"Forced Ready checks: {forced_prs} of {ready_prs} PRs marked Ready "
            f"({forced_evt_count} event(s){unmatched_suffix})."
        )

    def _ready_escape_text(grp: dict[str, Any] | None) -> str:
        g = grp or {}
        e_cnt = int(g.get("escapes") or 0)
        m_cnt = int(g.get("mergedPrs") or 0)
        rate_val = g.get("ratePct")
        if rate_val is not None:
            return f"{rate_val}% ({e_cnt} of {m_cnt} merged PRs)"
        if esc.get("ratePct") is None and "ratePct" in esc:
            return f"— ({e_cnt} of {m_cnt} merged PRs)"
        return f"— ({e_cnt} of {m_cnt} merged PRs; too few for rate, need {min_merged})"

    def _clean_scorecard_text(raw: Any) -> str:
        out_chars: list[str] = []
        for ch in str(raw or ""):
            if ch in ("\n", "\r", "\t"):
                out_chars.append(" ")
            elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
                out_chars.append("?")
            else:
                out_chars.append(ch)
        return re.sub(r"\s+", " ", "".join(out_chars)).strip()

    no_ready = forced.get("noReadyRecord") or {}
    no_ready_merged = int(no_ready.get("mergedPrs") or 0)
    no_ready_note = (
        f"; no Ready record: {int(no_ready.get('escapes') or 0)} of {no_ready_merged} merged PRs"
        if no_ready_merged > 0
        else ""
    )
    print(
        f"Escapes by Ready check: forced {_ready_escape_text(forced.get('forcedEscapes'))}; "
        f"checked {_ready_escape_text(forced.get('checkedEscapes'))}{no_ready_note}."
    )
    risk_bands = kpis.get("riskBands") or {}
    rb_map = risk_bands.get("bands") or {}
    if rb_map:

        def _band_escape_text(label: str, grp: dict[str, Any] | None) -> str:
            g = grp or {}
            e_cnt = int(g.get("escapes") or 0)
            m_cnt = int(g.get("mergedPrs") or 0)
            rate_val = g.get("ratePct")
            rate_txt = f"{rate_val}%" if isinstance(rate_val, (int, float)) else "—"
            return f"{label} {rate_txt} ({e_cnt} of {m_cnt} merged PRs)"

        parts = [
            _band_escape_text("Low", rb_map.get("Low")),
            _band_escape_text("Medium", rb_map.get("Medium")),
            _band_escape_text("High", rb_map.get("High")),
        ]
        unk_grp = rb_map.get("Unknown") or {}
        if int(unk_grp.get("mergedPrs") or 0) > 0:
            parts.append(_band_escape_text("Unknown", unk_grp))
        no_rec_grp = rb_map.get("noRecord") or {}
        if int(no_rec_grp.get("mergedPrs") or 0) > 0:
            parts.append(_band_escape_text("no record", no_rec_grp))
        print(f"Escapes by initial risk band: {'; '.join(parts)}.")
        cal = risk_bands.get("calibration") or {}
        if cal.get("flagged"):
            print(f"Risk band calibration warning: {cal.get('message')}")
        elif cal.get("message"):
            print(f"Risk band calibration: {cal.get('message')}")
    for ev in forced_events:
        pr_num = int(ev.get("pr") or 0)
        iss_num = int(ev.get("issue") or 0)
        ref = f"PR #{pr_num}" if pr_num > 0 else f"#{iss_num}"
        ts_txt = _clean_scorecard_text(ev.get("ts")) or "—"
        reason_txt = _clean_scorecard_text(ev.get("reason"))
        print(f"  - {ref} ({ts_txt}): {reason_txt}")
    omitted_forced = int((card.get("omitted") or {}).get("forcedReadyEvents") or 0)
    if omitted_forced > 0:
        print(
            f"  … showing {len(forced_events)} of {forced_evt_count} forced events; "
            f"run with --full to list all {forced_evt_count}."
        )
    gate_order = kpis.get("gateOrder") or {}
    gate_order_violations = card.get("gateOrderViolations") or []
    checked_units = int(gate_order.get("checkedUnits") or 0)
    viol_units = int(gate_order.get("violationUnits") or len(gate_order_violations))
    no_rec_units = int(gate_order.get("noRecordUnits") or 0)
    no_rec_suffix = f"; {no_rec_units} no record" if no_rec_units > 0 else ""
    if viol_units == 0:
        print(f"Gate event order: none (0 of {checked_units} merged units{no_rec_suffix}).")
    else:
        print(f"Gate event order: {viol_units} of {checked_units} merged units{no_rec_suffix}.")
    for item in gate_order_violations:
        issues_list = [int(x) for x in (item.get("issues") or []) if int(x or 0) > 0]
        issues_txt = ", ".join(f"#{n}" for n in issues_list) if issues_list else "#0"
        pr_num = int(item.get("pr") or 0)
        pr_txt = f" (PR#{pr_num})" if pr_num > 0 else ""
        rules_txt = "; ".join(
            _clean_scorecard_text(r.get("label") or r.get("detail") or f"Rule {r.get('rule')}")
            for r in (item.get("failedRules") or [])
        )
        ev_names = item.get("eventNames") or [
            e.get("event") for e in (item.get("events") or []) if isinstance(e, dict)
        ]
        events_txt = " -> ".join(_clean_scorecard_text(n) for n in ev_names if n)
        print(f"  - {issues_txt}{pr_txt}: {rules_txt} | events: {events_txt}")
    omitted_order = int((card.get("omitted") or {}).get("gateOrderViolations") or 0)
    if omitted_order > 0:
        print(
            f"  … showing {len(gate_order_violations)} of {viol_units} out-of-order units; "
            f"run with --full to list all {viol_units}."
        )
    health = card.get("pitfallHealth") or {}
    if health:
        print(
            f"Pitfalls file: {health.get('bulletCount', 0)} bullets, "
            f"{health.get('byteSize', 0)} bytes -> {health.get('status', 'unknown')}"
        )
    for idx, item in enumerate(card.get("operatorBrief") or [], start=1):
        print(f"\n{idx}. [{item.get('tierLabel')}] {item.get('title')}")
        print(f"   Saw: {item.get('evidence')}")
        print(f"   Do: {item.get('action')}")
        print(f"   Impact: {item.get('impact')}")
        print(f"   Why not the alternative: {item.get('risk')}")
    return 0


def cmd_pitfalls(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    pitfalls_path = resolve_pitfalls_path(repo_root, args.pitfalls_file)
    raw_md = pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
    if getattr(args, "add", None) is not None:
        return _cmd_pitfalls_add(args, repo_root=repo_root, pitfalls_path=pitfalls_path)
    if not pitfalls_path.is_file():
        if getattr(args, "audit", False):
            missing = {
                "path": str(pitfalls_path),
                "exists": False,
                **cli_attr("audit_pitfalls_markdown", audit_pitfalls_markdown)(""),
            }
            print(json.dumps(missing, indent=2) if args.json else "No review-pitfalls.md yet.")
            return 0
        payload = {
            "path": str(pitfalls_path),
            "exists": False,
            "issue": args.issue,
            "areas": [],
            "filtered": False,
            "sections_kept": 0,
            "sections_total": 0,
            "markdown": "",
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        return 0

    if getattr(args, "audit", False):
        health = {
            "path": str(pitfalls_path),
            "exists": True,
            **cli_attr("audit_pitfalls_markdown", audit_pitfalls_markdown)(raw_md),
        }
        if args.json:
            print(json.dumps(health, indent=2))
        else:
            print(
                f"{pitfalls_path.name}: {health['bulletCount']} bullets "
                f"(budget {health['maxBullets']}), {health['byteSize']} bytes "
                f"(budget {health['maxBytes']}), {health['untaggedBullets']} without an "
                f"[area:*] tag -> {health['status']}"
            )
            for area, count in health["byAreaCounts"].items():
                print(f"  {area}: {count}")
        return 0
    area_list: list[str] = []
    for raw_item in args.area or []:
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            if norm:
                label = f"area:{norm}"
                if label not in area_list:
                    area_list.append(label)

    include_all = bool(args.all)
    if not include_all and not area_list and args.issue is not None:
        backlog_source = resolve_backlog_source(repo_root, cfg)
        if backlog_source in {"local", "command"}:
            try:
                tickets = (
                    load_local_markdown_tickets(repo_root, cfg)
                    if backlog_source == "local"
                    else load_command_tickets(repo_root, cfg)
                )
                match = next((t for t in tickets if t["number"] == int(args.issue)), None)
                for lname in (match or {}).get("labels") or []:
                    if str(lname).strip().lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(str(lname))}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True
            except Exception:
                include_all = True
        else:
            # 1. Reuse cached issue labels from gh_meta_cache.json when available (0 API calls).
            raw_labels_found: list[str] | None = None
            cached_issue = read_gh_meta_cache(repo_root).get("issues", {}).get(str(int(args.issue)))
            if isinstance(cached_issue, dict) and isinstance(cached_issue.get("labels"), list):
                raw_labels_found = [str(lbl or "").strip() for lbl in cached_issue["labels"]]

            # 2. Otherwise query GitHub REST directly (0 GraphQL points).
            if raw_labels_found is None:
                try:
                    rest_iss = cli_attr("gh_rest_json", gh_rest_json)(
                        gh_cli,
                        f"repos/{remote.owner}/{remote.name}/issues/{int(args.issue)}",
                        host=remote.host,
                    )
                    if isinstance(rest_iss, dict) and isinstance(rest_iss.get("labels"), list):
                        raw_labels_found = [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                            for lbl in rest_iss["labels"]
                        ]
                except Exception:
                    raw_labels_found = None

            # 3. Only fall back to GraphQL if REST failed and GraphQL budget/cooldown is clear.
            if raw_labels_found is None:
                min_remaining = _resolve_graphql_min_remaining(cfg)
                budget_state = cli_attr(
                    "_probe_graphql_budget_if_needed", _probe_graphql_budget_if_needed
                )(
                    repo_root,
                    remote,
                    gh_cli=gh_cli,
                    min_remaining=min_remaining,
                )
                if not budget_state["active"]:
                    try:
                        iss_resp = cli_attr("gql", gql)(
                            """
                            query($o:String!, $r:String!, $i:Int!) {
                              rateLimit { limit remaining resetAt }
                              repository(owner: $o, name: $r) {
                                issue(number: $i) {
                                  number
                                  labels(first: 25) { nodes { name } }
                                }
                              }
                            }
                            """,
                            gh_cli=gh_cli,
                            host=remote.host,
                            o=remote.owner,
                            r=remote.name,
                            i=int(args.issue),
                        )
                        _observe_graphql_rate_limit(
                            iss_resp,
                            host=remote.host,
                            repo_root=repo_root,
                            min_remaining=min_remaining,
                        )
                        iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get(
                            "issue"
                        ) or {}
                        raw_labels_found = [
                            str(lbl.get("name") or "").strip()
                            for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
                        ]
                    except RuntimeError as exc:
                        if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                            str(exc)
                        ):
                            _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                        include_all = True
                    except (Exception, SystemExit):
                        include_all = True
                else:
                    include_all = True

            if raw_labels_found is not None:
                for lname in raw_labels_found:
                    if lname.lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(lname)}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True

    res = cli_attr("filter_pitfalls_markdown", filter_pitfalls_markdown)(
        raw_md, area_list, include_all=include_all
    )
    payload = {
        "path": str(pitfalls_path),
        "exists": True,
        "issue": args.issue,
        "areas": area_list,
        **res,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(res["markdown"], end="")
    return 0


def _clean_audit_text(raw: Any) -> str:
    out_chars: list[str] = []
    for ch in str(raw or ""):
        if ch in ("\n", "\r", "\t"):
            out_chars.append(" ")
        elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
            out_chars.append("?")
        else:
            out_chars.append(ch)
    return re.sub(r"\s+", " ", "".join(out_chars)).strip()


def cmd_audit_project_data(args: argparse.Namespace) -> int:
    """List (and optionally remove with verified copies) saved data with no local evidence."""
    remove_mode = bool(getattr(args, "remove", False))
    raw_fp = getattr(args, "report_fingerprint", None)
    raw_marks = list(getattr(args, "remove_mark", None) or [])
    raw_lanes = list(getattr(args, "remove_lane", None) or [])

    def _fail_msg(message: str, *, file_path: str = "") -> int:
        if args.json:
            err_payload: dict[str, Any] = {
                "ok": False,
                "errors": [{"file": file_path, "message": message}],
            }
            if remove_mode:
                err_payload["copies"] = []
            print(json.dumps(err_payload, indent=2))
        else:
            print(_clean_audit_text(message) if remove_mode else message, file=sys.stderr)
        return 2

    if not remove_mode and (raw_fp is not None or raw_marks or raw_lanes):
        return _fail_msg(
            "audit-project-data: --report-fingerprint, --remove-mark, and --remove-lane "
            "require --remove."
        )

    clean_fp = ""
    if remove_mode:
        if raw_fp is None or not str(raw_fp).strip():
            return _fail_msg(
                "audit-project-data --remove requires --report-fingerprint <sha256> from "
                "the read-only audit run."
            )
        clean_fp = str(raw_fp).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", clean_fp):
            return _fail_msg(
                "audit-project-data --remove: --report-fingerprint must be a 64-character "
                "hex SHA-256 fingerprint from the read-only audit run."
            )

    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    if raw_dir is not None and not str(raw_dir).strip():
        return _fail_msg("audit-project-data: --repo-dir was given an empty folder name.")
    discover_fn = cli_attr("discover_repo_root", discover_repo_root)
    if raw_dir is not None:
        target_path = Path(str(raw_dir)).expanduser().resolve()
        if not target_path.is_dir():
            return _fail_msg(
                f"Target folder does not exist or is not a directory: {target_path}",
                file_path=str(target_path),
            )
        repo_root = discover_fn(target_path)
    else:
        repo_root = discover_fn()

    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not board_main.is_file():
        return _fail_msg(
            f"The board sidecar was not found at {board_main}. The audit-project-data command "
            "needs the full plugin checkout, not the skill folder alone."
        )
    if not node_bin:
        return _fail_msg(
            "Node.js was not found on PATH. The project data audit is run by the board sidecar."
        )

    env = dict(os.environ)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    if explicit_cfg is not None and str(explicit_cfg).strip():
        cfg_candidate = Path(str(explicit_cfg).strip()).expanduser().resolve()
        if not cfg_candidate.is_file():
            return _fail_msg(
                f"Coordinator config file not found: {cfg_candidate}",
                file_path=str(cfg_candidate),
            )
        env["COORDINATOR_CONFIG_PATH"] = str(cfg_candidate)

    cmd = [
        str(node_bin),
        str(board_main),
        "--audit-project-data",
        "--repo-dir",
        str(repo_root),
    ]
    if remove_mode:
        cmd += ["--remove", "--report-fingerprint", clean_fp]
        for mark in raw_marks:
            cmd += ["--remove-mark", str(mark)]
        for lane in raw_lanes:
            cmd += ["--remove-lane", str(lane)]

    def _invoke_node() -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, timeout=60, env=env, check=False
            )
            return proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired:
            return -1, "", "The board sidecar did not answer within 60 seconds."

    if remove_mode:
        op_lock_path = repo_root / DEFAULT_RUNTIME_REL / "operator_state.json.lock"
        tmp_lock_name = (
            "swarm-coord-audit-remove-"
            + hashlib.sha256(str(repo_root).encode("utf-8")).hexdigest()[:16]
            + ".lock"
        )
        tmp_lock_path = Path(tempfile.gettempdir()) / tmp_lock_name
        with tmp_lock_path.open("a+", encoding="utf-8") as tmp_fh:
            try:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return _fail_msg(
                    "Another audit-project-data --remove run is active on this project."
                )
            try:
                if op_lock_path.exists():
                    with op_lock_path.open("r+", encoding="utf-8") as op_fh:
                        try:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            return _fail_msg(
                                "Another command holds runtime/operator_state.json.lock; "
                                "try again when it finishes.",
                                file_path=str(op_lock_path),
                            )
                        try:
                            rc, stdout_txt, stderr_txt = _invoke_node()
                        finally:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_UN)
                else:
                    rc, stdout_txt, stderr_txt = _invoke_node()
            finally:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_UN)
                with contextlib.suppress(OSError):
                    tmp_lock_path.unlink()
    else:
        rc, stdout_txt, stderr_txt = _invoke_node()

    if rc == -1:
        return _fail_msg(stderr_txt)

    report: dict[str, Any] | None = None
    if stdout_txt.strip().startswith("{"):
        with contextlib.suppress(json.JSONDecodeError):
            parsed = json.loads(stdout_txt)
            if isinstance(parsed, dict):
                report = parsed

    if report is None:
        if rc != 0:
            msg = (stderr_txt or stdout_txt).strip()[:500] or "The board sidecar failed."
            return _fail_msg(msg)
        return _fail_msg("The board sidecar did not return JSON.")

    if remove_mode:
        if args.json:
            print(json.dumps(report, indent=2))
            return 0 if report.get("ok") else 2

        def _format_remove_row(row: dict[str, Any]) -> str:
            iss_num = int(row.get("issue") or 0)
            row_slug = _clean_audit_text(row.get("repoSlug")) or "unknown"
            title_txt = _clean_audit_text(row.get("title"))
            reason_txt = _clean_audit_text(row.get("reason"))
            if row.get("isWorkLane"):
                ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
                label_txt = f"lane {ws_slug} ({row_slug}#{iss_num})"
            else:
                key_txt = _clean_audit_text(row.get("key")) or f"{row_slug}#{iss_num}"
                label_txt = key_txt
            title_part = f" [{title_txt}]" if title_txt else ""
            return f"{label_txt}{title_part} — {reason_txt}"

        copies_list = report.get("copies") or []
        if not report.get("ok"):
            saw_board_running = False
            saw_review_hint = False
            for err in report.get("errors") or []:
                msg = _clean_audit_text(err.get("message") or err.get("file"))
                if "board sidecar" in msg.lower() or "main.mjs" in msg.lower():
                    saw_board_running = True
                if "Review & clean up" in msg:
                    saw_review_hint = True
                print(msg, file=sys.stderr)
            if saw_board_running and not saw_review_hint:
                print(
                    'Use "Review & clean up…" on the board notice, '
                    "or close the board and run again.",
                    file=sys.stderr,
                )
            if report.get("removed"):
                removed_items = report.get("removedItems") or {}
                print("Already removed from replaced file(s):", file=sys.stderr)
                for row in removed_items.get("historyRows") or []:
                    print(f"  - history row: {_format_remove_row(row)}", file=sys.stderr)
                for lane in removed_items.get("workLanes") or []:
                    print(f"  - work lane: {_format_remove_row(lane)}", file=sys.stderr)
                for banner in removed_items.get("dismissedBanners") or []:
                    b_key = _clean_audit_text(banner.get("key"))
                    b_reason = _clean_audit_text(banner.get("reason"))
                    print(f"  - dismissed banner: {b_key} — {b_reason}", file=sys.stderr)
                for mark in removed_items.get("scorecardMarks") or []:
                    m_field = _clean_audit_text(mark.get("field"))
                    m_key = _clean_audit_text(mark.get("key"))
                    m_reason = _clean_audit_text(mark.get("reason"))
                    print(
                        f"  - Scorecard mark: {m_field}: {m_key} — {m_reason}",
                        file=sys.stderr,
                    )
                unchanged = report.get("unchangedFiles") or []
                if unchanged:
                    print("Unchanged files:", file=sys.stderr)
                    for u_path in unchanged:
                        print(f"  - {_clean_audit_text(u_path)}", file=sys.stderr)
                print(
                    "Run audit-project-data again from a fresh report to finish.",
                    file=sys.stderr,
                )
            if copies_list:
                print("Copies kept:", file=sys.stderr)
                for copy_rec in copies_list:
                    c_path = _clean_audit_text(copy_rec.get("copy"))
                    o_path = _clean_audit_text(copy_rec.get("original"))
                    print(f"  - {c_path} (from {o_path})", file=sys.stderr)
            return 2

        if not report.get("removed"):
            print("Nothing to remove; no files changed and no copies made.")
        else:
            removed_items = report.get("removedItems") or {}
            for row in removed_items.get("historyRows") or []:
                print(f"Removed history row: {_format_remove_row(row)}")
            for lane in removed_items.get("workLanes") or []:
                print(f"Removed work lane: {_format_remove_row(lane)}")
            for banner in removed_items.get("dismissedBanners") or []:
                b_key = _clean_audit_text(banner.get("key"))
                b_reason = _clean_audit_text(banner.get("reason"))
                print(f"Removed dismissed banner: {b_key} — {b_reason}")
            for mark in removed_items.get("scorecardMarks") or []:
                m_field = _clean_audit_text(mark.get("field"))
                m_key = _clean_audit_text(mark.get("key"))
                m_reason = _clean_audit_text(mark.get("reason"))
                print(f"Removed Scorecard mark: {m_field}: {m_key} — {m_reason}")
            print("Copies kept:")
            for copy_rec in copies_list:
                c_path = _clean_audit_text(copy_rec.get("copy"))
                o_path = _clean_audit_text(copy_rec.get("original"))
                print(f"  - {c_path} (from {o_path})")

        for row in report.get("keptForManualCheck") or []:
            print(f"Kept for manual check: {_format_remove_row(row)}")
        untouched = report.get("untouched") or {}
        for lane in untouched.get("workLanes") or []:
            print(f"Untouched work lane (pass --remove-lane to remove): {_format_remove_row(lane)}")
        for mark in untouched.get("scorecardMarks") or []:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            print(f"Untouched Scorecard mark (pass --remove-mark to remove): {m_field}: {m_key}")
        return 0

    if args.json:
        print(json.dumps(report, indent=2))
        if not report.get("ok"):
            return 2
        return 1 if report.get("hasFindings") else 0

    if not report.get("ok"):
        for err in report.get("errors") or []:
            print(_clean_audit_text(err.get("message") or err.get("file")), file=sys.stderr)
        return 2

    repo_info = report.get("repo") or {}
    slug_txt = _clean_audit_text(repo_info.get("repoSlug")) or "unknown"
    root_txt = _clean_audit_text(repo_info.get("repoRoot") or repo_root)
    print(f"Audit for {slug_txt} ({root_txt})")

    sources = report.get("evidenceSources") or {}
    read_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("read") or []) if s.get("label")
    )
    absent_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("absent") or []) if s.get("label")
    )
    print(f"Evidence read: {read_labels or 'none'}")
    print(f"Evidence absent: {absent_labels or 'none'}")

    old_info = report.get("oldSharedFile") or {}
    if old_info.get("found"):
        had_state = old_info.get("hadStateFile")
        had_txt = (
            f" (hadStateFile: {'true' if had_state else 'false'})"
            if isinstance(had_state, bool)
            else ""
        )
        print(f"Old shared operator state: {_clean_audit_text(old_info.get('path'))}{had_txt}")
    else:
        print("Old shared operator state: absent")

    for skip in report.get("skippedLines") or []:
        print(
            f"Skipped malformed lines: {int(skip.get('count') or 0)} in "
            f"{_clean_audit_text(skip.get('file'))}"
        )

    def _format_row_line(row: dict[str, Any]) -> str:
        iss_num = int(row.get("issue") or 0)
        row_slug = _clean_audit_text(row.get("repoSlug")) or slug_txt
        title_txt = _clean_audit_text(row.get("title"))
        reason_txt = _clean_audit_text(row.get("reason"))
        if row.get("isWorkLane"):
            ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
            label_txt = f"lane {ws_slug} (#{iss_num}, {row_slug})"
        else:
            label_txt = f"#{iss_num} ({row_slug})"
        title_part = f" [{title_txt}]" if title_txt else ""
        return f"  - {label_txt}{title_part} — {reason_txt}"

    rows = report.get("historyRows") or []
    if not rows:
        print("History rows with no evidence: none")
    else:
        print(f"History rows with no evidence ({len(rows)}):")
        for row in rows:
            print(_format_row_line(row))

    diff_rows = report.get("nameDiffersWithEvidence") or []
    if not diff_rows:
        print("Rows whose project name differs with evidence here: none")
    else:
        print(
            "Rows whose project name differs with evidence here (check by hand) "
            f"({len(diff_rows)}):"
        )
        for row in diff_rows:
            print(_format_row_line(row))

    banners = report.get("dismissedBanners") or []
    if not banners:
        print("Dismissed banners for other or unknown swarms: none")
    else:
        print(f"Dismissed banners for other or unknown swarms ({len(banners)}):")
        for banner in banners:
            b_key = _clean_audit_text(banner.get("key"))
            b_reason = _clean_audit_text(banner.get("reason"))
            print(f"  - {b_key} — {b_reason}")

    marks = report.get("scorecardMarks") or []
    if not marks:
        print("Scorecard marks matching old shared file: none")
    else:
        print(f"Scorecard marks matching old shared file ({len(marks)}):")
        for mark in marks:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            m_reason = _clean_audit_text(mark.get("reason"))
            print(f"  - {m_field}: {m_key} — {m_reason}")

    print(f"Report fingerprint: {_clean_audit_text(report.get('reportFingerprint'))}")

    return 1 if report.get("hasFindings") else 0
