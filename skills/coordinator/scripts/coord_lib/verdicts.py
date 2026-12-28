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

"""Adversarial and code review verdict parsing and summary helpers."""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import datetime
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    BOUNCE_ORIGIN_BUCKETS,
    ORIGIN_TAG_RE,
    RemoteRepoInfo,
    _is_bot_login,
    gh_rest_json,
    parse_iso_timestamp,
)

TRUSTED_AUTHOR_ASSOCIATIONS: frozenset[str] = frozenset({"OWNER", "MEMBER", "COLLABORATOR"})


def resolve_viewer_login(
    remote: RemoteRepoInfo | None,
    gh_cli: str = "gh",
    *,
    cache: dict[tuple[str, str], str] | None = None,
) -> str:
    """Return the authenticated viewer login (cached per key), failing closed to ''."""
    host = remote.host if remote is not None else "github.com"
    key = (gh_cli, host)
    if cache is not None and key in cache:
        return cache[key]
    login = ""
    try:
        user_obj = cli_attr("gh_rest_json", gh_rest_json)(
            gh_cli, "user", host=host, retries=1, timeout=5.0
        )
        if isinstance(user_obj, dict):
            login = str(user_obj.get("login") or "").strip()
    except Exception:
        login = ""
    if cache is not None:
        cache[key] = login
    return login


def configured_trusted_logins(cfg: dict[str, Any]) -> set[str]:
    """Return lower-cased logins from owner_login, teammate_logins, and default_reviewers."""
    trusted: set[str] = set()
    owner = str(cfg.get("owner_login") or "").strip().lower()
    if owner:
        trusted.add(owner)
    for key in ("teammate_logins", "default_reviewers"):
        raw = cfg.get(key)
        if isinstance(raw, list):
            for item in raw:
                norm = str(item or "").strip().lower()
                if norm:
                    trusted.add(norm)
    return trusted


def is_trusted_author(
    item: dict[str, Any],
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Callable[[], str] | None = None,
) -> bool:
    """True iff comment/review author has a trusted repo association or configured/viewer login."""
    if not isinstance(item, dict):
        return False
    assoc = (
        str(item.get("authorAssociation") or item.get("author_association") or "").strip().upper()
    )
    if assoc in TRUSTED_AUTHOR_ASSOCIATIONS:
        return True
    author_obj = item.get("author") or item.get("user") or {}
    login = (
        str(author_obj.get("login") or "").strip().lower() if isinstance(author_obj, dict) else ""
    )
    if not login:
        return False
    norm_trusted = {str(x).strip().lower() for x in (trusted_logins or ()) if str(x).strip()}
    if login in norm_trusted:
        return True
    if viewer_resolver is not None:
        viewer = str(viewer_resolver() or "").strip().lower()
        if viewer and login == viewer:
            return True
    return False


# ---------------------------------------------------------------------------
# Review verdict comments
#
# One parser for every place that reads a verdict out of a pull request comment. The
# principle: a rejection is easy to recognise and an approval is hard.
#
# Quoted lines and code blocks are never read. A comment is a review when it has a review
# heading or the reviewer's marker line. It is an approval only when the approval word
# stands in a verdict position: the end of the title, a Verdict line, or a line of its
# own. A heading with nothing clear under it is UNCLEAR, which is never approval. A
# comment that is not a review can still reject, through a Verdict line with a rejection
# word or the plugin's own "changes needed" event word. It can never approve.
# ---------------------------------------------------------------------------

VERDICT_LGTM = "LGTM"
VERDICT_CHANGES_NEEDED = "CHANGES_NEEDED"
VERDICT_UNCLEAR = "UNCLEAR"

_VERDICT_HEADER_LINES = 8
# A review title longer than this never approves. Real titles are far shorter, and the
# search for a verdict in a title takes time that grows with the square of its length.
_MAX_TITLE_LENGTH = 400
_NOT_APPROVED = (
    r"\b(?:NOT|NO|NEVER|NON)[_\s-]+(?:YET[_\s-]+)?(?:AN?[_\s-]+)?LGTM\b"
    r"|\bLGTM[_\s-]+(?:IS[_\s-]+)?(?:WITHHELD|PENDING|BLOCKED|DENIED|NOT[_\s-]+GRANTED)\b"
)
_ADV_REJECT_EVENT = r"\bADV_(?:REVIEW_)?CHANGES_NEEDED\b"
_ADV_REJECT_CORE = (
    r"\bCHANGES[_\s-]+(?:NEEDED|REQUESTED|REQUIRED)\b"
    r"|\bREQUEST(?:S|ED|ING)?[_\s-]+CHANGES\b|" + _NOT_APPROVED
)
_ADV_REJECT_MORE = (
    r"\bNEEDS?[_\s-]+CHANGES\b|(?<!NOT\s)(?<!NEVER\s)\bREJECT(?:ED)?\b"
    r"|\bNOT[_\s-]+APPROVED\b|\bBLOCKED\b|" + _ADV_REJECT_EVENT
)
# The review's name with up to three words inside it, as in "Adversarial Security Review",
# "Adversarial Security & Privacy Review" or "Adversarial Re-Review". The name ends at the
# first "Review".
_ADV_NAME = r"Adversarial\s+(?P<inner>(?:[\w&/+-]+,?\s+){0,3}?(?:\w+-)?)Review\b"
_VERDICT_KINDS: dict[str, dict[str, re.Pattern[str]]] = {
    "adversarial": {
        # A Markdown heading that holds the review's name opens a review, whatever words
        # come before the name. Up to three words may sit inside the name, as in
        # "Adversarial Security Review". The name ends at the first "Review".
        "name": re.compile(r"\b" + _ADV_NAME, re.IGNORECASE),
        # A line that is bold, or the plain first line, counts only when it starts with
        # the name, so "Addressed adversarial review findings" is not a review.
        "heading": re.compile(r"^[#*_\s]*(?:Gate\s+\d+\s+)?Adversarial\s+Review\b", re.IGNORECASE),
        # The same kind of line with words inside the name. It can reject, never approve:
        # a sentence may well start "Adversarial input is covered by review tests".
        "heading_wide": re.compile(r"^[#*_\s]*(?:Gate\s+\d+\s+)?" + _ADV_NAME, re.IGNORECASE),
        "approve": re.compile(r"LGTM", re.IGNORECASE),
        # The plugin's own event word for an approval. Status notes are written in this
        # word, so it is held tighter than LGTM: it approves only in the review that
        # opens the comment. See `_parse_review_section`.
        "approve_event": re.compile(r"ADV_REVIEW_CLEAN", re.IGNORECASE),
        # Words that may stand beside the approval word: after it, after a slash, or in
        # the bracket that follows it. LOOP_RESOLVED never approves when it stands alone.
        "beside": re.compile(r"LGTM|ADV_REVIEW_CLEAN|LOOP_RESOLVED", re.IGNORECASE),
        "reject": re.compile(_ADV_REJECT_CORE + "|" + _ADV_REJECT_MORE, re.IGNORECASE),
        # The rejection words read anywhere in a title and in a review's prose.
        "reject_core": re.compile(_ADV_REJECT_CORE, re.IGNORECASE),
        # More rejection words. These count only in a verdict position: after the
        # review's name on the title, and on a Verdict line. "Rejected-items recheck"
        # before the name, or "the earlier round was rejected" in prose, rejects nothing.
        "reject_more": re.compile(_ADV_REJECT_MORE, re.IGNORECASE),
        # In a comment that is not a review, this word in the author's own prose rejects.
        "event_reject": re.compile(_ADV_REJECT_EVENT, re.IGNORECASE),
        # The reviewer's marker line. It opens a review and names the reviewed commit.
        "marker": re.compile(r"^<!--\s*adv-rev\s+head:\s*([0-9a-f]{7,40})\s*-->$", re.IGNORECASE),
        "section": re.compile(r"^[^A-Za-z0-9]*Blocking\s+Issues\b", re.IGNORECASE),
        # The same section under its other names, but only as a label: a Markdown heading
        # or a bold label at the start of a line whose words are Blocking, Blocker or
        # Blockers, alone or followed by issues, findings or items. "### Non-blocking",
        # "Blocking 1 is fixed." and "B1 (blocking): ..." are not such labels.
        "section_label": re.compile(
            r"^(?:#{1,6}\s+[*_`]*|(?:[-+*]\s+)?(?:\*\*|__))"
            r"(?:Blocking|Blockers?)(?:\s+(?:issues|findings|items))?"
            r"(?=[*_`]*\s*(?:$|[:(\[\u2014\u2013-]))",
            re.IGNORECASE,
        ),
    },
    "bot_pr": {
        "name": re.compile(r"\bBot\s+PR\s+Assessment\b", re.IGNORECASE),
        "heading": re.compile(r"^[#*_\s]*Bot\s+PR\s+Assessment\b", re.IGNORECASE),
        "approve": re.compile(r"LGTM|APPROVE_AND_MERGE", re.IGNORECASE),
        "reject": re.compile(
            r"\bRAISE_CONCERNS\b|\bCONCERNS\b|\bHOLD\b|\bCHANGES[_\s-]+NEEDED\b|" + _NOT_APPROVED,
            re.IGNORECASE,
        ),
        "section": re.compile(r"^[^A-Za-z0-9]*Blocking\s+(?:Issues|Concerns)\b", re.IGNORECASE),
    },
}
# A tick or thumbs-up may stand beside the approval word. A cross may not.
_APPROVAL_MARKS = "\u2705\u2714\u2611\U0001f44d\U0001f389\U0001f680\U0001f7e2\ufe0f\u200d"
_VERDICT_FIELD_RE = re.compile(
    r"^\s*(?:(?:[-+*]|\d+[.)])\s+)?[\s*_`|#]*(?:Verdict|Recommended\s+action)\b(.*)$",
    re.IGNORECASE,
)
# What may stand before the approval word on a Verdict line or a line of its own: a list
# mark, then table bars, emphasis marks, a colon, a tick, or a dash set off by a space.
# Not "~~", "[ ]", "!", a cross, or a dash stuck to the word as in "-LGTM".
_VALUE_LEAD = (
    r"\s*(?:(?:[-+*]|\d+[.)])\s+)?(?:[\s:*_`|=" + _APPROVAL_MARKS + r"]|[-\u2013\u2014](?=\s))*"
)
# What may stand after it besides the allowed bracket and "on <commit>": emphasis marks,
# plain punctuation, and a tick or thumbs-up.
_ENDING_FILLER_RE = re.compile(r"^[\s*_`.!,;:|\u2013\u2014\-" + _APPROVAL_MARKS + r"]+")
_REPLY_HEADING_RE = re.compile(
    r"\bre:|\b(?:response|responses|respond|responding|reply|replies|replying|answer"
    r"|answering|addressed|addressing|acknowledg\w*|ack)\b",
    re.IGNORECASE,
)
# Words that say nothing when they stand between the review's name and the verdict.
# Anything else there, outside brackets, stops the title from approving: a list of
# refusals and conditions ("cannot give", "awaiting fixes", "subject to CI") can never be
# complete, so the title is held to this short list instead. A name that is not on it
# belongs in brackets or before the review's name.
_NEUTRAL_TITLE_WORDS = frozenset(
    (
        "round delta re review rereview pass final initial first second third post bounce "
        "gate pr pull request of for on at head commit sha local pre staging ready the a and "
        "verdict result summary run follow up iteration cycle by branch model cross family "
        "security code loop_resolved"
    ).split()
)
# A line under the title that states the reviewed commit, as in "Commit: `abc1234`" or
# "- Head SHA: abc1234". A commit id inside an ordinary sentence is not such a line.
_COMMIT_LABEL_LINE_RE = re.compile(
    r"^\s*(?:[-+*]\s+)?[\s*_`]*(?:reviewed\s+)?(?:head\s+)?(?:commit|sha|head)"
    r"(?:\s+(?:sha|id|oid))?[\s*_`:=]*`?([0-9a-f]{7,40})`?[\s*_`.]*$",
    re.IGNORECASE,
)
_TITLE_ROUND_RE = re.compile(r"\bround\s*#?\d+|\br\d+\b", re.IGNORECASE)
_VERDICT_NEGATED_FINDING_RE = re.compile(
    r"\b(?:no|zero|0|without)\s+(?:further\s+|more\s+|open\s+|remaining\s+)?"
    r"(?:changes[_\s-]+(?:needed|requested|required)|blocking\s+(?:issues|concerns)|concerns)\b"
    r"|\bblocking\s+(?:issues|concerns)[\W_]{0,8}(?:none|0|n/a|nil)(?![A-Za-z0-9])"
    # "none of the items ...", "none fixed", "none were addressed" do not say there are none.
    r"(?![\W_]*\s(?:of\b|(?:(?:were|was|are|is|have\s+been|has\s+been|got)\s+)?"
    r"(?:fixed|addressed|resolved|closed|handled|done)\b))",
    re.IGNORECASE,
)
# "none", "0", "n/a" or "nil" straight after a blocker label, on the same line or the next.
_SECTION_NONE_RE = re.compile(
    r"^[\W_]{0,10}(?:none|0|n/a|nil)(?![A-Za-z0-9])"
    r"(?![\W_]*\s(?:of\b|(?:(?:were|was|are|is|have\s+been|has\s+been|got)\s+)?"
    r"(?:fixed|addressed|resolved|closed|handled|done)\b))",
    re.IGNORECASE,
)
_VERDICT_SHA_RE = re.compile(r"\b([0-9a-f]{7,40})\b", re.IGNORECASE)
_MARKDOWN_HEADING_RE = re.compile(r"^#{1,6}\s")
# What may stand in a bracket after the approval word: a commit id, a round number
# ("round 2", "round 2/3", "round 2 of 3") or a nit count, alone or in a comma-separated
# list. Anything else is a condition or a caveat.
_APPROVAL_BRACKET_ITEM_RE = re.compile(
    r"(?:(?:head|commit|sha)\s*[:@]?\s*)?`?[0-9a-f]{7,40}`?"
    r"|(?:round|r)\s*#?\d+(?:\s*(?:/|of)\s*\d+)?"
    r"|(?:\d+|no|zero)\s+(?:non-?blocking\s+)?nits?(?:\s+(?:logged|deferred|filed|noted))?",
    re.IGNORECASE,
)
# "on abc1234", "at commit abc1234", "@ abc1234".
_APPROVAL_ON_COMMIT_RE = re.compile(
    r"(?:(?:on|at)\s+|@\s*)(?:(?:head|commit|sha)\s+)?`?[0-9a-f]{7,40}`?(?![0-9A-Za-z_])",
    re.IGNORECASE,
)
# A Verdict line as the first line of a comment that is not a review. Only the plain
# label counts here, not "Final Verdict" or "The verdict".
# A line wrapped in backticks is code and a table row is a table, so neither counts.
_FIRST_VERDICT_LINE_RE = re.compile(
    r"^\s*(?:(?:[-+*]|\d+[.)])\s+)?[\s*_#]*Verdict\b(.*)$", re.IGNORECASE
)
# Words that say a comment belongs to another kind of review. "Verdict: LGTM @ abc1234"
# does not say whose verdict it is, so a comment that holds one of these is not read
# as an adversarial approval.
_OTHER_REVIEW_WORDS_RE = re.compile(
    r"\bTESTS?[_\s]+(?:APPROVED|CHANGES[_\s]+NEEDED)\b|\bRED_TESTS_READY\b"
    r"|\bPLAN_APPROVED\b|\bFAST_TRACK_APPROVED\b|\bBOT_PR_[A-Z_]+"
    r"|\btest[-_\s]*rev(?:iew(?:er|s)?)?\b|\btest[-\s]+(?:expert|audit)\b"
    r"|\bGate\s+2\b|\bBot\s+PR\s+Assessment\b",
    re.IGNORECASE,
)
_FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
# A Verdict line in a comment that is not a review: any marks, then the word "Verdict".
# Up to two words may come first, as in "Final Verdict" or "Round 2 verdict".
_LOOSE_VERDICT_LINE_RE = re.compile(
    r"^[^A-Za-z0-9]*(?:[\w-]+\s+){0,2}Verdict\b(.*)$", re.IGNORECASE
)
# "Not an Adversarial Review", "No Adversarial Review yet": the words right before the
# name say this is not one.
_NEGATED_LEAD_RE = re.compile(r"\b(?:not|no|non|never)\s+(?:an?\s+|the\s+)?$", re.IGNORECASE)
# In a comment that is not a review, a Verdict line that withholds the clean event word.
_LOOSE_NOT_CLEAN_RE = re.compile(
    r"\b(?:NOT|NO|NEVER)[_\s-]+(?:YET[_\s-]+)?ADV_REVIEW_CLEAN\b", re.IGNORECASE
)
# A line that states a commit, in any layout: "Commit: abc1234", "| Head | abc1234 |".
_COMMIT_STATEMENT_RE = re.compile(
    r"^[\s|*_`>+-]*(?:\d+[.)]\s*)?[\s*_`]*"
    r"(?:(?:reviewed\s+)?(?:head\s+)?(?:commit|sha|head|revision|rev)|reviewed)\b",
    re.IGNORECASE,
)
_DETAILS_OR_SUMMARY_TAG_RE = re.compile(r"</?(?:details|summary)\b", re.IGNORECASE)
_DETAILS_WRAPPER_TAG_RE = re.compile(
    r"</?(?:details|summary|b|strong|i|em|code|h[1-6])\b[^>]*>", re.IGNORECASE
)
_SUMMARY_TAG_RE = re.compile(r"^\s*(?:</?details\b[^>]*>\s*)*<summary\b[^>]*>", re.IGNORECASE)
_SUMMARY_BLOCK_RE = re.compile(
    r"^\s*(?:</?details\b[^>]*>\s*)*<summary\b[^>]*>(.*?)</summary\s*>", re.IGNORECASE
)
_SUMMARY_BLOCKER_LABEL_RE = re.compile(
    r"^[^A-Za-z0-9]*(?:Blocking|Blockers?)(?:\s+(?:issues|findings|items))?"
    r"(?=[*_`]*\s*(?:$|[:(\[\u2014\u2013-]))",
    re.IGNORECASE,
)
_BOT_SUMMARY_BLOCKER_RE = re.compile(
    r"^[^A-Za-z0-9]*Blocking\s+(?:Issues|Concerns)"
    r"(?=[*_`]*\s*(?:$|[:(\[\u2014\u2013-]))",
    re.IGNORECASE,
)
_READING_GUIDE_MARKER_RE = re.compile(
    r"^<!--\s*swarm-coordinator:reading-guide\s*-->$", re.IGNORECASE
)
_READING_GUIDE_HEADING_RE = re.compile(
    r"^##\s+Reviewer\s+Reading\s+Guide(?:\s*\(`?[0-9a-f]{7,40}`?\))?\s*$", re.IGNORECASE
)
_GUIDED_REVIEW_LINK_MARKER_RE = re.compile(r"^<!--\s*guided-pr-review-link\s*-->$", re.IGNORECASE)
_GUIDED_REVIEW_LINK_HEADING_RE = re.compile(r"^##\s+Guided\s+PR\s+Review\s*$", re.IGNORECASE)
_GUIDED_REVIEW_BUNDLE_LINE_RE = re.compile(r"^<!--\s*guided-review-bundle:.*-->$", re.IGNORECASE)
_READING_GUIDE_TOP_LINE_RE = re.compile(
    r"^(?:\*\*Bottom\s+line:\*\*|\*\*Risk\s+band:)", re.IGNORECASE
)
_READING_GUIDE_ALL_CLEAR_RE = re.compile(r"^\*\*All\s+clear:\*\*", re.IGNORECASE)
_READING_GUIDE_FILE_HEADING_RE = re.compile(
    r"^###\s+(?:Reviewer\s+focus\s+\(read\s+first\)|Sensitive\s+files\s+\(read\s+first\)"
    r"|Start\s+here\s+\(core\s+logic\)|UI\s+changes)\s*$",
    re.IGNORECASE,
)
_READING_GUIDE_WHERE_HEADING_RE = re.compile(r"^###\s+Where\s+to\s+look\s*$", re.IGNORECASE)
_READING_GUIDE_MISSING_TESTS_HEADING_RE = re.compile(r"^###\s+Missing\s+tests\s*$", re.IGNORECASE)
_READING_GUIDE_CHANGES_AFTER_HEADING_RE = re.compile(
    r"^###\s+Changes\s+after\s+last\s+adversarial\s+approval\s*$", re.IGNORECASE
)
_READING_GUIDE_PAST_MISSES_HEADING_RE = re.compile(
    r"^###\s+Past\s+human-review\s+misses\s+on\s+these\s+files\s*$", re.IGNORECASE
)
_READING_GUIDE_DETAILS_FILES_RE = re.compile(
    r"^(?:<details\b[^>]*>\s*)?<summary\b[^>]*>"
    r"(?:Boilerplate,\s+wiring,\s+formatting\s+and\s+docs|Tests|Lockfiles\s+and\s+generated\s+files)"
    r"\s+\([^)]*\)</summary\s*>$",
    re.IGNORECASE,
)
_READING_GUIDE_DETAILS_CHECKED_RE = re.compile(
    r"^(?:<details\b[^>]*>\s*)?<summary\b[^>]*>What\s+the\s+agents\s+checked\s+\([^)]*\)"
    r"</summary\s*>$",
    re.IGNORECASE,
)
_READING_GUIDE_DETAILS_CAUGHT_RE = re.compile(
    r"^(?:<details\b[^>]*>\s*)?<summary\b[^>]*>"
    r"What\s+the\s+agent\s+review\s+caught\s+and\s+fixed\s+\([^)]*\)</summary\s*>$",
    re.IGNORECASE,
)
_READING_GUIDE_FOOTER_NOTE_RE = re.compile(
    r"^Please\s+leave\s+findings\s+as\s+inline\s+comments\s+where\s+you\s+can\.",
    re.IGNORECASE,
)
_GUIDED_REVIEW_OPEN_LINK_RE = re.compile(
    r"^\*\*\[Open\s+Guided\s+Review\]\([^)]+\)\*\*$", re.IGNORECASE
)
_GUIDED_REVIEW_TABLE_ROW_RE = re.compile(
    r"^\|\s*(?:Category\s*\|\s*Additions\s*\|\s*Deletions"
    r"|---\s*\|\s*---:\s*\|\s*---:"
    r"|(?:Production|Tests|Styles|Other)\s*\|\s*\+\d+\s*\|\s*-\d+)\s*\|$",
    re.IGNORECASE,
)
_ESCAPED_INLINE_CODE_TOKEN_RE = re.compile(r"((?<!\\)(?:\\\\)*)\\`[^\s`]+\\`")


def _opening_coordinator_summary(body: str, stripped_lines: list[str]) -> tuple[bool, str | None]:
    """Return (opens_with_summary_marker, genuine_summary_kind).

    `opens_with_summary_marker` is True only when the first non-blank raw line of `body`
    is an unindented reading-guide or guided-pr-review-link HTML marker.
    `genuine_summary_kind` is `"reading_guide"` or `"guided_review_link"` only when that
    opening marker is immediately followed by its expected Markdown heading as the next
    non-blank raw line.
    """
    non_empty_raw = [raw for raw in (body or "").replace("\r\n", "\n").split("\n") if raw.strip()]
    if not non_empty_raw or non_empty_raw[0].startswith(("    ", "\t")) or not stripped_lines:
        return False, None
    first_clean = " ".join(non_empty_raw[0].split())
    if stripped_lines[0] != first_clean:
        return False, None
    second_raw = non_empty_raw[1] if len(non_empty_raw) > 1 else ""
    next_line = (
        ""
        if not second_raw or second_raw.startswith(("    ", "\t"))
        else " ".join(second_raw.split())
    )
    if _READING_GUIDE_MARKER_RE.match(first_clean):
        kind = "reading_guide" if _READING_GUIDE_HEADING_RE.match(next_line) else None
        return True, kind
    if _GUIDED_REVIEW_LINK_MARKER_RE.match(first_clean):
        kind = "guided_review_link" if _GUIDED_REVIEW_LINK_HEADING_RE.match(next_line) else None
        return True, kind
    return False, None


def _strip_quoted_event_spans(line: str) -> str:
    """Mask inline-code spans and escaped single-token backtick spans before event matching."""
    masked, _, _ = _mask_inline_code_spans(line)
    return _ESCAPED_INLINE_CODE_TOKEN_RE.sub(lambda m: f"{m.group(1)} ", masked)


def _is_generated_file_row(line: str) -> bool:
    """True for a reading-guide file diff row: ``- `<path>` (+N/-M)[ — note]``."""
    masked, span_marker, spans = _mask_inline_code_spans(line)
    if not spans:
        return False
    tok = rf"{re.escape(span_marker)}\d+\x00"
    return bool(re.match(rf"^-\s+{tok}\s+\(\+\d+/-\d+\)(?:\s+\u2014\s+.*)?$", masked))


def _is_generated_checked_row(line: str) -> bool:
    """True for a row generated under `What the agents checked`."""
    if re.match(r"^-\s+Check\s+\d+:\s+", line):
        return True
    masked, span_marker, spans = _mask_inline_code_spans(line)
    if not spans:
        return False
    tok = rf"{re.escape(span_marker)}\d+\x00"
    span_list = rf"{tok}(?:,\s*{tok})*"
    if re.match(rf"^-\s+\*\*.+:\*\*\s+{span_list}$", masked):
        return True
    return bool(re.match(rf"^-\s+Changed\s+test\s+files:\s+{span_list}$", masked))


def _is_generated_caught_row(line: str) -> bool:
    """True for a row generated under `What the agent review caught and fixed`."""
    if re.match(r"^-\s+Round\s+1\s+fix:\s+", line):
        return True
    masked, span_marker, _ = _mask_inline_code_spans(line)
    tok = rf"{re.escape(span_marker)}\d+\x00"
    span_list = rf"{tok}(?:,\s*{tok})*"
    return bool(
        re.match(
            rf"^-\s+(?:Round\s+\d+|Prior\s+round)(?:\s+\({span_list}\))?:\s+",
            masked,
        )
    )


def _is_generated_past_miss_row(line: str) -> bool:
    """True for a row generated under `Past human-review misses on these files`."""
    if re.match(r"^-\s+(?:Warning:\s+|\.\.\.and\s+\d+\s+more\s+older\s+miss)", line):
        return True
    masked, span_marker, spans = _mask_inline_code_spans(line)
    if not spans:
        return False
    tok = rf"{re.escape(span_marker)}\d+\x00"
    return bool(re.match(rf'^-\s+PR\s+#\d+\s+\({tok}\):\s+"', masked))


def _is_generated_missing_test_row(line: str) -> bool:
    """True for a row generated under `Missing tests`."""
    if line in {
        "- Zero test files changed alongside these code files:",
        "- Changed code files with no matching test coverage found:",
    }:
        return True
    masked, span_marker, spans = _mask_inline_code_spans(line)
    if not spans:
        return False
    tok = rf"{re.escape(span_marker)}\d+\x00"
    return bool(re.fullmatch(rf"-\s+{tok}", masked))


def _is_generated_changes_after_row(line: str) -> bool:
    """True for a row generated under `Changes after last adversarial approval`."""
    if _is_generated_file_row(line):
        return True
    if line == (
        "- No adversarial approval is on record: **all changed files are unreviewed by an agent**."
    ):
        return True
    masked, span_marker, spans = _mask_inline_code_spans(line)
    if not spans:
        return False
    tok = rf"{re.escape(span_marker)}\d+\x00"
    return bool(
        re.fullmatch(
            rf"-\s+(?:Could\s+not\s+compute\s+diff\s+since\s+adversarial\s+approval\s+\({tok}\)\."
            rf"|Changes\s+since\s+adversarial\s+approval\s+\({tok}\):)",
            masked,
        )
    )


def _coordinator_summary_exempt_lines(own_lines: list[str], summary_kind: str | None) -> set[int]:
    """Return line indices that belong strictly to generated coordinator summary content.

    Only recognized generated rows before the summary footer are exempted so arbitrary
    appended bullets, headings, verdict lines, or blocker sections still reject.
    """
    if summary_kind is None or len(own_lines) < 2:
        return set()
    exempt: set[int] = {0, 1}
    if summary_kind == "guided_review_link":
        for idx in range(2, len(own_lines)):
            line = own_lines[idx]
            if _GUIDED_REVIEW_OPEN_LINK_RE.match(line) or _GUIDED_REVIEW_TABLE_ROW_RE.match(line):
                exempt.add(idx)
                continue
            if _GUIDED_REVIEW_BUNDLE_LINE_RE.match(line):
                exempt.add(idx)
                break
            break
        return exempt

    if summary_kind != "reading_guide":
        return set()

    section: str | None = "top"
    details_kind: str | None = None
    saw_footer_rule = False
    for idx in range(2, len(own_lines)):
        line = own_lines[idx]
        if saw_footer_rule:
            if _READING_GUIDE_FOOTER_NOTE_RE.match(line):
                exempt.add(idx)
            break
        if line == "---":
            exempt.add(idx)
            saw_footer_rule = True
            section = None
            details_kind = None
            continue
        if _READING_GUIDE_FOOTER_NOTE_RE.match(line):
            exempt.add(idx)
            break
        if re.fullmatch(r"</details\s*>", line, re.IGNORECASE):
            details_kind = None
            section = None
            continue
        if _READING_GUIDE_DETAILS_FILES_RE.match(line):
            exempt.add(idx)
            details_kind = "files"
            section = None
            continue
        if _READING_GUIDE_DETAILS_CHECKED_RE.match(line):
            exempt.add(idx)
            details_kind = "checked"
            section = None
            continue
        if _READING_GUIDE_DETAILS_CAUGHT_RE.match(line):
            exempt.add(idx)
            details_kind = "caught"
            section = None
            continue
        if re.fullmatch(r"<details\b[^>]*>", line, re.IGNORECASE):
            section = None
            continue
        if _READING_GUIDE_FILE_HEADING_RE.match(line):
            exempt.add(idx)
            section = "files"
            details_kind = None
            continue
        if _READING_GUIDE_WHERE_HEADING_RE.match(line):
            exempt.add(idx)
            section = "where"
            details_kind = None
            continue
        if _READING_GUIDE_MISSING_TESTS_HEADING_RE.match(line):
            exempt.add(idx)
            section = "missing_tests"
            details_kind = None
            continue
        if _READING_GUIDE_CHANGES_AFTER_HEADING_RE.match(line):
            exempt.add(idx)
            section = "changes_after"
            details_kind = None
            continue
        if _READING_GUIDE_PAST_MISSES_HEADING_RE.match(line):
            exempt.add(idx)
            section = "past_misses"
            details_kind = None
            continue
        if _MARKDOWN_HEADING_RE.match(line):
            section = None
            details_kind = None
            continue
        if details_kind == "files" and _is_generated_file_row(line):
            exempt.add(idx)
            continue
        if details_kind == "checked" and _is_generated_checked_row(line):
            exempt.add(idx)
            continue
        if details_kind == "caught" and _is_generated_caught_row(line):
            exempt.add(idx)
            continue
        if details_kind is not None:
            continue
        if _READING_GUIDE_ALL_CLEAR_RE.match(line):
            exempt.add(idx)
            section = None
            continue
        if section == "top" and _READING_GUIDE_TOP_LINE_RE.match(line):
            exempt.add(idx)
        elif section == "files" and _is_generated_file_row(line):
            exempt.add(idx)
        elif section == "where" and line in {
            "- No changed files reported.",
            "- Diff files could not be read.",
        }:
            exempt.add(idx)
        elif section == "missing_tests" and _is_generated_missing_test_row(line):
            exempt.add(idx)
        elif section == "changes_after" and _is_generated_changes_after_row(line):
            exempt.add(idx)
        elif section == "past_misses" and _is_generated_past_miss_row(line):
            exempt.add(idx)
    return exempt


def _mask_inline_code_spans(line: str) -> tuple[str, str, list[str]]:
    """Mask CommonMark inline code spans, respecting backslash-escaped opening backticks."""
    spans: list[str] = []
    marker = "\x00CODESPAN"
    while marker in line:
        marker += "_"
    out: list[str] = []
    unclosed_lengths: set[int] = set()
    i = 0
    n = len(line)
    while i < n:
        if line[i] != "`":
            out.append(line[i])
            i += 1
            continue
        # An odd number of preceding backslashes escapes the opening backtick in CommonMark.
        bs = 0
        j = i - 1
        while j >= 0 and line[j] == "\\":
            bs += 1
            j -= 1
        if bs % 2 == 1:
            out.append("`")
            i += 1
            continue
        end_open = i
        while end_open < n and line[end_open] == "`":
            end_open += 1
        run_len = end_open - i
        if run_len in unclosed_lengths:
            out.append(line[i:end_open])
            i = end_open
            continue
        # Backslashes are literal inside CommonMark code spans, so only an exact matching
        # backtick run closes the span.
        k = end_open
        close_start = -1
        while k < n:
            if line[k] != "`":
                k += 1
                continue
            end_close = k
            while end_close < n and line[end_close] == "`":
                end_close += 1
            if end_close - k == run_len and k > end_open:
                close_start = k
                break
            k = end_close
        if close_start >= 0:
            span_end = close_start + run_len
            idx = len(spans)
            spans.append(line[i:span_end])
            out.append(f"{marker}{idx}\x00")
            i = span_end
        else:
            unclosed_lengths.add(run_len)
            out.append(line[i:end_open])
            i = end_open
    return "".join(out), marker, spans


def _unmask_inline_code_spans(line: str, marker: str, spans: list[str]) -> str:
    for idx, raw in enumerate(spans):
        line = line.replace(f"{marker}{idx}\x00", raw)
    return line


def _strip_details_tags_for_rejection(line: str) -> str:
    """Strip `<details>`/`<summary>` and inline HTML formatting on details/summary lines only."""
    masked, marker, spans = _mask_inline_code_spans(line)
    if not _DETAILS_OR_SUMMARY_TAG_RE.search(masked):
        return line
    stripped = _DETAILS_WRAPPER_TAG_RE.sub(" ", masked)
    return " ".join(_unmask_inline_code_spans(stripped, marker, spans).split())


def _is_blocking_section_line(line: str, next_line: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True when `line` opens a non-negated blocker section (including inside `<details>`)."""
    clean_line = _strip_details_tags_for_rejection(line)
    if not clean_line:
        return False
    label = rules.get("section_label")
    clean_next = _strip_details_tags_for_rejection(next_line) if next_line else ""
    if _SUMMARY_TAG_RE.match(line):
        summary_match = _SUMMARY_BLOCK_RE.match(line)
        if summary_match is not None:
            summary_label = " ".join(
                _DETAILS_WRAPPER_TAG_RE.sub(" ", summary_match.group(1)).split()
            )
            inline_after = " ".join(
                _DETAILS_WRAPPER_TAG_RE.sub(" ", line[summary_match.end() :]).split()
            )
        else:
            summary_label = clean_line
            inline_after = ""
        if label is not None:
            labelled_section = label.match(summary_label) or _SUMMARY_BLOCKER_LABEL_RE.match(
                summary_label
            )
        else:
            labelled_section = _BOT_SUMMARY_BLOCKER_RE.match(summary_label)
        if labelled_section is None:
            return False
        trailing = " ".join(part for part in (inline_after, clean_next) if part)
        says_none = _VERDICT_NEGATED_FINDING_RE.search(f"{summary_label} {trailing}".strip())
        if not says_none:
            after_label = f"{summary_label[labelled_section.end() :]} {trailing}".strip()
            says_none = _SECTION_NONE_RE.match(after_label)
        return not says_none
    labelled_section = label.match(clean_line) if label is not None else None
    if not (rules["section"].match(clean_line) or labelled_section):
        return False
    says_none = _VERDICT_NEGATED_FINDING_RE.search(f"{clean_line} {clean_next}")
    if labelled_section and not says_none:
        after_label = f"{clean_line[labelled_section.end() :]} {clean_next}"
        says_none = _SECTION_NONE_RE.match(after_label)
    return not says_none


def strip_quotes_and_code(text: str) -> list[str]:
    """Return the lines of a Markdown comment that the author wrote as their own prose.

    Dropped: block quotes, fenced code blocks, indented code blocks and blank lines.
    White space inside a kept line is collapsed to single spaces.
    """
    kept: list[str] = []
    fence: str | None = None
    for raw_line in (text or "").replace("\r\n", "\n").split("\n"):
        fence_match = _FENCE_RE.match(raw_line)
        if fence is not None:
            if (
                fence_match
                and fence_match.group(1)[0] == fence[0]
                and len(fence_match.group(1)) >= len(fence)
            ):
                fence = None
            continue
        if fence_match:
            fence = fence_match.group(1)
            continue
        if raw_line.startswith(("    ", "\t")):
            continue
        # Runs of spaces and tabs become one space. The patterns below are then quick on
        # any line, however much white space a comment holds.
        stripped = " ".join(raw_line.split())
        if not stripped or stripped.startswith(">"):
            continue
        kept.append(stripped)
    return kept


def _ids_in(text: str) -> list[str]:
    """Commit-id-looking tokens in a text, as lower-case 7-character ids, in order."""
    ids: list[str] = []
    for found in _VERDICT_SHA_RE.findall(text or ""):
        short = found[:7].lower()
        if short not in ids:
            ids.append(short)
    return ids


def _approval_ending_span(tail: str, beside: re.Pattern[str] | None = None) -> int:
    """How far the allowed endings after the approval word reach into `tail`.

    The count stops after the last allowed ending: a bracket that holds only a commit
    id, a round number or a nit count, "on <commit id>", or one of the `beside` words.
    Punctuation between them is passed over, but not counted at the end.
    """
    word_re = (
        re.compile(r"/?[\s*_`]*(?:" + beside.pattern + r")(?![0-9A-Za-z_])", re.IGNORECASE)
        if beside is not None
        else None
    )

    def item_ok(item: str) -> bool:
        if _APPROVAL_BRACKET_ITEM_RE.fullmatch(item):
            return True
        return beside is not None and bool(
            re.fullmatch(r"[*_`]*(?:" + beside.pattern + r")[*_`]*", item, re.IGNORECASE)
        )

    # Walk over the allowed endings. `done` is where the last one stopped.
    done = 0
    while True:
        filler = _ENDING_FILLER_RE.match(tail[done:])
        at = done + (filler.end() if filler else 0)
        rest = tail[at:]
        if not rest:
            break
        if rest.startswith("("):
            close = rest.find(")")
            if close < 0:
                break
            items = [item.strip() for item in re.split(r"[,;]", rest[1:close]) if item.strip()]
            if not items or not all(item_ok(i) for i in items):
                break
            done = at + close + 1
            continue
        on_commit = _APPROVAL_ON_COMMIT_RE.match(rest)
        if on_commit is not None:
            done = at + on_commit.end()
            continue
        word = word_re.match(rest) if word_re is not None else None
        if word is None:
            break
        done = at + word.end()
    return done


def _approval_ending_ok(tail: str, beside: re.Pattern[str] | None = None) -> bool:
    """True when nothing but harmless endings follow the approval word.

    Allowed, in any order: emphasis marks, plain punctuation and a tick, a bracket that
    holds only a commit id, a round number or a nit count, and "on <commit id>". Any other
    word or symbol is a condition, a caveat or a strike-out, as in
    "(once the null check is added)", "?" or "~~", and is not an approval.

    `beside` lists the review kind's own words that may also follow, bare, after a slash
    or as a bracket item: "LGTM / LOOP_RESOLVED", "LGTM (ADV_REVIEW_CLEAN)".
    """
    rest = tail[_approval_ending_span(tail, beside) :]
    return not _ENDING_FILLER_RE.sub("", rest)


def _value_approves(
    value: str, token: re.Pattern[str], beside: re.Pattern[str] | None = None
) -> bool:
    """True when a verdict value is the approval word followed only by allowed endings.

    Before the word only a list mark, table bars, emphasis marks, a colon or a dash may
    stand. A strike-out, an unticked box, "!" or a cross before it is not an approval.
    One rule for a `Verdict:` line and a line of its own; the title uses the same ending.
    """
    opening = re.match(
        "^" + _VALUE_LEAD + "(?:" + token.pattern + r")(?![0-9A-Za-z_])", value, re.IGNORECASE
    )
    return opening is not None and _approval_ending_ok(value[opening.end() :], beside)


def _approving_prefix_end(
    value: str, token: re.Pattern[str], beside: re.Pattern[str] | None = None
) -> int | None:
    """Where the approval word and its allowed endings stop in a verdict value.

    None when the value does not open with the approval word. `_value_approves` is true
    exactly when only punctuation follows that point.
    """
    opening = re.match(
        "^" + _VALUE_LEAD + "(?:" + token.pattern + r")(?![0-9A-Za-z_])", value, re.IGNORECASE
    )
    if opening is None:
        return None
    return opening.end() + _approval_ending_span(value[opening.end() :], beside)


def _title_middle_is_neutral(middle: str) -> bool:
    """True when the words between the review's name and its verdict say nothing.

    Brackets are skipped and "no blocking issues" is read as the clean result it is.
    Numbers, commit ids and names that hold a digit (a worker, a branch) are fine,
    and so are the words in `_NEUTRAL_TITLE_WORDS`. Any other word, as in
    "cannot give — LGTM" or "awaiting fixes — LGTM", stops the title from approving.
    """
    return _words_are_neutral(re.sub(r"\([^)]*\)", " ", middle))


def _words_are_neutral(text: str) -> bool:
    """True when every word of a text is a plain one. Brackets are not skipped here."""
    text = _VERDICT_NEGATED_FINDING_RE.sub(" ", text)
    for token in text.split():
        core = token.strip("*_`.,;:!|#\u2014\u2013-" + _APPROVAL_MARKS)
        if not core or any(ch.isdigit() for ch in core):
            continue
        parts = [part for part in re.split(r"[-']", core) if part]
        if not all(part.lower() in _NEUTRAL_TITLE_WORDS for part in parts):
            return False
    return True


# What may follow the commit on a Verdict line that opens a comment with no heading: a
# tail in a bracket, or after a dash or a comma.
_VERDICT_TAIL_START_RE = re.compile(r"^[\s*_`]*(?:$|[(,\u2014\u2013-])")
# The only characters such a tail may hold. A question mark, a strike-out, a square
# bracket, an arrow or a cross is never part of a plain tail.
_VERDICT_TAIL_CHARS_RE = re.compile(r"^[\w\s().,;:#/'*`\u2014\u2013-]*$")


# The label words a part of a tail may hold before its number or commit id.
_VERDICT_TAIL_WORDS = frozenset(
    (
        "round delta head commit sha pr gate iteration cycle bounce post final initial "
        "of on at the and"
    ).split()
)
assert _VERDICT_TAIL_WORDS <= _NEUTRAL_TITLE_WORDS
# The few parts that need no number.
_VERDICT_TAIL_BARE_PARTS = frozenset({"final", "initial", "delta", "final pass", "post bounce"})
# A number in a tail: "2", "2/3", "#12", "R2". And a commit id or a range of two.
_TAIL_NUMBER_RE = re.compile(r"^(?:#?\d+(?:[/.]\d+)*|r\d+)$", re.IGNORECASE)
_TAIL_COMMITS_RE = re.compile(r"^[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?$", re.IGNORECASE)


def _tail_names_commit(tail: str) -> str | None:
    """The commit a tail names with "head <id>" or "commit <id>", as a 7-character id."""
    text = tail.replace("`", "")
    named = re.search(
        r"\b(?:head|commit)\s+([0-9a-f]{7,40})(?![0-9A-Za-z_])(?!\.\.)", text, re.IGNORECASE
    )
    return named.group(1)[:7].lower() if named else None


def _tail_value(token: str) -> bool:
    """True for a number, a commit id or a range of two commit ids."""
    return bool(_TAIL_COMMITS_RE.match(token) or _TAIL_NUMBER_RE.match(token))


def _verdict_tail_is_neutral(tail: str) -> bool:
    """True when the text after the commit on a Verdict line says nothing more.

    "(Round 2, delta def5678..abc1234)" and "— Round 2, head abc1234" say nothing more.
    The tail is split at commas, dashes and brackets. Each part must name a round, a
    delta, a commit, a pull request or a gate and end in its number, commit id or range
    of commit ids: "Round 2", "delta def5678..abc1234", "head abc1234", "PR #12". A few
    parts need no number, such as "final".

    A list of plain words alone cannot do this job: "re-run the gate first" and
    "re-review the final commit" are made of words a review title may hold. So are
    refused: "once CI passes", "(Round 2, B1 still open)", "— not final", "(2 P0s)".
    """
    if not _VERDICT_TAIL_START_RE.match(tail) or not _VERDICT_TAIL_CHARS_RE.match(tail):
        return False
    text = _VERDICT_NEGATED_FINDING_RE.sub(" ", tail.replace("`", ""))
    for part in re.split(r"[(),;\u2014\u2013]|\s-\s|^\s*-\s", text):
        tokens = [token.strip("*_.:#") for token in part.split()]
        tokens = [token for token in tokens if token]
        if not tokens or " ".join(tokens).lower().replace("-", " ") in _VERDICT_TAIL_BARE_PARTS:
            continue

        if not _tail_value(tokens[-1]):
            return False
        for token in tokens[:-1]:
            if _tail_value(token):
                continue
            if not all(word in _VERDICT_TAIL_WORDS for word in token.lower().split("-") if word):
                return False
    return True


def _approval_words(rules: dict[str, re.Pattern[str]], with_event: bool) -> str:
    """The approval word, plus the plugin's event word where that may approve."""
    event = rules.get("approve_event")
    if with_event and event is not None:
        return rules["approve"].pattern + "|" + event.pattern
    return rules["approve"].pattern


def _title_rest_is_neutral(title: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True when a review title says nothing beyond its name, round and commit."""
    name = rules["name"].search(title)
    if name is None:
        return True
    inner = name.groupdict().get("inner") or ""
    return _title_middle_is_neutral(f"{inner} {title[name.end() :]}")


def _title_approves(
    title: str, rules: dict[str, re.Pattern[str]], with_event: bool = False
) -> bool:
    """True when a review title ends in `<dash or colon> <approval word> <allowed ending>`.

    The word anywhere else in the title, as in "fixes needed before LGTM", is no verdict.
    Words that sit inside the review's name, as in "Adversarial Security Review", are held
    to the same short list as the words between the name and the verdict.
    """
    name = rules["name"].search(title)
    if name is None or len(title) > _MAX_TITLE_LENGTH:
        return False
    inner = name.groupdict().get("inner") or ""
    separator = re.compile(
        r"(?:(?<=\s)-{1,3}|[\u2014\u2013:])[\s*_`"
        + _APPROVAL_MARKS
        + r"]*(?:"
        + _approval_words(rules, with_event)
        + r")(?![0-9A-Za-z_])",
        re.IGNORECASE,
    )
    for found in separator.finditer(title, name.end()):
        if _approval_ending_ok(
            title[found.end() :], rules.get("beside")
        ) and _title_middle_is_neutral(f"{inner} {title[name.end() : found.start()]}"):
            return True
    return False


def _review_title_kind(line: str, idx: int, rules: dict[str, re.Pattern[str]]) -> str | None:
    """What kind of review title a line is: "review", "reply", "plain", "weak", or None.

    review: a Markdown heading that names the review, whatever words come before the
            name, or a bold line that starts with the name. May approve or reject.
    reply:  such a heading whose leading words mark it as an answer to a review
            ("Response to ...", "Addressed ..."). Counts only when it rejects.
    weak:   a line that is a review title only when it rejects, and is otherwise an
            ordinary line: a heading that says it is not a review ("Not an ..."), and
            the comment's first line when it holds the name with words inside it or,
            in bold, with words before it ("Adversarial Security Review: ...",
            "**Cross-Family Adversarial Review — ...**").
    plain:  the comment's first line, unmarked, starting with the name. May reject, so
            that a rejection written without Markdown is seen, but can never approve.
    """
    if _MARKDOWN_HEADING_RE.match(line):
        name = rules["name"].search(line)
        if name is None:
            return None
        lead = line[: name.start()]
        if _NEGATED_LEAD_RE.search(lead):
            return "weak"
        return "reply" if _REPLY_HEADING_RE.search(lead) else "review"
    marked = line.startswith(("**", "__"))
    if rules["heading"].match(line):
        if marked:
            return "review"
        if idx == 0:
            return "plain"
        return None
    if idx == 0:
        wide = rules.get("heading_wide")
        if wide is not None and wide.match(line):
            return "weak"
        if marked and rules["name"].search(line):
            return "weak"
    return None


def _other_review_heading(line: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True for a Markdown heading that names another kind of review.

    Its text ends in "review", "audit" or "assessment", and a bracket or a number may
    follow: "## Spec review", "## Standards review (round 2)", "### Security audit 2". It
    is not a title of this kind of review. A heading that only mentions a review inside
    a bracket, as in "### 2. Legacy target kinds (review 12345)", is not one.
    """
    if not _MARKDOWN_HEADING_RE.match(line) or rules["name"].search(line):
        return False
    text = line.lstrip("#").strip().rstrip(" *_`:.")
    text = re.sub(r"\s*(?:\([^)]*\)|\[[^\]]*\])$", "", text).rstrip(" *_`:.")
    text = re.sub(r"\s+#?\d+$", "", text).rstrip(" *_`:.")
    last = re.search(r"([A-Za-z]+)$", text)
    return bool(last and last.group(1).lower() in ("review", "audit", "assessment"))


def _parse_review_section(
    window: list[str],
    may_approve: bool,
    rules: dict[str, re.Pattern[str]],
    opening: bool = False,
    read_prose: bool = True,
    first_title: bool = True,
) -> dict[str, Any]:
    """Read one review: its title line and every line under it, to the section's end.

    `window` holds the title and all lines up to the next review title or the end of the
    comment. The first lines under the title are the header. What is read where:

    - A rejection anywhere wins: a Verdict line with a rejection word, or a "Blocking
      Issues" section that is not negated.
    - An approving Verdict line anywhere approves.
    - A bare approval word on a line of its own counts in the header, and as the last
      line of the section. Nowhere else: in the middle of a long body it may be a note
      about one part or about an earlier round.
    - A Verdict line that neither approves nor rejects withholds approval in the header.
      Below the header it is ignored.
    - For approvals the review ends at a heading that names another kind of review,
      such as "## Spec review". An approving line under it is ignored.
    - A blocker section rejects under its other names too: a heading or bold label
      "Blockers", "Blocking", "Blocker", "Blocking findings", "Blocking items".
    - Rejection words in prose, and lines that state the commit, are read in the header
      only. Such prose decides when there is no approval, and also when every approval
      stands below the header.

    `opening` says the review opens the comment: its title is the comment's first line,
    the marker line aside. Only there may the plugin's event word approve, and on a line
    below the title only when the title says nothing beyond its name, round and commit.
    Anywhere else the event word agrees with an approval but does not make one: a status
    note such as "**Adversarial Review:** ADV_REVIEW_CLEAN (abc1234)" is written in it.

    With `read_prose` off, a rejection word in the prose under the title does not count:
    only the title, a Verdict line or a "Blocking Issues" section can reject.
    """
    title = window[0]
    reject_line: str | None = None
    hedged_line: str | None = None
    field_lines: list[str] = []
    event = rules.get("approve_event")
    beside = rules.get("beside")
    event_on_title = event is not None and opening
    event_on_line = event_on_title and _title_rest_is_neutral(title, rules)

    def approval(value: str) -> str | None:
        """ "yes" for an approval, "agrees" for the event word where it may not approve."""
        if _value_approves(value, rules["approve"], beside):
            return "yes"
        if event is not None and _value_approves(value, event, beside):
            return "yes" if event_on_line else "agrees"
        return None

    approve_lines: list[str] = []
    name = rules["name"].search(title)
    if name is not None and not _title_middle_is_neutral(name.groupdict().get("inner") or ""):
        # "Adversarial Self-Review", "Adversarial not yet a Review": no approval at all.
        may_approve = False
    if _title_rejects(title, rules, first_title):
        reject_line = title
    elif _title_approves(title, rules, event_on_title):
        approve_lines.append(title)

    rest = window[1:]
    header = window[: 1 + _VERDICT_HEADER_LINES]
    value_expected = False
    reject_value_expected = False
    late_approvals = 0
    # For approvals the review ends at a heading that names another kind of review, such
    # as "## Spec review". A verdict under it is that review's. Rejections are still read
    # to the end.
    approvals_end = len(rest)
    if event is not None:
        approvals_end = next(
            (i for i, text in enumerate(rest) if _other_review_heading(text, rules)), len(rest)
        )
    for idx, line in enumerate(rest):
        may_approve_here = idx < approvals_end
        in_header = idx < _VERDICT_HEADER_LINES
        # The last line of the whole review. A bare word just above another review's
        # heading is not it.
        is_last = idx == len(rest) - 1
        suppress_bare_approval = False
        clean_line = _strip_details_tags_for_rejection(line)
        field = _VERDICT_FIELD_RE.match(line)
        if field and not re.search(r"\w", field.group(1)):
            # "## Verdict" alone is a heading. The line after it is the verdict, and is
            # held to the same rule as a value on the Verdict line itself.
            value_expected = True
            reject_value_expected = False
            continue
        if value_expected and _MARKDOWN_HEADING_RE.match(line) and rules["name"].search(line):
            # A sub-heading that names the review is not the value of "## Verdict".
            value_expected = False
        raw_value = field.group(1) if field else (line if value_expected else None)
        value_expected = False
        if raw_value is not None:
            reject_value_expected = False
            value = _VERDICT_NEGATED_FINDING_RE.sub(" ", raw_value)
            approves = approval(raw_value)
            if approves and not may_approve_here:
                # An approving line under another review's heading. Not ours.
                continue
            if approves == "yes":
                approve_lines.append(line)
                late_approvals += 0 if in_header else 1
            elif approves == "agrees":
                pass
            elif rules["reject"].search(value):
                reject_line = reject_line or line
            elif in_header:
                # "LGTM once CI is green", "cannot give LGTM", "~~LGTM~~": a verdict line
                # that is not the approval word with an allowed ending withholds approval.
                hedged_line = hedged_line or line
            else:
                # Below the header such a line is ignored. It is not a verdict.
                continue
            field_lines.append(line)
            continue
        if reject_value_expected:
            reject_value_expected = False
            suppress_bare_approval = True
            reject_val = _VERDICT_NEGATED_FINDING_RE.sub(" ", clean_line)
            if rules["reject"].search(reject_val):
                reject_line = reject_line or line
                continue
        if clean_line != line:
            clean_field = _VERDICT_FIELD_RE.match(clean_line)
            if clean_field:
                if not re.search(r"\w", clean_field.group(1)):
                    reject_value_expected = True
                    continue
                clean_val = _VERDICT_NEGATED_FINDING_RE.sub(" ", clean_field.group(1))
                if rules["reject"].search(clean_val):
                    reject_line = reject_line or line
            elif _review_title_kind(clean_line, 0, rules) is not None and _title_rejects(
                clean_line, rules, first_title=True
            ):
                reject_line = reject_line or line
        if (
            not suppress_bare_approval
            and may_approve_here
            and (in_header or is_last)
            and approval(line) == "yes"
        ):
            approve_lines.append(line)
            late_approvals += 0 if in_header else 1
            continue
        following = rest[idx + 1] if idx + 1 < len(rest) else ""
        if _is_blocking_section_line(line, following, rules):
            reject_line = reject_line or line

    approve_line = approve_lines[0] if approve_lines else None
    prose = _VERDICT_NEGATED_FINDING_RE.sub(" ", "\n".join(header)[:400])
    prose_rejects = read_prose and bool(rules.get("reject_core", rules["reject"]).search(prose))
    # Every approval was found below the header. Rejection words in the header's prose
    # then still decide, as they did when the lines below were not read at all.
    only_late = bool(approve_lines) and late_approvals == len(approve_lines)
    if reject_line is not None:
        verdict, read_line = VERDICT_CHANGES_NEEDED, reject_line
    elif only_late and prose_rejects:
        verdict, read_line = VERDICT_CHANGES_NEEDED, title
    elif approve_line is not None and may_approve and hedged_line is None:
        verdict, read_line = VERDICT_LGTM, approve_line
    elif prose_rejects:
        verdict, read_line = VERDICT_CHANGES_NEEDED, title
    else:
        verdict, read_line = VERDICT_UNCLEAR, hedged_line or title

    if verdict == VERDICT_LGTM:
        # An approval covers the commit named on its own line, else on the title. Only
        # when neither names one are the lines under the title used, and then only lines
        # that state the commit, such as "Commit: `abc1234`", and only when they agree. A
        # commit id in a sentence, as in "def5678 was pushed afterwards", approves nothing.
        # Of several approving lines the first decides. When neither it nor the title
        # names a commit, a later approving line that names one is used.
        shas = (
            _ids_in(read_line)
            or _ids_in(title)
            or next((ids for line in approve_lines if (ids := _ids_in(line))), [])
        )
        labelled: list[str] = []
        for line in header[1:]:
            label = _COMMIT_LABEL_LINE_RE.match(line)
            if label and label.group(1)[:7].lower() not in labelled:
                labelled.append(label.group(1)[:7].lower())
        # What a marker line is checked against: the ids on the approval line or the
        # title, and the labelled lines.
        line_ids = list(shas)
        if not shas:
            shas = labelled if len(labelled) == 1 else []
    else:
        # For the record only. A review that is not an approval always counts against
        # the head commit, whatever ids it mentions.
        shas = _ids_in(title)
        line_ids = []
        labelled = []
    # A title that carries a round number or a commit id, or a title or Verdict line
    # that holds the approval word even hedged, is a review in its own right. A second
    # title with none of these is taken to be a sub-heading.
    attempted = bool(
        field_lines
        or rules["approve"].search(title)
        or (event is not None and event.search(title))
        or _TITLE_ROUND_RE.search(title)
        or _ids_in(title)
    )
    return {
        "verdict": verdict,
        "shas": shas,
        "line": read_line,
        "attempted": attempted,
        "line_ids": line_ids,
        "labelled": labelled,
    }


def parse_review_sections(body: str, kind: str = "adversarial") -> list[dict[str, Any]]:
    """Every review found in one comment, in the order written. Empty when there is none.

    A comment normally holds one review. When it holds several review titles, each is
    read with the lines under it, so a "Round 2 — Changes Needed" below a "Round 1 — LGTM"
    is not lost. A later title that makes no attempt at a verdict is a sub-heading and is
    skipped; one with a hedged approval is kept, and reads as unclear.
    Who posted the comment does not matter: in a single-login setup every worker posts
    under the same name.

    The reviewer's marker line, `<!-- adv-rev head:<commit id> -->`, also opens a review.
    It names the reviewed commit: an approval that names no commit takes the marker's, and
    an approval that names a different one is unclear.

    A comment with no review heading and no marker approves in one shape only, a first
    line that is a Verdict line with the event word ADV_REVIEW_CLEAN and the commit on it:
    see `_verdict_line_opening`.
    Otherwise it can still reject, and only reject: see `_loose_rejection`.
    """
    rules = _VERDICT_KINDS[kind]
    stripped_lines = strip_quotes_and_code(body)
    opens_with_summary_marker, summary_kind = _opening_coordinator_summary(body, stripped_lines)
    marker_re = rules.get("marker")
    marker_ids: list[str] = []
    marker_line = ""
    marker_at = 0
    own_lines: list[str] = []
    for line in stripped_lines:
        marker = marker_re.match(line) if marker_re is not None else None
        if marker is None:
            own_lines.append(line)
            continue
        if not marker_ids:
            marker_line, marker_at = line, len(own_lines)
        if (short := marker.group(1)[:7].lower()) not in marker_ids:
            marker_ids.append(short)
    if opens_with_summary_marker and summary_kind is None and own_lines:
        # A bare summary marker prepended without its summary heading must never shift
        # an unmarked first-line review title off idx == 0.
        own_lines = own_lines[1:]
        marker_at = max(0, marker_at - 1)
    exempt_lines = _coordinator_summary_exempt_lines(own_lines, summary_kind)
    candidates: list[tuple[int, str]] = []
    for idx, line in enumerate(own_lines):
        if idx in exempt_lines:
            continue
        title_kind = _review_title_kind(line, idx, rules)
        if title_kind is None and opens_with_summary_marker:
            # A plain or wide review heading appended after a coordinator summary sits below
            # idx == 0; treat it as a rejection-only candidate so it can never be hidden
            # while still never approving.
            appended_kind = _review_title_kind(line, 0, rules)
            if appended_kind in ("plain", "weak"):
                title_kind = "weak_plain" if appended_kind == "plain" else "weak"
        if title_kind is not None:
            candidates.append((idx, title_kind))
    # Settle which lines are review titles. A weak title counts only when it rejects,
    # and a line that does not count is an ordinary line of the review above it.
    #
    # A heading with words inside the name is a full review only as the comment's first
    # line, and only when those words are plain ones. Otherwise it is weak, and its prose
    # is not read for rejection words: "Changes requested in round 1 are all fixed" under
    # such a sub-heading rejects nothing.
    #
    # A later heading with the plain name and no round number, commit id or verdict on
    # it is a sub-heading. It is weak too, so "LGTM" under it cannot open an approving
    # review below "Round 2 — CHANGES NEEDED". Its prose is read, as it always was.
    titles: list[tuple[int, str, bool]] = []
    rejecting_above = False
    for pos, (idx, title_kind) in enumerate(candidates):
        read_prose = False
        end = candidates[pos + 1][0] if pos + 1 < len(candidates) else len(own_lines)
        # An unmarked first-line title can never approve, so it is not a review that a
        # later heading could be a sub-heading of, unless it rejects. The same holds for
        # a reply heading: a sub-heading under "Response to ... — CHANGES NEEDED" must
        # not open an approving review of its own.
        review_above = rejecting_above or any(kind == "review" for _, kind, _ in titles)
        if title_kind == "weak_plain":
            title_kind, read_prose = "weak", True
        if title_kind in ("reply", "plain"):
            probe = _parse_review_section(own_lines[idx:end], False, rules)
            rejecting_above = rejecting_above or probe["verdict"] == VERDICT_CHANGES_NEEDED
        if title_kind == "review":
            name = rules["name"].search(own_lines[idx])
            inner = (name.groupdict().get("inner") or "").strip() if name else ""
            if inner and (idx != 0 or review_above or not _title_middle_is_neutral(inner)):
                title_kind = "weak"
            elif review_above and not _title_says_review(own_lines[idx], rules):
                title_kind, read_prose = "weak", True
        if title_kind == "weak":
            window = own_lines[idx:end]
            # Read it as the review it would be. Only a rejection makes it one; an
            # approval under it belongs to the review above and is read there.
            section = _parse_review_section(
                window, True, rules, read_prose=read_prose, first_title=not review_above
            )
            if section["verdict"] != VERDICT_CHANGES_NEEDED:
                continue
            title_kind = "reply"
            rejecting_above = True
        titles.append((idx, title_kind, not review_above))
    sections: list[dict[str, Any]] = []
    for pos, (idx, title_kind, first_title) in enumerate(titles):
        end = titles[pos + 1][0] if pos + 1 < len(titles) else len(own_lines)
        window = own_lines[idx:end]
        # Under a marker line the comment is a review whatever its title looks like, so
        # a title written without Markdown may approve too. Comments opening with a
        # coordinator summary marker (reading-guide or guided-pr-review-link) never approve.
        may_approve = (
            title_kind == "review" or (title_kind == "plain" and bool(marker_ids))
        ) and not opens_with_summary_marker
        section = _parse_review_section(
            window, may_approve, rules, opening=idx == 0, first_title=first_title
        )
        if title_kind == "reply" and section["verdict"] != VERDICT_CHANGES_NEEDED:
            continue
        if sections and section["verdict"] == VERDICT_UNCLEAR and not section["attempted"]:
            continue
        sections.append(section)
    if marker_ids and not candidates:
        # No line that could be a review title: the marker line stands in for it, with
        # the lines under it. A reply heading stays a reply, marker or not, and a first
        # line such as "Adversarial Self-Review" stays what it is.
        window = [marker_line, *own_lines[marker_at:]]
        sections.append(
            _parse_review_section(window, not opens_with_summary_marker, rules, opening=True)
        )
    if marker_ids and sections:
        for section in sections:
            _apply_marker(section, marker_ids, own_lines)
        return sections
    if not sections:
        # A rejection anywhere in the comment comes first.
        loose = _loose_rejection(
            own_lines,
            rules,
            exempt_lines=exempt_lines,
            check_bare_blockers=opens_with_summary_marker,
        )
        if loose is not None:
            return [loose]
        if not marker_ids and not candidates and not opens_with_summary_marker:
            opened = _verdict_line_opening(own_lines, rules)
            if opened is not None:
                return [opened]
    return sections


def _verdict_line_opening(
    own_lines: list[str], rules: dict[str, re.Pattern[str]]
) -> dict[str, Any] | None:
    """A comment with no review heading and no marker that opens with a Verdict line.

    It is an approval only when that first line holds the plugin's event word
    ADV_REVIEW_CLEAN, alone or beside LGTM, followed only by an allowed ending, and names
    the commit on that same line:
    "**Verdict: LGTM (ADV_REVIEW_CLEAN)** at abc1234", "Verdict: ADV_REVIEW_CLEAN @ abc1234".

    "Verdict: LGTM @ abc1234" is not a review. Without the event word the line does not
    say whose verdict it is: a spec review, a security review, a pre-merge note, a
    developer's self-check, a person or a code-review bot may open a comment the same
    way, and none of them may stand in for the adversarial review. The event word is the
    rule. The list of other roles' words is only a second check, for a comment that
    carries the event word and still names another kind of review.

    With no commit on the line, with a condition after the word, or lower down in the
    comment, it approves nothing.

    Words may follow the commit when they say nothing more, in a bracket or after a dash
    or a comma: "... at abc1234 (Round 2, delta def5678..abc1234)",
    "... at abc1234 — Round 2, head abc1234". They are held to the neutral words of the
    review title, so "once CI passes", "(Round 2, B1 still open)" and "— not final"
    approve nothing. The approved commit is always the first one on the line.

    The commit may also be named in that tail, with "head <id>" or "commit <id>", when no
    "at", "@" or "on" came first: "... — Round 2, head abc1234".

    The caller has already looked for a rejecting Verdict line and the rejection event
    word anywhere in the comment. A line below that names the review and rejects makes
    the comment a rejection too. The lines under the Verdict line are also read as under
    a review title, so "Blocking Issues" makes it a rejection. Anything unclear leaves
    the comment what it was before: not a review.
    """
    event = rules.get("approve_event")
    if event is None or not own_lines:
        return None
    first = _FIRST_VERDICT_LINE_RE.match(own_lines[0])
    if first is None or not _ids_in(own_lines[0]):
        return None
    line = own_lines[0]
    value = first.group(1)
    beside = rules.get("beside")

    def approves(text: str) -> bool:
        # The event word is the verdict itself, or it stands beside the approval word in
        # a place the usual ending rule allows: after a slash or in the bracket.
        by_event = _value_approves(text, event, beside)
        return by_event or (
            _value_approves(text, rules["approve"], beside) and bool(event.search(text))
        )

    # The commit that counts is the first one on the line.
    commit = _ids_in(line)[0]
    strict_line = line
    if not approves(value):
        # Not the bare form. Words may follow the commit when they say nothing more:
        # "... at abc1234 (Round 2, delta def5678..abc1234)". The commit is then the one
        # straight after "at", "@" or "on". Another id in the tail, such as the start of
        # a range, never becomes the approved commit.
        at = _APPROVAL_ON_COMMIT_RE.search(value)
        if (
            at is not None
            and _ids_in(at.group(0)) == [commit]
            and approves(value[: at.end()])
            and _verdict_tail_is_neutral(value[at.end() :])
        ):
            cut = at.end()
        else:
            # No "at", "@" or "on" before the commit. The verdict stops where its
            # allowed endings stop, and the tail names the commit with "head <id>" or
            # "commit <id>": "... — Round 2, head abc1234". That commit must be the
            # first one on the line.
            ends = [
                end
                for token in (event, rules["approve"])
                if (end := _approving_prefix_end(value, token, beside)) is not None
                and approves(value[:end])
            ]
            if not ends:
                return None
            cut = max(ends)
            tail = value[cut:]
            if not _verdict_tail_is_neutral(tail) or _tail_names_commit(tail) != commit:
                return None
        strict_line = line[: first.start(1) + cut]
    # A rejection in the comment wins. The caller has looked for a rejecting Verdict line
    # and the rejection event word. A line lower down that names the review and rejects,
    # such as "**Adversarial Security Review — CHANGES NEEDED**", is no review title
    # where it stands, but under an approving Verdict line it is read as the rejection.
    for lower in own_lines[1:]:
        if _review_title_kind(lower, 0, rules) is None:
            continue
        below = _parse_review_section([lower], False, rules)
        if below["verdict"] == VERDICT_CHANGES_NEEDED:
            return below
    if any(_OTHER_REVIEW_WORDS_RE.search(line) for line in own_lines):
        return None
    # The Verdict line stands in for the title and is read as the first line under it,
    # without its tail. The rest of the comment follows.
    window = [strict_line, strict_line, *own_lines[1:]]
    section = _parse_review_section(window, True, rules, opening=True, read_prose=False)
    if section["verdict"] == VERDICT_UNCLEAR:
        return None
    if section["verdict"] == VERDICT_LGTM:
        section["line"] = line
        section["shas"] = [commit]
        section["line_ids"] = [commit]
    return section


def _title_rejects(title: str, rules: dict[str, re.Pattern[str]], first_title: bool = True) -> bool:
    """True when a review title holds a rejection word where one counts.

    The newer rejection words count only after the review's name, and only on the first
    review title of a comment: a sub-heading such as "Adversarial Review of the rejected
    approach" under an approval rejects nothing.
    """
    clean = _VERDICT_NEGATED_FINDING_RE.sub(" ", title)
    more = rules.get("reject_more")
    if more is None:
        return bool(rules["reject"].search(clean))
    if rules["reject_core"].search(clean):
        return True
    if not first_title:
        return False
    name = rules["name"].search(clean)
    return bool(more.search(clean[name.start() if name else 0 :]))


def _title_says_review(title: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True when a title carries a round number, a commit id or a verdict word."""
    event = rules.get("approve_event")
    return bool(
        _TITLE_ROUND_RE.search(title)
        or _ids_in(title)
        or rules["approve"].search(title)
        or (event is not None and event.search(title))
        or _title_rejects(title, rules, first_title=False)
    )


def _apply_marker(section: dict[str, Any], marker_ids: list[str], own_lines: list[str]) -> None:
    """Hold an approval to the commit named by the comment's marker line.

    An approval that names no commit takes the marker's commit. The verdict is unclear
    when the approval line or the title names commits and the marker's is not among
    them, when any line of the comment states another commit ("Commit: def5678",
    "| Head | def5678 |"), or when the comment holds two different markers. A range on
    the title that includes the marker's commit, as in "delta def5678..abc1234", is fine.
    """
    if section["verdict"] != VERDICT_LGTM:
        return
    marker = marker_ids[0]
    line_ids = section.get("line_ids") or []
    states_another = any(
        _COMMIT_STATEMENT_RE.match(line) and (ids := _ids_in(line)) and marker not in ids
        for line in own_lines
    )
    if (
        len(marker_ids) > 1
        or (line_ids and marker not in line_ids)
        or any(commit != marker for commit in section.get("labelled") or [])
        or states_another
    ):
        section["verdict"] = VERDICT_UNCLEAR
        section["line"] = f"{section['line']} [marker line names {' and '.join(marker_ids)}]"
        return
    section["shas"] = [marker_ids[0]]


def _loose_rejection(
    own_lines: list[str],
    rules: dict[str, re.Pattern[str]],
    *,
    exempt_lines: set[int] | frozenset[int] = frozenset(),
    check_bare_blockers: bool = False,
) -> dict[str, Any] | None:
    """A rejection in a comment that is not a review. None when there is none.

    Three shapes count, in the author's own prose only, never in quoted text or code:
    a Verdict line, bold or plain, that holds a rejection word, as in
    "**Verdict: CHANGES NEEDED** — head abc1234", "Final Verdict: REJECTED" or
    "Verdict: NOT ADV_REVIEW_CLEAN", with the value on the next line when the Verdict line
    holds none; the plugin's own event word ADV_CHANGES_NEEDED or
    ADV_REVIEW_CHANGES_NEEDED outside inline code spans; and a non-negated blocker section
    or rejecting review title wrapped in `<details>`/`<summary>` tags (plus bare blocker
    labels on comments opening with a coordinator summary marker). Lines belonging strictly
    to generated coordinator summary rows (`exempt_lines`) are excluded from all three.

    The result is marked `loose`. It counts against the head commit like any rejection,
    but not as a review round: the reviewer's hand-off line often stands beside the
    review comment itself, and counting both would reach the fix-round limit early.
    These shapes can never approve.
    """
    event_reject = rules.get("event_reject")
    if event_reject is None:
        return None
    for idx, line in enumerate(own_lines):
        if idx in exempt_lines:
            continue
        clean_line = _strip_details_tags_for_rejection(line)
        masked_clean, span_marker, spans = _mask_inline_code_spans(clean_line)
        field = _LOOSE_VERDICT_LINE_RE.match(masked_clean)
        rejects = False
        if field:
            value = _unmask_inline_code_spans(field.group(1), span_marker, spans)
            if not re.search(r"\w", value) and idx + 1 < len(own_lines):
                # "## Verdict" alone: the line after it is the verdict.
                value = line = _strip_details_tags_for_rejection(own_lines[idx + 1])
            value = _VERDICT_NEGATED_FINDING_RE.sub(" ", value)
            rejects = bool(rules["reject"].search(value) or _LOOSE_NOT_CLEAN_RE.search(value))
        following = own_lines[idx + 1] if idx + 1 < len(own_lines) else ""
        if clean_line != line and (
            _is_blocking_section_line(line, following, rules)
            or (
                _review_title_kind(clean_line, 0, rules) is not None
                and _title_rejects(clean_line, rules, first_title=True)
            )
        ):
            rejects = True
        elif check_bare_blockers and _is_blocking_section_line(line, following, rules):
            rejects = True
        event_match = bool(event_reject.search(_strip_quoted_event_spans(line)))
        if rejects or event_match:
            return {
                "verdict": VERDICT_CHANGES_NEEDED,
                "shas": [],
                "line": line,
                "attempted": True,
                "loose": True,
            }
    return None


def parse_review_verdict(body: str, kind: str = "adversarial") -> dict[str, Any] | None:
    """Read one comment. None when it is not a review comment of this kind.

    Otherwise `{"verdict": LGTM | CHANGES_NEEDED | UNCLEAR, "shas": [...], "line": str}`,
    where `shas` are the commits the verdict names and `line` is the line it was read
    from. For a comment that holds several reviews this is the first rejection, or else
    the last review; `parse_review_sections` returns them all.

    A review approves only under a heading, a bold title or the reviewer's marker line,
    and only when the title, a `Verdict:` line or a line of its own holds the approval
    word followed by nothing but an allowed ending. A rejection word on the title or on a
    `Verdict:` line, or a "Blocking Issues" section, makes it a rejection whatever else
    it says. Everything else is UNCLEAR.

    A comment that is not a review is still returned as a rejection, marked `loose`, when
    its own prose holds a Verdict line with a rejection word or the plugin's
    "changes needed" event word. It is returned as an approval only when its first line
    is a Verdict line that holds ADV_REVIEW_CLEAN and names the commit.
    """
    sections = parse_review_sections(body, kind)
    if not sections:
        return None
    for section in sections:
        if section["verdict"] == VERDICT_CHANGES_NEEDED:
            return section
    return sections[-1]


def parse_adversarial_verdict(body: str) -> dict[str, Any] | None:
    return parse_review_verdict(body, "adversarial")


def _comment_time(comment: dict[str, Any]) -> datetime | None:
    try:
        return parse_iso_timestamp(comment.get("createdAt") or comment.get("created_at"))
    except (TypeError, ValueError):
        return None


def _verdict_comments_in_order(
    comments: list[dict[str, Any]],
    kind: str,
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Callable[[], str] | None = None,
) -> list[tuple[dict[str, Any], dict[str, Any], datetime | None]]:
    """Reviews of one kind from trusted authors, oldest first, as (comment, parsed verdict, time).

    A comment that holds several reviews yields one entry for each, in the order written.
    """
    found: list[tuple[int, int, dict[str, Any], dict[str, Any], datetime | None]] = []
    for idx, cm in enumerate(comments):
        if not isinstance(cm, dict):
            continue
        if not is_trusted_author(
            cm, trusted_logins=trusted_logins, viewer_resolver=viewer_resolver
        ):
            continue
        when = _comment_time(cm)
        for part, parsed in enumerate(parse_review_sections(str(cm.get("body") or ""), kind)):
            found.append((idx, part, cm, parsed, when))
    if found and all(item[4] is not None for item in found):
        found.sort(key=lambda item: (item[4], item[0], item[1]))
    return [(cm, parsed, when) for _, _, cm, parsed, when in found]


def _verdict_commit_for_head(shas: list[str], head_oid: str) -> str | None:
    """The commit a verdict names: the one matching head when present, else the last one."""
    matching = [s for s in shas if head_oid and head_oid.startswith(s)]
    if matching:
        return matching[0]
    return shas[-1] if shas else None


def summarize_adversarial_reviews(
    comments: list[dict[str, Any]],
    head_oid: str,
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Callable[[], str] | None = None,
) -> dict[str, Any]:
    """Fold every adversarial review comment on a pull request into one summary.

    The newest review decides `adv_lgtm_on_head`. An approval counts for the head commit
    only when it names that commit. A review that is not an approval always counts
    against the head commit, whatever ids it mentions: guessing which commit a rejection
    is "really" about is how rejections get lost. An approval that names no commit never
    counts and changes nothing. `carry_over_oid` is the commit named by the latest
    approval, kept only while no later review that is not an approval followed it.
    """
    summary: dict[str, Any] = {
        "had_prior_adv_review": False,
        "had_prior_adv_lgtm": False,
        "adv_review_rounds": 0,
        "adv_consecutive_failures": 0,
        "last_adv_review_oid": None,
        "last_adv_review_verdict": None,
        "adv_lgtm_on_head": False,
        "head_verdict": None,
        "verdict_issue": None,
        "carry_over_oid": None,
        "first_adv_lgtm_dt": None,
        "adv_lgtm_short_oids": [],
        "adv_bounce_origins": [],
    }
    head = (head_oid or "").lower()
    head_line = ""
    unnamed_approval_line: str | None = None
    for cm, parsed, when in _verdict_comments_in_order(
        comments,
        "adversarial",
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    ):
        verdict = parsed["verdict"]
        named = bool(parsed["shas"])
        c_sha = _verdict_commit_for_head(parsed["shas"], head)
        # A rejection read from a comment that is not a review counts against the head
        # commit, but not as a review round.
        counts_as_round = not parsed.get("loose")
        summary["had_prior_adv_review"] = True
        if counts_as_round:
            summary["adv_review_rounds"] += 1
        if verdict == VERDICT_LGTM and not named:
            unnamed_approval_line = str(parsed.get("line") or "")
            continue
        unnamed_approval_line = None
        if verdict == VERDICT_LGTM:
            summary["had_prior_adv_lgtm"] = True
            summary["adv_consecutive_failures"] = 0
            summary["carry_over_oid"] = c_sha
            first_dt = summary["first_adv_lgtm_dt"]
            if when and (first_dt is None or when < first_dt):
                summary["first_adv_lgtm_dt"] = when
            if c_sha and c_sha not in summary["adv_lgtm_short_oids"]:
                summary["adv_lgtm_short_oids"].append(c_sha)
        else:
            summary["carry_over_oid"] = None
            if verdict == VERDICT_CHANGES_NEEDED:
                if counts_as_round:
                    summary["adv_consecutive_failures"] += 1
                for orig_match in ORIGIN_TAG_RE.finditer(str(cm.get("body") or "")[:600]):
                    bucket = orig_match.group(1).upper()
                    if (
                        bucket in BOUNCE_ORIGIN_BUCKETS
                        and bucket not in summary["adv_bounce_origins"]
                    ):
                        summary["adv_bounce_origins"].append(bucket)
        if c_sha:
            summary["last_adv_review_oid"] = c_sha
        summary["last_adv_review_verdict"] = verdict
        names_head = bool(c_sha and head and head.startswith(c_sha))
        if verdict != VERDICT_LGTM:
            summary["head_verdict"] = verdict
            head_line = str(parsed.get("line") or "")
        elif names_head:
            summary["head_verdict"] = VERDICT_LGTM
            head_line = str(parsed.get("line") or "")
        else:
            # The newest review approves some other commit. It says nothing about head.
            summary["head_verdict"] = None
            head_line = ""
    summary["adv_lgtm_on_head"] = summary["head_verdict"] == VERDICT_LGTM
    # When head is not approved, say whether a review comment was there but unreadable.
    if not summary["adv_lgtm_on_head"]:
        if unnamed_approval_line is not None:
            summary["verdict_issue"] = {"kind": "no_commit", "line": unnamed_approval_line}
        elif summary["head_verdict"] == VERDICT_UNCLEAR:
            summary["verdict_issue"] = {"kind": "unclear", "line": head_line}
    return summary


def _has_reply_after(
    pr: dict[str, Any],
    reviewer: str,
    since: datetime | None,
    bot_logins: set[str],
    *,
    pr_author_login: str = "",
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Callable[[], str] | None = None,
) -> bool:
    """True when the PR author or a trusted author wrote on the PR after `since`.

    Review verdict comments, bot comments, and untrusted comments are ignored.
    """
    if since is None:
        return False
    norm_pr_author = pr_author_login.strip().lower()

    def _counts(cm: dict[str, Any]) -> bool:
        author_obj = cm.get("author") or {}
        author = str(author_obj.get("login") or "").strip()
        author_type = str(author_obj.get("__typename") or author_obj.get("type") or "")
        if (
            not author
            or author == reviewer
            or _is_bot_login(author, bot_logins, author_type=author_type, require_allowlist=False)
        ):
            return False
        is_pr_author = bool(norm_pr_author and author.lower() == norm_pr_author)
        if not is_pr_author and not is_trusted_author(
            cm, trusted_logins=trusted_logins, viewer_resolver=viewer_resolver
        ):
            return False
        when = _comment_time(cm)
        if when is None or when <= since:
            return False
        body = str(cm.get("body") or "")
        for kind in _VERDICT_KINDS:
            parsed = parse_review_verdict(body, kind)
            if parsed is not None and not parsed.get("loose"):
                return False
        return True

    for cm in (pr.get("comments") or {}).get("nodes") or []:
        if isinstance(cm, dict) and _counts(cm):
            return True
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        for cm in (th.get("comments") or {}).get("nodes") or []:
            if isinstance(cm, dict) and _counts(cm):
                return True
    return False
