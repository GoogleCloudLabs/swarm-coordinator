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

"""Check that a pull request links an issue that is marked ready.

A pull request passes when:

* it carries the label `no-issue-needed`, or
* its text links at least one issue with a closing word ("Closes #12"), and every issue
  linked that way is open and carries `ready-for-agent` or `ready-for-human`.

The script reads the event file the workflow run is given (the pull request's text and
labels) and asks the code host for the labels of the linked issues. It never reads or runs
the code the pull request brings, and it never prints text taken from the pull request:
a line of output that starts with two colons is a command to the runner.

Exit codes: 0 pass, 1 fail, 2 the event could not be read.
"""

from __future__ import annotations

import bisect
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Mapping
from typing import Any

READY_LABELS = ("ready-for-agent", "ready-for-human")
SKIP_LABEL = "no-issue-needed"
EXEMPT_AUTHORS = ("dependabot[bot]",)
# A pull request that closes more issues than this should be split.
MAX_LINKED_ISSUES = 10

_CLOSING_WORD = r"(?<![A-Za-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::?[ \t]+)"
_REPO_NAME = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")


_FENCE = re.compile(r" {0,3}(`{3,}|~{3,})")
_QUOTE = re.compile(r"(?: {0,3}> ?)+")
_COMMENT_LINE = re.compile(r" {0,3}<!--")
_INDENTED = re.compile(r" {4}| {0,3}\t")
_LIST_ITEM = re.compile(r"\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)")
_BACKTICKS = re.compile(r"`+")
# Stands in for a stretch of code or a comment, so the words on either side do not join up.
_CODE_MARK = "\x00"


def _paragraphs(text: str) -> list[str]:
    """The paragraphs of plain text: no fenced or indented code, no comment blocks."""
    done: list[str] = []
    lines: list[str] = []

    def close() -> None:
        if lines:
            done.append("\n".join(lines))
            lines.clear()

    fence = ""
    in_comment = False
    block_depth = 0
    in_code = False
    after_list = False
    after_blank = True
    for raw in text.split("\n"):
        quote = _QUOTE.match(raw)
        depth = quote.group(0).count(">") if quote else 0
        if (fence or in_comment) and depth < block_depth:
            # The quote that held the open block has ended, and the block with it.
            fence = ""
            in_comment = False
        if fence or in_comment:
            # Inside a block, only the quote marks it was opened under are not its text.
            held = re.match(r"(?: {0,3}> ?){" + str(block_depth) + "}", raw)
            line = raw[held.end() :] if held else raw
        else:
            line = raw[quote.end() :] if quote else raw
        if fence:
            match = _FENCE.match(line)
            if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= len(fence):
                if not line[match.end() :].strip():
                    fence = ""
            continue
        if in_comment:
            end = line.find("-->")
            if end < 0:
                continue
            in_comment = False
            line = line[end + 3 :]
        if not line.strip():
            close()
            after_blank = True
            continue
        match = _FENCE.match(line)
        if match and not (match.group(1)[0] == "`" and "`" in line[match.end() :]):
            close()
            fence = match.group(1)
            block_depth = depth
            in_code = after_blank = False
            continue
        if _COMMENT_LINE.match(line):
            # A comment at the start of a line is a block of its own. Left open, it runs on
            # until a line closes it.
            close()
            start = line.index("<!--")
            if line.startswith(">", start + 4):
                end = start + 5
            elif line.startswith("->", start + 4):
                end = start + 6
            else:
                found = line.find("-->", start + 4)
                end = found + 3 if found >= 0 else -1
            if end < 0:
                in_comment = True
                block_depth = depth
            elif line[end:].strip():
                lines.append(line[end:])
            in_code = after_blank = False
            continue
        indented = bool(_INDENTED.match(line))
        if indented and not after_list and (after_blank or in_code):
            close()
            in_code = True
            after_blank = False
            continue
        in_code = False
        if _LIST_ITEM.match(line):
            after_list = True
        elif after_blank and not indented:
            after_list = False
        lines.append(line)
        after_blank = False
    close()
    return done


def _without_inline_code(text: str) -> str:
    """One paragraph without its code spans and its closed comments. One pass."""
    # Where each run of backticks starts, by its length, to find the run that closes a span.
    runs: dict[int, list[int]] = {}
    length_at: dict[int, int] = {}
    for match in _BACKTICKS.finditer(text):
        runs.setdefault(len(match.group(0)), []).append(match.start())
        length_at[match.start()] = len(match.group(0))
    parts: list[str] = []
    at = 0
    tick = comment = -2
    may_close = True
    while True:
        if tick != -1 and tick < at:
            tick = text.find("`", at)
        if comment != -1 and comment < at:
            comment = text.find("<!--", at)
        starts = [pos for pos in (tick, comment) if pos >= 0]
        if not starts:
            break
        start = min(starts)
        parts.append(text[at:start])
        if start == comment:
            after = start + 4
            end = -1
            if text.startswith(">", after):
                end = after + 1
            elif text.startswith("->", after):
                end = after + 2
            elif may_close:
                found = text.find("-->", after)
                if found < 0:
                    may_close = False
                else:
                    end = found + 3
            if end < 0:
                parts.append("<!--")
                at = after
            else:
                parts.append(_CODE_MARK)
                at = end
            continue
        length = length_at[start]
        same = runs[length]
        closing = bisect.bisect_right(same, start)
        if closing < len(same):
            parts.append(_CODE_MARK)
            at = same[closing] + length
        else:
            parts.append(text[start : start + length])
            at = start + length
    parts.append(text[at:])
    return "".join(parts)


def _visible_text(text: str) -> str:
    """The text as the code host reads it for links: no code and no HTML comments.

    The code host links a closing word only in plain text. A word inside a code span, a
    code block or a comment links nothing, so it is dropped here.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return "\n\n".join(_without_inline_code(part) for part in _paragraphs(text))


def linked_issue_numbers(
    body: str | None, repo: str, server_url: str = "https://github.com"
) -> list[int]:
    """Issue numbers of this repository that the text closes, in order, each once."""
    if not body or not isinstance(body, str):
        return []
    here = re.escape(repo)
    url = re.escape(server_url.rstrip("/")) + "/" + here + r"/issues/"
    pattern = re.compile(
        _CLOSING_WORD + r"(?:(?:" + here + r")?#|" + url + r")(\d{1,9})(?![A-Za-z0-9_])",
        re.IGNORECASE,
    )
    numbers: list[int] = []
    for match in pattern.finditer(_visible_text(body)):
        number = int(match.group(1))
        if number > 0 and number not in numbers:
            numbers.append(number)
    return numbers


def evaluate(
    pr_labels: Iterable[str],
    linked: list[int],
    issues: Mapping[int, Mapping[str, Any] | None],
    *,
    author: str = "",
) -> tuple[bool, str]:
    """Whether the pull request passes, and a sentence saying why."""
    if author.lower() in EXEMPT_AUTHORS:
        return True, "The pull request was opened by an exempt dependency bot."
    if any(str(label).lower() == SKIP_LABEL for label in pr_labels):
        return True, f"The pull request carries the label {SKIP_LABEL}."
    ready = " or ".join(READY_LABELS)
    if not linked:
        return False, (
            "The pull request links no issue. Add a line such as 'Closes #<number>' to its "
            f"description, naming an issue that is marked {ready}. A maintainer can add the "
            f"label {SKIP_LABEL} to a pull request that needs no issue."
        )
    if len(linked) > MAX_LINKED_ISSUES:
        return False, (
            f"The pull request closes more than {MAX_LINKED_ISSUES} issues. Split it into "
            "smaller pull requests."
        )
    problems: list[str] = []
    for number in linked:
        issue = issues.get(number)
        if issue is None:
            problems.append(f"Issue #{number} could not be read.")
        elif issue.get("is_pull_request"):
            problems.append(f"#{number} is a pull request, not an issue.")
        elif str(issue.get("state", "")).lower() != "open":
            problems.append(f"Issue #{number} is closed. Link an open issue.")
        elif not any(str(label).lower() in READY_LABELS for label in issue.get("labels") or ()):
            problems.append(
                f"Issue #{number} is not marked {ready}. Wait for a maintainer to mark it ready."
            )
    if problems:
        return False, " ".join(problems)
    return True, "Every linked issue is marked ready: " + ", ".join(f"#{n}" for n in linked) + "."


def fetch_issue(repo: str, number: int, token: str, api_url: str) -> dict[str, Any] | None:
    """The labels of one issue, or None when it cannot be read."""
    if not _REPO_NAME.fullmatch(repo) or not api_url.startswith("https://"):
        return None
    request = urllib.request.Request(
        f"{api_url.rstrip('/')}/repos/{repo}/issues/{int(number)}",
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "pr-issue-check",
            **({"Authorization": f"Bearer {token}"} if token else {}),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:  # noqa: S310
            data = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    labels = [
        str(label.get("name", "")) if isinstance(label, dict) else str(label)
        for label in data.get("labels") or ()
    ]
    return {
        "labels": labels,
        "is_pull_request": "pull_request" in data,
        "state": str(data.get("state", "")),
    }


def main(out: Callable[[str], None] = print) -> int:
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    try:
        with open(os.environ.get("GITHUB_EVENT_PATH", ""), encoding="utf-8") as handle:
            event = json.load(handle)
        pull = event["pull_request"]
        if not isinstance(pull, dict) or not _REPO_NAME.fullmatch(repo):
            raise ValueError("not a pull request event")
    except (OSError, ValueError, KeyError, TypeError):
        out("The pull request event could not be read, so nothing was checked.")
        return 2

    labels = [
        str(label.get("name", "")) for label in pull.get("labels") or () if isinstance(label, dict)
    ]
    user = pull.get("user")
    author = str(user.get("login", "")) if isinstance(user, dict) else ""
    linked: list[int] = []
    issues: dict[int, dict[str, Any] | None] = {}
    if author.lower() not in EXEMPT_AUTHORS and not any(
        label.lower() == SKIP_LABEL for label in labels
    ):
        linked = linked_issue_numbers(
            pull.get("body"), repo, os.environ.get("GITHUB_SERVER_URL", "https://github.com")
        )
        if len(linked) <= MAX_LINKED_ISSUES:
            token = os.environ.get("GITHUB_TOKEN", "")
            api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com")
            for number in linked:
                issues[number] = fetch_issue(repo, number, token, api_url)

    ok, why = evaluate(labels, linked, issues, author=author)
    out(("PASS: " if ok else "FAIL: ") + why)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
