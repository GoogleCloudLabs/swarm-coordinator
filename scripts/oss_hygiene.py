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

"""Zero-dependency open-source hygiene and leak-prevention gate."""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

HEADER_EXTENSIONS = {
    ".py",
    ".go",
    ".ts",
    ".tsx",
    ".swift",
    ".mjs",
    ".js",
    ".css",
    ".html",
    ".svg",
    ".sh",
    ".yml",
    ".yaml",
    ".toml",
}

BINARY_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".bmp",
    ".tiff",
    ".avif",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".eot",
    ".pdf",
    ".zip",
    ".tar",
    ".gz",
    ".tgz",
    ".bz2",
    ".xz",
    ".7z",
    ".jar",
    ".whl",
    ".wasm",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".bin",
    ".mp3",
    ".mp4",
    ".mov",
    ".wav",
}

# Screenshots and short demo GIFs for the docs are the only binary files the repository keeps:
# PNG and GIF files directly inside this folder, each no larger than its limit.
DOC_IMAGE_DIR = "docs/images"
DOC_IMAGE_SUFFIX = ".png"
DOC_IMAGE_LIMIT_BYTES = 1_000_000
DOC_GIF_SUFFIX = ".gif"
DOC_GIF_LIMIT_BYTES = 3_000_000
# A picture cannot be searched for names the way text can, so the only parts of a PNG that
# are let through are the ones that hold the picture itself: no text, no camera data, no
# chunk of an unknown kind, and nothing after the end of the image.
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PNG_ALLOWED_CHUNKS = frozenset(
    {"IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "pHYs"}
)
GIF_SIGNATURES = (b"GIF87a", b"GIF89a")
GIF_LOOP_APP_ID = b"NETSCAPE2.0"

REQUIRED_README_SNIPPETS = (
    "This is not an officially supported Google product",
    "not eligible for the Google Open Source Software Vulnerability Rewards Program",
)


# The code of conduct names the person reports go to. It is the one file, by exact path
# from the repository root, that may hold an employee address.
EMAIL_ALLOWED_FILE = "CODE_OF_CONDUCT.md"
EXTRA_RULES_ENV = "OSS_HYGIENE_EXTRA_RULES"


@dataclass(frozen=True)
class LeakRule:
    name: str
    pattern: re.Pattern[str]
    allow_files: frozenset[str] = frozenset()


LEAK_RULES: tuple[LeakRule, ...] = (
    LeakRule(
        "employee-email",
        re.compile(r"[A-Za-z0-9._%+-]+@google\.com\b", re.IGNORECASE),
        frozenset({EMAIL_ALLOWED_FILE}),
    ),
    LeakRule(
        "credential-pattern",
        re.compile(
            r"(?:"
            r"gh[pousr]_[A-Za-z0-9_]{20,}"
            r"|github_pat_[A-Za-z0-9_]{20,}"
            r"|AIza[0-9A-Za-z_-]{35}"
            r"|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"
            r")"
        ),
    ),
)


def load_extra_rules(paths: Sequence[Path]) -> tuple[list[LeakRule], list[Finding]]:
    """Load additional regex rules from external JSON files outside the repository."""
    loaded: list[LeakRule] = []
    errors: list[Finding] = []
    for path in paths:
        label = str(path)
        try:
            raw_text = path.read_text(encoding="utf-8")
        except OSError as exc:
            errors.append(
                Finding(
                    label,
                    1,
                    "extra-rules-error",
                    f"Cannot read extra rules file ({exc.strerror or exc}).",
                )
            )
            continue
        try:
            payload = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            errors.append(
                Finding(label, 1, "extra-rules-error", f"Invalid JSON in extra rules file: {exc}")
            )
            continue
        raw_rules = payload.get("rules") if isinstance(payload, dict) else None
        if not isinstance(raw_rules, list):
            errors.append(
                Finding(
                    label,
                    1,
                    "extra-rules-error",
                    "Extra rules file must be a JSON object with a 'rules' list.",
                )
            )
            continue
        for idx, entry in enumerate(raw_rules):
            if not isinstance(entry, dict):
                errors.append(
                    Finding(
                        label,
                        1,
                        "extra-rules-error",
                        f"Rule #{idx + 1} must be a JSON object.",
                    )
                )
                continue
            name = entry.get("name")
            pattern_str = entry.get("pattern")
            ignore_case = entry.get("ignore_case", False)
            allow_files = entry.get("allow_files", [])
            if (
                not isinstance(name, str)
                or not name.strip()
                or not isinstance(pattern_str, str)
                or not pattern_str
                or not isinstance(ignore_case, bool)
                or not isinstance(allow_files, list)
                or not all(isinstance(item, str) for item in allow_files)
            ):
                errors.append(
                    Finding(
                        label,
                        1,
                        "extra-rules-error",
                        f"Rule #{idx + 1} has invalid fields.",
                    )
                )
                continue
            flags = re.IGNORECASE if ignore_case else 0
            try:
                compiled = re.compile(pattern_str, flags)
            except re.error as exc:
                errors.append(
                    Finding(
                        label,
                        1,
                        "extra-rules-error",
                        f"Rule {name!r} has an invalid regex: {exc}",
                    )
                )
                continue
            loaded.append(LeakRule(name.strip(), compiled, frozenset(allow_files)))
    return loaded, errors


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    rule: str
    detail: str


_IGNORED_WALK_DIRS = frozenset(
    {
        ".git",
        ".local",
        "__pycache__",
        "node_modules",
        ".venv",
        ".pytest_cache",
        ".ruff_cache",
        ".mypy_cache",
    }
)


def _list_repo_entries(root: Path) -> tuple[list[Path], list[Finding]]:
    """Return tracked and untracked non-ignored paths under root plus any listing error."""
    git_dir = root / ".git"
    if git_dir.exists():
        proc = subprocess.run(
            [
                "git",
                "-C",
                str(root),
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", errors="replace").strip()
            detail = err or f"exit code {proc.returncode}"
            return [], [Finding(".", 1, "git-list-failed", f"git ls-files failed: {detail}")]
        files = [root / os.fsdecode(raw) for raw in proc.stdout.split(b"\x00") if raw]
        return sorted(files), []

    results: list[Path] = []
    for path in root.rglob("*"):
        rel_parts = path.relative_to(root).parts
        if any(part in _IGNORED_WALK_DIRS for part in rel_parts):
            continue
        if path.is_dir() and not path.is_symlink():
            continue
        results.append(path)
    return sorted(results), []


def list_repo_files(root: Path) -> list[Path]:
    """Return tracked and untracked non-ignored paths under root."""
    entries, _ = _list_repo_entries(root)
    return entries


def png_problem(data: bytes) -> tuple[str, str] | None:
    """Return (rule, detail) when a PNG holds more than a picture, or cannot be read."""
    if not data.startswith(PNG_SIGNATURE):
        return ("image-unreadable", "The file is not a PNG image.")
    pos = len(PNG_SIGNATURE)
    while True:
        if pos + 12 > len(data):
            return ("image-unreadable", "The PNG ends before its end-of-image chunk.")
        length = int.from_bytes(data[pos : pos + 4], "big")
        kind = data[pos + 4 : pos + 8].decode("latin-1")
        pos += 12 + length
        if pos > len(data):
            return ("image-unreadable", f"The PNG chunk {kind!r} runs past the end of the file.")
        if kind not in PNG_ALLOWED_CHUNKS:
            return (
                "image-metadata",
                f"The PNG holds a {kind!r} chunk. Text, camera data and unknown chunks are not "
                "allowed in a screenshot; save it again without them.",
            )
        if kind == "IEND":
            break
    if pos != len(data):
        return ("image-metadata", "The PNG holds data after the end of the image.")
    return None


def _skip_gif_subblocks(data: bytes, pos: int) -> int | None:
    """Walk GIF data sub-blocks through their zero terminator, or return None if truncated."""
    while True:
        if pos >= len(data):
            return None
        block_len = data[pos]
        pos += 1
        if block_len == 0:
            return pos
        if pos + block_len > len(data):
            return None
        pos += block_len


def _gif_extension_problem(
    data: bytes, pos: int, saw_loop_block: bool
) -> tuple[int, bool, tuple[str, str] | None]:
    """Parse one GIF extension block starting after 0x21; return (next_pos, saw_loop, problem)."""
    if pos >= len(data):
        return pos, saw_loop_block, ("image-unreadable", "The GIF extension is truncated.")
    label = data[pos]
    pos += 1

    if label == 0xF9:
        if pos >= len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF graphic control block is truncated.",
                ),
            )
        block_len = data[pos]
        pos += 1
        if block_len != 4:
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF graphic control block has an invalid size.",
                ),
            )
        if pos + 4 >= len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF graphic control block is truncated.",
                ),
            )
        pos += 4
        if data[pos] != 0:
            if _skip_gif_subblocks(data, pos) is None:
                return (
                    pos,
                    saw_loop_block,
                    (
                        "image-unreadable",
                        "The GIF graphic control block is truncated.",
                    ),
                )
            return (
                pos,
                saw_loop_block,
                (
                    "image-metadata",
                    "The GIF graphic control block holds extra data.",
                ),
            )
        return pos + 1, saw_loop_block, None

    if label == 0xFF:
        if pos >= len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF application block is truncated.",
                ),
            )
        app_len = data[pos]
        pos += 1
        if pos + app_len > len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF application block runs past the end of the file.",
                ),
            )
        app_id = data[pos : pos + app_len]
        pos += app_len
        if app_id != GIF_LOOP_APP_ID:
            if _skip_gif_subblocks(data, pos) is None:
                return (
                    pos,
                    saw_loop_block,
                    (
                        "image-unreadable",
                        "The GIF application block runs past the end of the file.",
                    ),
                )
            return (
                pos,
                saw_loop_block,
                (
                    "image-metadata",
                    "The GIF holds an application block. Only the loop-count block is allowed.",
                ),
            )
        if pos >= len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF loop-count block is truncated.",
                ),
            )
        if data[pos] != 3 or pos + 4 >= len(data):
            if _skip_gif_subblocks(data, pos) is None:
                return (
                    pos,
                    saw_loop_block,
                    (
                        "image-unreadable",
                        "The GIF loop-count block runs past the end of the file.",
                    ),
                )
            return (
                pos,
                saw_loop_block,
                (
                    "image-metadata",
                    "The GIF loop-count block has a disallowed sub-block layout.",
                ),
            )
        if data[pos + 1] != 1 or data[pos + 4] != 0:
            if _skip_gif_subblocks(data, pos) is None:
                return (
                    pos,
                    saw_loop_block,
                    (
                        "image-unreadable",
                        "The GIF loop-count block runs past the end of the file.",
                    ),
                )
            return (
                pos,
                saw_loop_block,
                (
                    "image-metadata",
                    "The GIF loop-count block holds unexpected data.",
                ),
            )
        if saw_loop_block:
            return (
                pos,
                saw_loop_block,
                (
                    "image-metadata",
                    "The GIF holds more than one loop-count block.",
                ),
            )
        return pos + 5, True, None

    if label == 0x01:
        if pos >= len(data):
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF plain-text block is truncated.",
                ),
            )
        header_len = data[pos]
        pos += 1
        if pos + header_len > len(data) or _skip_gif_subblocks(data, pos + header_len) is None:
            return (
                pos,
                saw_loop_block,
                (
                    "image-unreadable",
                    "The GIF plain-text block runs past the end of the file.",
                ),
            )
        return (
            pos,
            saw_loop_block,
            (
                "image-metadata",
                "The GIF holds a plain-text block, which is not allowed.",
            ),
        )

    if _skip_gif_subblocks(data, pos) is None:
        return (
            pos,
            saw_loop_block,
            (
                "image-unreadable",
                f"The GIF extension (0x{label:02x}) runs past the end of the file.",
            ),
        )
    if label == 0xFE:
        return (
            pos,
            saw_loop_block,
            (
                "image-metadata",
                "The GIF holds a comment block, which is not allowed.",
            ),
        )
    return (
        pos,
        saw_loop_block,
        (
            "image-metadata",
            f"The GIF holds a disallowed extension block (0x{label:02x}).",
        ),
    )


def gif_problem(data: bytes) -> tuple[str, str] | None:
    """Return (rule, detail) when a GIF holds disallowed blocks, or cannot be read."""
    if not data.startswith(GIF_SIGNATURES):
        return ("image-unreadable", "The file is not a GIF image.")
    pos = 6
    if pos + 7 > len(data):
        return ("image-unreadable", "The GIF screen descriptor is truncated.")
    screen_packed = data[pos + 4]
    pos += 7
    if screen_packed & 0x80:
        gct_bytes = 3 * (1 << ((screen_packed & 0x07) + 1))
        if pos + gct_bytes > len(data):
            return ("image-unreadable", "The GIF global color table runs past the end of the file.")
        pos += gct_bytes

    frame_count = 0
    saw_loop_block = False
    while True:
        if pos >= len(data):
            return ("image-unreadable", "The GIF ends before its end-of-image marker.")
        introducer = data[pos]
        pos += 1
        if introducer == 0x3B:
            break
        if introducer == 0x2C:
            if pos + 9 > len(data):
                return ("image-unreadable", "The GIF image descriptor is truncated.")
            img_packed = data[pos + 8]
            pos += 9
            if img_packed & 0x80:
                lct_bytes = 3 * (1 << ((img_packed & 0x07) + 1))
                if pos + lct_bytes > len(data):
                    return (
                        "image-unreadable",
                        "The GIF local color table runs past the end of the file.",
                    )
                pos += lct_bytes
            if pos >= len(data):
                return ("image-unreadable", "The GIF image data is truncated.")
            pos += 1  # LZW minimum code size
            next_pos = _skip_gif_subblocks(data, pos)
            if next_pos is None:
                return ("image-unreadable", "The GIF image data runs past the end of the file.")
            pos = next_pos
            frame_count += 1
            continue
        if introducer == 0x21:
            pos, saw_loop_block, problem = _gif_extension_problem(data, pos, saw_loop_block)
            if problem is not None:
                return problem
            continue
        return ("image-unreadable", f"The GIF holds an unknown block (0x{introducer:02x}).")

    if pos != len(data):
        return ("image-metadata", "The GIF holds data after the end of the image.")
    if frame_count == 0:
        return ("image-unreadable", "The GIF holds no image frames.")
    return None


def has_apache_header(text: str) -> bool:
    head = "\n".join(text.splitlines()[:25])
    return (
        "Copyright 2026 Google LLC" in head
        and "Licensed under the Apache License, Version 2.0" in head
        and "http://www.apache.org/licenses/LICENSE-2.0" in head
    )


# Some hosts load only this many bytes of a skill file's body, and say nothing about the
# rest. The same limit is kept for the reference files a skill links to.
SKILL_BODY_LIMIT_BYTES = 24_000
_FRONT_MATTER_RE = re.compile(r"\A---\n.*?\n---\n", re.DOTALL)


def skill_body_bytes(text: str) -> int:
    """The size of a skill file's body in bytes: the text after the front matter."""
    return len(_FRONT_MATTER_RE.sub("", text, count=1).encode("utf-8"))


def is_skill_or_reference_file(rel: str) -> bool:
    """A `SKILL.md`, or a Markdown file anywhere under a skill's `references` folder."""
    parts = Path(rel).parts
    if not parts or parts[0] != "skills":
        return False
    if parts[-1] == "SKILL.md":
        return True
    return "references" in parts[1:-1] and parts[-1].endswith(".md")


def _check_symlink(file_path: Path, rel: str, suffix: str, resolved_root: Path) -> Finding | None:
    """Validate a symlink entry. Return a Finding if refused, or None to scan as text."""
    if suffix in BINARY_EXTENSIONS:
        return Finding(
            rel,
            1,
            "binary-symlink",
            f"Symlinks with binary file endings ({suffix}) are not allowed.",
        )
    try:
        st = os.stat(file_path)
        resolved_target = file_path.resolve(strict=True)
    except FileNotFoundError:
        return Finding(rel, 1, "broken-symlink", "Symlink target does not exist.")
    except OSError as exc:
        return Finding(
            rel,
            1,
            "broken-symlink",
            f"Symlink target cannot be resolved ({exc.strerror or exc}).",
        )
    if not resolved_target.is_relative_to(resolved_root):
        return Finding(
            rel,
            1,
            "symlink-outside-repo",
            "Symlink resolves outside the repository root.",
        )
    if not stat.S_ISREG(st.st_mode):
        return Finding(
            rel,
            1,
            "non-regular-file",
            "Symlink does not resolve to a regular file.",
        )
    if resolved_target.suffix.lower() in BINARY_EXTENSIONS:
        return Finding(
            rel,
            1,
            "binary-symlink",
            "Symlink resolves to a binary file, which is not allowed.",
        )
    return None


def _read_required_root_file(path: Path, name: str, findings: list[Finding]) -> str | None:
    """Read a required root file, appending missing-file if absent, or None if unreadable."""
    if not path.is_file():
        findings.append(Finding(name, 1, "missing-file", f"Root {name} file is missing."))
        return None
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        # The entry scan below reports unreadable-file once for tracked/listed paths.
        return None


def scan_repository(
    root: Path,
    extra_rules: Sequence[LeakRule] | None = None,
) -> list[Finding]:
    findings: list[Finding] = []
    active_rules: tuple[LeakRule, ...] = (*LEAK_RULES, *extra_rules) if extra_rules else LEAK_RULES

    license_text = _read_required_root_file(root / "LICENSE", "LICENSE", findings)
    if license_text is not None:
        if "Apache License" not in license_text or "Version 2.0, January 2004" not in license_text:
            findings.append(
                Finding("LICENSE", 1, "invalid-license", "LICENSE must contain Apache License 2.0.")
            )
        if "Google LLC" in license_text:
            findings.append(
                Finding(
                    "LICENSE",
                    1,
                    "modified-license",
                    "Do not insert a copyright holder into the root LICENSE file.",
                )
            )

    contributing_text = _read_required_root_file(
        root / "CONTRIBUTING.md", "CONTRIBUTING.md", findings
    )
    if contributing_text is not None and "cla.developers.google.com" not in contributing_text:
        findings.append(
            Finding(
                "CONTRIBUTING.md",
                1,
                "missing-cla",
                "CONTRIBUTING.md must link to cla.developers.google.com.",
            )
        )

    readme_text = _read_required_root_file(root / "README.md", "README.md", findings)
    if readme_text is not None:
        for snippet in REQUIRED_README_SNIPPETS:
            if snippet not in readme_text:
                findings.append(
                    Finding(
                        "README.md",
                        1,
                        "missing-disclaimer",
                        f"README.md missing required notice: {snippet!r}",
                    )
                )

    entries, list_findings = _list_repo_entries(root)
    findings.extend(list_findings)
    resolved_root = root.resolve()

    for file_path in entries:
        rel = file_path.relative_to(root).as_posix()
        suffix = file_path.suffix.lower()

        try:
            lst = os.lstat(file_path)
        except FileNotFoundError:
            findings.append(
                Finding(rel, 1, "unreadable-file", "Tracked path is missing from the working tree.")
            )
            continue
        except OSError as exc:
            findings.append(
                Finding(
                    rel,
                    1,
                    "unreadable-file",
                    f"Tracked path cannot be inspected ({exc.strerror or exc}).",
                )
            )
            continue

        if stat.S_ISLNK(lst.st_mode):
            symlink_finding = _check_symlink(file_path, rel, suffix, resolved_root)
            if symlink_finding is not None:
                findings.append(symlink_finding)
                continue
        elif not stat.S_ISREG(lst.st_mode):
            findings.append(
                Finding(rel, 1, "non-regular-file", "Tracked path is not a regular file.")
            )
            continue
        elif suffix in BINARY_EXTENSIONS:
            in_doc_dir = file_path.parent.relative_to(root).as_posix() == DOC_IMAGE_DIR
            if suffix == DOC_IMAGE_SUFFIX and in_doc_dir:
                limit = DOC_IMAGE_LIMIT_BYTES
                checker = png_problem
            elif suffix == DOC_GIF_SUFFIX and in_doc_dir:
                limit = DOC_GIF_LIMIT_BYTES
                checker = gif_problem
            else:
                findings.append(
                    Finding(
                        rel,
                        1,
                        "binary-artifact",
                        "Binary files should not be committed; prefer SVG/text. "
                        f"Only PNG and GIF images directly inside {DOC_IMAGE_DIR}/ are allowed.",
                    )
                )
                continue

            if lst.st_size > limit:
                findings.append(
                    Finding(
                        rel,
                        1,
                        "image-too-large",
                        f"Image is {lst.st_size} bytes; the limit is {limit}.",
                    )
                )
            else:
                try:
                    data = file_path.read_bytes()
                except OSError as exc:
                    findings.append(
                        Finding(
                            rel,
                            1,
                            "unreadable-file",
                            f"Tracked file cannot be read ({exc.strerror or exc}).",
                        )
                    )
                    continue
                problem = checker(data)
                if problem is not None:
                    findings.append(Finding(rel, 1, problem[0], problem[1]))
            continue

        try:
            text = file_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            findings.append(Finding(rel, 1, "non-utf8", "Tracked file is not valid UTF-8 text."))
            continue
        except OSError as exc:
            findings.append(
                Finding(
                    rel,
                    1,
                    "unreadable-file",
                    f"Tracked file cannot be read ({exc.strerror or exc}).",
                )
            )
            continue

        if suffix in HEADER_EXTENSIONS and not has_apache_header(text):
            findings.append(
                Finding(
                    rel,
                    1,
                    "missing-license-header",
                    "Source/config file is missing the Google LLC Apache 2.0 header.",
                )
            )

        if is_skill_or_reference_file(rel):
            size = skill_body_bytes(text)
            if size > SKILL_BODY_LIMIT_BYTES:
                findings.append(
                    Finding(
                        rel,
                        1,
                        "skill-body-too-large",
                        f"The body is {size} bytes; hosts load only the first "
                        f"{SKILL_BODY_LIMIT_BYTES}. Move detail into a reference file.",
                    )
                )

        for idx, line in enumerate(text.splitlines(), start=1):
            for rule in active_rules:
                if rel in rule.allow_files:
                    continue
                match = rule.pattern.search(line)
                if match:
                    token = match.group(0)
                    preview = token if rule.name != "credential-pattern" else f"{token[:6]}..."
                    findings.append(
                        Finding(rel, idx, rule.name, f"Matched forbidden pattern ({preview}).")
                    )

    return findings


def _resolve_extra_rule_paths(cli_paths: Sequence[Path] | None) -> list[Path]:
    paths: list[Path] = []
    env_val = os.environ.get(EXTRA_RULES_ENV, "").strip()
    if env_val:
        for raw in env_val.split(os.pathsep):
            item = raw.strip()
            if item:
                paths.append(Path(item).expanduser())
    if cli_paths:
        paths.extend(p.expanduser() for p in cli_paths)
    return paths


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run OSS license and leak-prevention checks.")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory to scan.",
    )
    parser.add_argument(
        "--extra-rules",
        action="append",
        type=Path,
        default=[],
        help=(
            "Optional path to a local JSON rules file outside the repository "
            f"(also read from {EXTRA_RULES_ENV})."
        ),
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()

    extra_rule_paths = _resolve_extra_rule_paths(args.extra_rules)
    extra_rules, rule_errors = load_extra_rules(extra_rule_paths)
    findings = [*rule_errors, *scan_repository(root, extra_rules=extra_rules)]
    if not findings:
        print(f"oss_hygiene: OK ({len(list_repo_files(root))} files verified)")
        return 0

    for item in findings:
        safe_path = item.path.encode("utf-8", errors="backslashreplace").decode("utf-8")
        print(f"{safe_path}:{item.line}: [{item.rule}] {item.detail}", file=sys.stderr)
    print(f"oss_hygiene: FAILED with {len(findings)} finding(s).", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
