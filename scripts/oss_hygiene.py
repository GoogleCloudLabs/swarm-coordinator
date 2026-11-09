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

"""Zero-dependency open-source hygiene and internal-leak gate."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

HEADER_EXTENSIONS = {
    ".py",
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
    ".woff",
    ".woff2",
    ".pdf",
}

REQUIRED_README_SNIPPETS = (
    "This is not an officially supported Google product",
    "not eligible for the Google Open Source Software Vulnerability Rewards Program",
)


def _join(*parts: str) -> str:
    """Assemble token fragments so this file stays clean under literal scanners."""
    return "".join(parts)


LEAK_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "internal-shortlink",
        re.compile(
            r"(?<![A-Za-z0-9_./\\-])(?:"
            + "|".join(
                (
                    _join("g", "o"),
                    _join("c", "l"),
                    _join("b"),
                    _join("x", "i", "d"),
                    _join("c", "r", "i", "t", "i", "q", "u", "e"),
                    _join("s", "p", "o", "n", "g", "e"),
                    _join("f", "u", "s", "i", "o", "n", "2"),
                    _join("g", "o", "o", "g", "l", "e", "3"),
                )
            )
            + r")/[A-Za-z0-9_.-]{2,}"
        ),
    ),
    (
        "internal-domain",
        re.compile(
            r"[A-Za-z0-9.-]*\.(?:"
            + "|".join(
                (
                    _join("c", "o", "r", "p", r"\.google\.com"),
                    _join("c", "o", "r", "p", r"\.goog"),
                    _join("g", "o", "o", "g", "l", "e", "p", "l", "e", "x", r"\.com"),
                )
            )
            + r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "employee-email",
        re.compile(
            r"[A-Za-z0-9._%+-]+@" + _join("g", "o", "o", "g", "l", "e", r"\.com") + r"\b",
            re.IGNORECASE,
        ),
    ),
    (
        "internal-codename",
        re.compile(
            r"\b(?:"
            + "|".join(
                (
                    _join("A", "r", "g", "o", "n"),
                    _join("C", "a", "r", "b", "o", "n"),
                    _join("F", "a", "b", "l", "e"),
                    _join("J", "e", "t", "s", "k", "i"),
                    _join("g", "g", "h"),
                    _join(
                        "M",
                        "o",
                        "d",
                        "e",
                        "l",
                        "R",
                        "e",
                        "c",
                        "o",
                        "m",
                        "m",
                        "e",
                        "n",
                        "d",
                        "a",
                        "t",
                        "i",
                        "o",
                        "n",
                        "s",
                    ),
                    _join("m", "o", "d", "e", "l", "r", "e", "c"),
                )
            )
            + r")\b"
        ),
    ),
    (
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


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    rule: str
    detail: str


def list_repo_files(root: Path) -> list[Path]:
    """Return tracked and untracked non-ignored files under root."""
    git_dir = root / ".git"
    if git_dir.exists():
        proc = subprocess.run(
            ["git", "-C", str(root), "ls-files", "--cached", "--others", "--exclude-standard"],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            files = [root / rel for rel in proc.stdout.splitlines() if rel.strip()]
            return sorted(p for p in files if p.is_file())

    results: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(root).parts
        if any(
            part
            in {
                ".git",
                ".local",
                "__pycache__",
                "node_modules",
                ".venv",
                ".pytest_cache",
                ".ruff_cache",
                ".mypy_cache",
            }
            for part in rel_parts
        ):
            continue
        results.append(path)
    return sorted(results)


def has_apache_header(text: str) -> bool:
    head = "\n".join(text.splitlines()[:25])
    return (
        "Copyright 2026 Google LLC" in head
        and "Licensed under the Apache License, Version 2.0" in head
        and "http://www.apache.org/licenses/LICENSE-2.0" in head
    )


def scan_repository(root: Path) -> list[Finding]:
    findings: list[Finding] = []

    license_path = root / "LICENSE"
    if not license_path.is_file():
        findings.append(
            Finding("LICENSE", 1, "missing-file", "Root Apache 2.0 LICENSE file is missing.")
        )
    else:
        license_text = license_path.read_text(encoding="utf-8", errors="replace")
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

    contributing_path = root / "CONTRIBUTING.md"
    if not contributing_path.is_file():
        findings.append(
            Finding("CONTRIBUTING.md", 1, "missing-file", "Root CONTRIBUTING.md file is missing.")
        )
    else:
        contributing_text = contributing_path.read_text(encoding="utf-8", errors="replace")
        if "cla.developers.google.com" not in contributing_text:
            findings.append(
                Finding(
                    "CONTRIBUTING.md",
                    1,
                    "missing-cla",
                    "CONTRIBUTING.md must link to cla.developers.google.com.",
                )
            )

    readme_path = root / "README.md"
    if not readme_path.is_file():
        findings.append(Finding("README.md", 1, "missing-file", "Root README.md file is missing."))
    else:
        readme_text = readme_path.read_text(encoding="utf-8", errors="replace")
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

    for file_path in list_repo_files(root):
        rel = file_path.relative_to(root).as_posix()
        suffix = file_path.suffix.lower()
        if suffix in BINARY_EXTENSIONS:
            findings.append(
                Finding(
                    rel,
                    1,
                    "binary-artifact",
                    "Binary files should not be committed; prefer SVG/text.",
                )
            )
            continue

        try:
            text = file_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            findings.append(Finding(rel, 1, "non-utf8", "Tracked file is not valid UTF-8 text."))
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

        for idx, line in enumerate(text.splitlines(), start=1):
            for rule_name, pattern in LEAK_RULES:
                match = pattern.search(line)
                if match:
                    token = match.group(0)
                    preview = token if rule_name != "credential-pattern" else f"{token[:6]}..."
                    findings.append(
                        Finding(rel, idx, rule_name, f"Matched forbidden pattern ({preview}).")
                    )

    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run OSS license and internal-leak hygiene checks."
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory to scan.",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()

    findings = scan_repository(root)
    if not findings:
        print(f"oss_hygiene: OK ({len(list_repo_files(root))} files verified)")
        return 0

    for item in findings:
        print(f"{item.path}:{item.line}: [{item.rule}] {item.detail}", file=sys.stderr)
    print(f"oss_hygiene: FAILED with {len(findings)} finding(s).", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
