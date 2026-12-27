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

"""Backlog ticket adapters, plan file locks, and bundle candidate analysis."""

from __future__ import annotations

import argparse
import json
import re
import shlex
import subprocess
import sys
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_CONFIG,
    GraphQLRateLimitError,
    RemoteRepoInfo,
    _ci_required,
    _configured_base_branch,
    _format_graphql_fallback_warning,
    _is_graphql_rate_limit_error,
    _merge_board_warnings,
    _nit_tracker_numbers,
    _observe_graphql_rate_limit,
    _probe_graphql_budget_if_needed,
    _record_graphql_cooldown,
    _resolve_graphql_min_remaining,
    _resolve_settle_seconds,
    _runtime_context,
    _strip_dot_slash,
    _utc_now,
    extract_text_blockers,
    fetch_board_map,
    gh_rest_json,
    gql,
    matches_any_pattern,
    normalized_human_review_labels,
    normalized_label_names,
    normalized_ready_labels,
    not_ready_note,
    parse_iso_timestamp,
    ready_labels_warning,
    repo_visibility,
    resolve_backlog_source,
    resolve_tickets_dir,
    run_gh_cli,
    update_gh_meta_cache,
)
from coord_lib.path_policy import is_effective_sensitive_path
from coord_lib.verdicts import (
    configured_trusted_logins,
    is_trusted_author,
    resolve_viewer_login,
)


def _coerce_ticket_int(val: Any) -> int | None:
    if isinstance(val, int) and val > 0:
        return val
    raw = str(val or "").strip()
    if not raw:
        return None
    if raw.isdigit():
        return int(raw)
    m = re.search(r"(\d+)\s*$", raw)
    return int(m.group(1)) if m else None


def _parse_int_refs_from_text(text: str) -> list[int]:
    if not text or re.search(r"(?i)\bnone\b", text):
        return []
    nums = [int(x) for x in re.findall(r"(?:#|\b0*)(\d+)\b", text)]
    return sorted({n for n in nums if n > 0})


def parse_markdown_ticket_file(path: Path) -> dict[str, Any] | None:
    """Parse a local Markdown ticket file (Matt Pocock local-ticket-template or frontmatter)."""
    raw = path.read_text(encoding="utf-8", errors="replace")
    meta: dict[str, str] = {}
    body_text = raw
    if raw.startswith("---\n"):
        end_idx = raw.find("\n---\n", 4)
        if end_idx != -1:
            fm_block = raw[4:end_idx]
            body_text = raw[end_idx + 5 :]
            for ln in fm_block.splitlines():
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    meta[k.strip().lower()] = v.strip().strip("'\"")

    number: int | None = _coerce_ticket_int(meta.get("number") or meta.get("id"))
    title = meta.get("title") or ""
    h_match = re.search(r"(?m)^#\s+(?:(?:#|0*)(\d+)\s*[:.\-—]\s*)?(.+?)\s*$", body_text)
    if h_match:
        if number is None and h_match.group(1):
            number = int(h_match.group(1))
        if not title:
            title = h_match.group(2).strip()
    if number is None:
        fn_match = re.match(r"^0*(\d+)(?:[-_.]|$)", path.stem)
        if fn_match:
            number = int(fn_match.group(1))
    if number is None or number <= 0:
        return None
    if not title:
        title = path.stem

    def _extract_field(field_name: str) -> str:
        pat = rf"(?im)^\*\*{re.escape(field_name)}\s*:\*\*\s*(.+?)\s*$"
        m_field = re.search(pat, body_text)
        if m_field:
            return m_field.group(1).strip()
        return meta.get(field_name.lower().replace(" ", "_"), "")

    raw_status = (_extract_field("Status") or "ready-for-agent").strip().lower()
    raw_labels = _extract_field("Labels")
    labels = [
        x.strip().strip("[]'\"")
        for x in re.split(r"[,\s]+", raw_labels)
        if x.strip().strip("[]'\"")
    ]
    raw_blocked = _extract_field("Blocked by")
    blocked_nums = set(_parse_int_refs_from_text(raw_blocked))
    blocked_nums.update(extract_text_blockers(body_text))
    blocked_nums.discard(number)

    raw_parent = _extract_field("Parent")
    parent_nums = _parse_int_refs_from_text(raw_parent)
    if not parent_nums:
        m_sec_parent = re.search(r"(?ims)^##\s+Parent\s*$\s*(.+?)(?=^##\s+|\Z)", body_text)
        if m_sec_parent:
            parent_nums = _parse_int_refs_from_text(m_sec_parent.group(1))
    epic_num = parent_nums[0] if parent_nums else None

    state = "OPEN"
    board_status: str | None = "Ready"
    if raw_status in {"done", "closed", "merged", "complete", "completed"}:
        state = "CLOSED"
        board_status = "Done"
    elif raw_status in {"in-progress", "in_progress", "working", "active"}:
        board_status = "In progress"
    elif raw_status in {"in-review", "in_review", "review"}:
        board_status = "In review"
    elif raw_status == "blocked":
        board_status = "Blocked"
    elif raw_status in {"human-only", "ready-for-human"} and "ready-for-human" not in {
        lbl.strip().lower() for lbl in labels
    }:
        labels.append("ready-for-human")

    return {
        "number": number,
        "title": title,
        "body": body_text.strip(),
        "state": state,
        "board_status": board_status,
        "raw_status": raw_status,
        "labels": labels,
        "assignees": [],
        "epic": epic_num,
        "milestone": meta.get("milestone"),
        "blocked_by": sorted(blocked_nums),
        "url": path.resolve().as_uri(),
        "path": str(path.resolve()),
    }


def load_local_markdown_tickets(repo_root: Path, cfg: dict[str, Any]) -> list[dict[str, Any]]:
    tdir = resolve_tickets_dir(repo_root, cfg)
    if not tdir.is_dir():
        return []
    items: list[dict[str, Any]] = []
    for p in sorted(tdir.glob("*.md")):
        if p.name.lower() == "readme.md" or not p.is_file():
            continue
        parsed = parse_markdown_ticket_file(p)
        if parsed is not None:
            items.append(parsed)
    items.sort(key=lambda x: x["number"])
    return items


def set_local_ticket_state(path: Path, new_status: str) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    pat = re.compile(r"(?im)^(\*\*Status\s*:\*\*\s*)(.+?)\s*$")
    if pat.search(raw):
        updated = pat.sub(rf"\g<1>{new_status}", raw, count=1)
    elif raw.startswith("---\n") and (end_idx := raw.find("\n---\n", 4)) != -1:
        fm_block = raw[4:end_idx]
        rest = raw[end_idx:]
        fm_status_pat = re.compile(r"(?im)^(\s*status\s*:\s*)(.*)$")
        if fm_status_pat.search(fm_block):
            new_fm = fm_status_pat.sub(rf"\g<1>{new_status}", fm_block, count=1)
        else:
            new_fm = f"{fm_block}\nstatus: {new_status}" if fm_block else f"status: {new_status}"
        updated = f"---\n{new_fm}{rest}"
    else:
        lines = raw.splitlines()
        insert_at = 1 if lines and lines[0].startswith("#") else 0
        lines.insert(insert_at, f"\n**Status:** {new_status}")
        updated = "\n".join(lines) + ("\n" if raw.endswith("\n") else "")
    tmp_path = path.with_suffix(f"{path.suffix}.tmp")
    tmp_path.write_text(updated, encoding="utf-8")
    tmp_path.replace(path)
    parsed = parse_markdown_ticket_file(path)
    assert parsed is not None
    return parsed


def load_command_tickets(repo_root: Path, cfg: dict[str, Any]) -> list[dict[str, Any]]:
    raw_cmd = cfg.get("backlog_command")
    if not raw_cmd:
        return []
    argv = [str(x) for x in raw_cmd] if isinstance(raw_cmd, list) else shlex.split(str(raw_cmd))
    proc = subprocess.run(
        argv,
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.strip() or proc.stdout.strip()[:200]
        raise RuntimeError(f"backlog_command failed ({proc.returncode}): {err}")
    parsed = json.loads(proc.stdout)
    raw_items = (
        parsed
        if isinstance(parsed, list)
        else (parsed.get("tickets") or parsed.get("issues") or [])
        if isinstance(parsed, dict)
        else []
    )
    out: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        num = _coerce_ticket_int(item.get("number") or item.get("id") or item.get("key"))
        if num is None:
            continue
        raw_state = str(item.get("state") or item.get("status") or "open").strip().lower()
        state = (
            "CLOSED"
            if raw_state in {"closed", "done", "merged", "resolved", "complete", "completed"}
            else "OPEN"
        )
        board_status: str | None = None
        if raw_state in {"in-progress", "in_progress", "in progress", "working"}:
            board_status = "In progress"
        elif raw_state == "blocked":
            board_status = "Blocked"
        raw_blk = item.get("blocked_by") or item.get("open_blockers") or []
        blk_nums = sorted(
            {n for n in (_coerce_ticket_int(b) for b in raw_blk) if n is not None and n != num}
        )
        body = str(item.get("body") or item.get("description") or "")
        blk_nums = sorted(set(blk_nums) | (extract_text_blockers(body) - {num}))
        out.append(
            {
                "number": num,
                "external_id": str(item.get("key") or item.get("id") or num),
                "title": str(item.get("title") or item.get("summary") or f"Ticket #{num}"),
                "body": body,
                "state": state,
                "board_status": board_status,
                "labels": [str(x) for x in (item.get("labels") or [])],
                "assignees": [str(x) for x in (item.get("assignees") or [])],
                "epic": _coerce_ticket_int(item.get("epic") or item.get("parent")),
                "milestone": item.get("milestone"),
                "blocked_by": blk_nums,
                "url": str(item.get("url") or ""),
            }
        )
    out.sort(key=lambda x: x["number"])
    return out


def collect_local_worktree_locks(
    repo_root: Path,
    base_branch: str = "main",
) -> tuple[dict[int, list[int]], dict[str, list[int]]]:
    """Scan active git worktrees to compute offline in-flight ticket branches and locked files."""
    wt_related: dict[int, list[int]] = {}
    wt_files: dict[str, list[int]] = {}
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return wt_related, wt_files

    entries: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for ln in proc.stdout.splitlines():
        if not ln.strip():
            if cur:
                entries.append(cur)
                cur = {}
            continue
        if ln.startswith("worktree "):
            cur["path"] = ln.split(" ", 1)[1].strip()
        elif ln.startswith("branch "):
            cur["branch"] = ln.split(" ", 1)[1].strip()
    if cur:
        entries.append(cur)

    has_origin_base = (
        subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", f"origin/{base_branch}"],
            capture_output=True,
            check=False,
        ).returncode
        == 0
    )
    base_ref = f"origin/{base_branch}" if has_origin_base else base_branch

    for ent in entries:
        wt_path = Path(ent.get("path") or "").resolve()
        if not wt_path.exists() or wt_path == repo_root.resolve():
            continue
        branch = ent.get("branch", "")
        if branch.startswith("refs/heads/"):
            branch = branch[len("refs/heads/") :]
        m_br = re.match(r"^(?:feat|fix|chore|refactor|test|docs)/(\d+)(?:[-/]|$)", branch)
        if not m_br:
            continue
        issue_num = int(m_br.group(1))
        wt_related.setdefault(issue_num, []).append(issue_num)
        diff_committed = subprocess.run(
            ["git", "-C", str(wt_path), "diff", "--name-only", f"{base_ref}...HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        diff_working = subprocess.run(
            ["git", "-C", str(wt_path), "diff", "--name-only", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        for chunk in (diff_committed.stdout, diff_working.stdout):
            for fp in chunk.splitlines():
                clean_fp = fp.strip()
                if clean_fp:
                    wt_files.setdefault(clean_fp, []).append(issue_num)
    for fp in wt_files:
        wt_files[fp] = sorted(set(wt_files[fp]))
    return wt_related, wt_files


def _parse_iso_dt(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return parse_iso_timestamp(raw.strip())
    except (ValueError, TypeError):
        return None


def _make_viewer_resolver(
    remote: RemoteRepoInfo,
    gh_cli: str,
) -> Callable[[], str]:
    viewer_cache: dict[tuple[str, str], str] = {}

    def _viewer_login() -> str:
        return cli_attr("resolve_viewer_login", resolve_viewer_login)(
            remote, gh_cli, cache=viewer_cache
        )

    return _viewer_login


def _filter_issue_comments(
    raw_comments: list[dict[str, Any]],
    *,
    trusted_logins: set[str],
    viewer_resolver: Callable[[], str],
) -> tuple[list[dict[str, Any]], int]:
    """Filter GitHub issue comments via is_trusted_author, omitting untrusted bodies."""
    trusted: list[dict[str, Any]] = []
    hidden = 0
    for item in raw_comments:
        if not isinstance(item, dict):
            hidden += 1
            continue
        if not is_trusted_author(
            item, trusted_logins=trusted_logins, viewer_resolver=viewer_resolver
        ):
            hidden += 1
            continue
        author_obj = item.get("author") or item.get("user") or {}
        login = str(author_obj.get("login") or "").strip() if isinstance(author_obj, dict) else ""
        assoc = (
            str(item.get("authorAssociation") or item.get("author_association") or "")
            .strip()
            .upper()
        )
        created_at = str(item.get("createdAt") or item.get("created_at") or "")
        body = str(item.get("body") or "")
        trusted.append(
            {
                "author": login,
                "author_association": assoc,
                "created_at": created_at,
                "body": body,
                "trusted": True,
            }
        )
    return trusted, hidden


def _fetch_ticket_comments_gql(
    remote: RemoteRepoInfo,
    issue_num: int,
    *,
    repo_root: Path,
    cfg: dict[str, Any],
    gh_cli: str,
    initial_conn: dict[str, Any] | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch issue comments via GraphQL (continuing pagination if initial_conn is truncated)."""
    nodes: list[dict[str, Any]] = []
    cursor: str | None = None
    if initial_conn is not None:
        nodes.extend(n for n in (initial_conn.get("nodes") or []) if isinstance(n, dict))
        page_info = initial_conn.get("pageInfo") or {}
        if not page_info.get("hasNextPage"):
            return nodes
        cursor = page_info.get("endCursor")
        if not cursor:
            return None

    min_remaining = _resolve_graphql_min_remaining(cfg)
    budget_state = _probe_graphql_budget_if_needed(
        repo_root,
        remote,
        gh_cli=gh_cli,
        min_remaining=min_remaining,
    )
    if budget_state["active"]:
        return None

    try:
        while True:
            resp = cli_attr("gql", gql)(
                """
                query($o:String!, $r:String!, $i:Int!, $after:String) {
                  rateLimit { limit remaining resetAt }
                  repository(owner: $o, name: $r) {
                    issue(number: $i) {
                      comments(first: 100, after: $after) {
                        totalCount
                        pageInfo { hasNextPage endCursor }
                        nodes {
                          author { login }
                          authorAssociation
                          createdAt
                          body
                        }
                      }
                    }
                  }
                }
                """,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                i=issue_num,
                after=cursor,
            )
            _observe_graphql_rate_limit(
                resp,
                host=remote.host,
                repo_root=repo_root,
                min_remaining=min_remaining,
            )
            issue_obj = ((resp.get("data") or {}).get("repository") or {}).get("issue")
            if not isinstance(issue_obj, dict):
                return None
            conn = issue_obj.get("comments") or {}
            nodes.extend(n for n in (conn.get("nodes") or []) if isinstance(n, dict))
            page_info = conn.get("pageInfo") or {}
            if not page_info.get("hasNextPage"):
                return nodes
            cursor = page_info.get("endCursor")
            if not cursor:
                return None
    except RuntimeError as exc:
        if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(str(exc)):
            _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
            return None
        return None
    except Exception:
        return None


def _event_actor_item(ev: dict[str, Any]) -> dict[str, Any]:
    actor_obj = ev.get("actor")
    assoc = (
        ev.get("author_association")
        or ev.get("authorAssociation")
        or (actor_obj.get("author_association") if isinstance(actor_obj, dict) else None)
        or (actor_obj.get("authorAssociation") if isinstance(actor_obj, dict) else None)
        or ""
    )
    return {
        "author": actor_obj if isinstance(actor_obj, dict) else None,
        "authorAssociation": assoc,
    }


def _verify_locked_untrusted_issue_events(
    remote: RemoteRepoInfo,
    issue_num: int,
    *,
    updated_at_raw: Any,
    ready_label_set: set[str],
    trusted_logins: set[str],
    viewer_resolver: Callable[[], str],
    gh_cli: str,
) -> tuple[bool, str, str]:
    """Fail-closed check on a locked untrusted issue for trusted labeling and no later edits."""
    clone_hint = "Review and clone into a maintainer-authored issue."

    def _fail(reason: str, detail: str) -> tuple[bool, str, str]:
        return False, reason, f"{detail} {clone_hint}"

    events, complete_ok = cli_attr("_rest_list_all_pages")(
        gh_cli,
        remote,
        f"repos/{remote.owner}/{remote.name}/issues/{issue_num}/events",
    )
    if not complete_ok:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "Events unreadable or truncated.")

    updated_at_dt = _parse_iso_dt(updated_at_raw)
    if updated_at_dt is None:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "Missing or invalid updatedAt.")

    labeled_candidates: list[tuple[datetime, int, dict[str, Any]]] = []
    unlabeled_ready_times: list[datetime] = []
    locked_times: list[datetime] = []
    unlocked_times: list[datetime] = []
    edited_events: list[tuple[datetime, dict[str, Any]]] = []

    for idx, ev in enumerate(events):
        if not isinstance(ev, dict):
            continue
        ev_name = str(ev.get("event") or "").strip().lower()
        if ev_name in {"labeled", "unlabeled"}:
            lbl_obj = ev.get("label")
            lbl_name = (
                str(lbl_obj.get("name") or "").strip().lower() if isinstance(lbl_obj, dict) else ""
            )
            if lbl_name not in ready_label_set:
                continue
            ev_dt = _parse_iso_dt(ev.get("created_at"))
            if ev_dt is None:
                return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "Bad label event time.")
            if ev_name == "labeled":
                labeled_candidates.append((ev_dt, idx, ev))
            else:
                unlabeled_ready_times.append(ev_dt)
        elif ev_name in {"locked", "unlocked", "edited"}:
            ev_dt = _parse_iso_dt(ev.get("created_at"))
            if ev_dt is None:
                return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", f"Bad {ev_name} time.")
            if ev_name == "locked":
                locked_times.append(ev_dt)
            elif ev_name == "unlocked":
                unlocked_times.append(ev_dt)
            else:
                edited_events.append((ev_dt, ev))

    if not labeled_candidates:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "No ready-label event found.")

    labeled_at, _, labeled_ev = max(labeled_candidates, key=lambda item: (item[0], item[1]))
    if any(u_dt > labeled_at for u_dt in unlabeled_ready_times):
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "Ready-label history mismatch.")

    if not is_trusted_author(
        _event_actor_item(labeled_ev),
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
    ):
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNTRUSTED_LABELER", "Ready labeler is not trusted.")

    if not locked_times:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "No lock event found.")
    latest_locked_at = max(locked_times)
    if any(u_dt >= latest_locked_at for u_dt in unlocked_times):
        return _fail("UNTRUSTED_ISSUE_AUTHOR_UNVERIFIED_EVENTS", "Issue unlocked after lock.")
    if latest_locked_at > labeled_at:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_POST_LABEL_EDIT", "Locked after ready label.")
    if updated_at_dt > labeled_at:
        return _fail("UNTRUSTED_ISSUE_AUTHOR_POST_LABEL_EDIT", "Updated after ready label.")
    for edit_dt, edit_ev in edited_events:
        if edit_dt > labeled_at and not is_trusted_author(
            _event_actor_item(edit_ev),
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        ):
            return _fail("UNTRUSTED_ISSUE_AUTHOR_POST_LABEL_EDIT", "Untrusted post-label edit.")
    return True, "", ""


def _evaluate_ready_issue_author_trust(
    iss: dict[str, Any],
    record: dict[str, Any],
    *,
    remote: RemoteRepoInfo,
    gh_cli: str,
    ready_label_set: set[str],
    trusted_logins: set[str],
    viewer_resolver: Callable[[], str],
) -> dict[str, Any] | None:
    """Return an untrusted_author holding record if a ready-labeled issue fails trust checks."""
    if is_trusted_author(iss, trusted_logins=trusted_logins, viewer_resolver=viewer_resolver):
        return None
    locked = bool(iss.get("locked", False))
    if not locked:
        return {
            **record,
            "author_trusted": False,
            "locked": False,
            "reason": "UNTRUSTED_ISSUE_AUTHOR_UNLOCKED",
            "operator_action": (
                "External author can still edit this issue body. Lock the issue after vetting "
                "(before adding a ready label) or clone it into a maintainer-authored issue."
            ),
        }
    ok, reason, op_action = _verify_locked_untrusted_issue_events(
        remote,
        int(iss["number"]),
        updated_at_raw=iss.get("updatedAt"),
        ready_label_set=ready_label_set,
        trusted_logins=trusted_logins,
        viewer_resolver=viewer_resolver,
        gh_cli=gh_cli,
    )
    if ok:
        return None
    return {
        **record,
        "author_trusted": False,
        "locked": True,
        "reason": reason,
        "operator_action": op_action,
    }


def cmd_backlog(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    backlog_source = resolve_backlog_source(repo_root, cfg)
    base_branch = _configured_base_branch(cfg)
    nit_nums = _nit_tracker_numbers(cfg)
    epic_labels = set(normalized_label_names(cfg, "epic_labels"))
    human_labels = set(normalized_label_names(cfg, "human_only_labels"))
    teammate_logins = {str(x) for x in (cfg.get("teammate_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()
    trusted_logins = configured_trusted_logins(cfg)
    viewer_resolver = _make_viewer_resolver(remote, gh_cli)
    # Only issues from the code host are tested for a ready label. Local ticket files and
    # the command source are sorted as they always were.
    ready_labels = normalized_ready_labels(cfg) if backlog_source == "github" else []
    ready_label_set = set(ready_labels)
    not_ready: list[dict[str, Any]] = []
    untrusted_author: list[dict[str, Any]] = []

    board_warning: str | None = None
    board_by_num: dict[int, dict[str, Any]] = {}
    pr_related_map: dict[int, list[int]] = {}
    in_flight_files: dict[str, list[int]] = {}
    active_edit_files: dict[str, list[int]] = {}
    settled_review_files: dict[str, dict[str, Any]] = {}
    enriched_pr_by_num: dict[int, dict[str, Any]] = {}
    normalized_issues: list[dict[str, Any]] = []
    blocked_chain_recs: list[dict[str, Any]] = []

    if backlog_source in {"local", "command"}:
        raw_tickets = (
            load_local_markdown_tickets(repo_root, cfg)
            if backlog_source == "local"
            else load_command_tickets(repo_root, cfg)
        )
        wt_related, wt_files = collect_local_worktree_locks(repo_root, base_branch=base_branch)
        for num, refs in wt_related.items():
            pr_related_map.setdefault(num, []).extend(refs)
        for fp, refs in wt_files.items():
            sorted_refs = sorted(set(refs))
            in_flight_files[fp] = sorted_refs
            active_edit_files[fp] = sorted_refs

        open_tickets = [t for t in raw_tickets if t.get("state") == "OPEN"]
        open_issue_nums = {t["number"] for t in open_tickets}
        for t in open_tickets:
            num = t["number"]
            if t.get("board_status") in {"In progress", "In review"}:
                pr_related_map.setdefault(num, []).append(num)
            normalized_issues.append(
                {
                    "number": num,
                    "title": t["title"],
                    "body": t.get("body") or "",
                    "board_status": t.get("board_status"),
                    "milestone": t.get("milestone"),
                    "epic": t.get("epic"),
                    "labels": list(t.get("labels") or []),
                    "assignees": list(t.get("assignees") or []),
                    "open_blockers": sorted(
                        b for b in (t.get("blocked_by") or []) if b in open_issue_nums
                    ),
                    "url": str(t.get("url") or ""),
                }
            )
    else:
        use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
        min_remaining = _resolve_graphql_min_remaining(cfg)
        if project_id:
            budget_state = _probe_graphql_budget_if_needed(
                repo_root,
                remote,
                gh_cli=gh_cli,
                min_remaining=min_remaining,
            )
            if budget_state["active"]:
                board_warning = _merge_board_warnings(
                    board_warning, _format_graphql_fallback_warning(budget_state)
                )
                board_by_num = {}
            else:
                try:
                    _, _, board_by_num = cli_attr("fetch_board_map", fetch_board_map)(
                        project_id,
                        gh_cli=gh_cli,
                        host=remote.host,
                        include_relations=False,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                except RuntimeError as exc:
                    if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                        str(exc)
                    ):
                        cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                        board_warning = _merge_board_warnings(
                            board_warning, _format_graphql_fallback_warning(cd_state)
                        )
                    else:
                        board_warning = _merge_board_warnings(board_warning, str(exc))
                    board_by_num = {}

        open_prs, prs_rest_warning = cli_attr("_fetch_open_prs_with_fallback")(
            remote,
            gh_cli=gh_cli,
            repo_root=repo_root,
            use_cache=use_cache,
            min_remaining=min_remaining,
        )
        if prs_rest_warning:
            board_warning = _merge_board_warnings(board_warning, prs_rest_warning)

        now = cli_attr("_utc_now", _utc_now)()
        bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
        configured_reviewers = [
            str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
        ]
        ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
        shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
        dry_run = bool(cfg.get("dry_run", False))
        auto_merge = bool(cfg.get("auto_merge", False))
        settle_target = _resolve_settle_seconds(cfg)
        gate_receipt_map = cli_attr("_read_gate_receipt_map")(repo_root)
        verified_gate_shas = set(gate_receipt_map.keys())
        bot_pr_transitions = cli_attr("_read_bot_pr_transition_map")(repo_root)
        existing_ci_ids: set[str] = set()
        human_review_labels = normalized_human_review_labels(cfg)
        delivery_mode = str(cfg.get("delivery_mode") or "github_pr").strip().lower()
        review_surface = str(cfg.get("review_surface") or "github").strip().lower()
        wave_review_rows: list[dict[str, Any]] | None = None
        if delivery_mode == "wave_preview" and review_surface == "coordinator_ui":
            from coord_lib.wave_review_ledger import read_wave_review_rows

            wave_review_rows = read_wave_review_rows(repo_root)

        for pr in open_prs:
            enriched = cli_attr("_enrich_open_pr_node")(
                pr,
                repo_root=repo_root,
                repo_dir=repo_root,
                remote=remote,
                gh_cli=gh_cli,
                now=now,
                bot_logins=bot_logins,
                configured_reviewers=configured_reviewers,
                ignored_checks=ignored_checks,
                shared_patterns=shared_patterns,
                nit_nums=nit_nums,
                base_branch=base_branch,
                dry_run=dry_run,
                auto_merge=auto_merge,
                settle_target=settle_target,
                gate_receipt_map=gate_receipt_map,
                verified_gate_shas=verified_gate_shas,
                existing_ci_ids=existing_ci_ids,
                allow_ci_ingest=False,
                bot_pr_transitions=bot_pr_transitions,
                owner_login=owner_login,
                ci_required=_ci_required(cfg),
                trusted_logins=trusted_logins,
                human_review_labels=human_review_labels,
                delivery_mode=delivery_mode,
                review_surface=review_surface,
                backlog_source=backlog_source,
                wave_review_rows=wave_review_rows,
            )
            pr_num = int(enriched["number"])
            enriched_pr_by_num[pr_num] = enriched
            for num in enriched["related_issues"]:
                pr_related_map.setdefault(num, []).append(pr_num)
        in_flight_files, active_edit_files, settled_review_files = cli_attr(
            "_classify_open_pr_file_locks"
        )(list(enriched_pr_by_num.values()))

        issues: list[dict[str, Any]] = []
        issues_rest_warning: str | None = None
        issues_budget_state = _probe_graphql_budget_if_needed(
            repo_root,
            remote,
            gh_cli=gh_cli,
            min_remaining=min_remaining,
        )
        rest_issues_resolved = False
        rest_issues_partial: list[dict[str, Any]] | None = None
        try:
            rest_nodes, has_dep_summary = cli_attr("_fetch_open_issues_via_rest_with_meta")(
                remote, gh_cli=gh_cli
            )
            if has_dep_summary or not rest_nodes or issues_budget_state["active"]:
                issues = rest_nodes
                rest_issues_resolved = True
                if issues_budget_state["active"]:
                    issues_rest_warning = _format_graphql_fallback_warning(issues_budget_state)
                    board_warning = _merge_board_warnings(board_warning, issues_rest_warning)
            else:
                rest_issues_partial = rest_nodes
        except Exception:
            if issues_budget_state["active"]:
                raise

        if not rest_issues_resolved:
            try:
                cursor: str | None = None
                while True:
                    after = f', after:"{cursor}"' if cursor else ""
                    resp = cli_attr("gql", gql)(
                        f"query($o:String!,$r:String!){{ rateLimit{{limit remaining resetAt}}"
                        f" repository(owner:$o,name:$r){{"
                        f" issues(states:[OPEN],first:100{after},"
                        "orderBy:{field:CREATED_AT,direction:ASC}){"
                        " pageInfo{hasNextPage endCursor}"
                        " nodes{ id number title body milestone{title}"
                        " author{login} authorAssociation locked createdAt updatedAt"
                        " assignees(first:10){nodes{login}}"
                        " labels(first:20){nodes{name}}"
                        " parent{number title} blockedBy(first:20){nodes{number state}} } } } }",
                        gh_cli=gh_cli,
                        host=remote.host,
                        o=remote.owner,
                        r=remote.name,
                    )
                    _observe_graphql_rate_limit(
                        resp,
                        host=remote.host,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                    d = resp["data"]["repository"]["issues"]
                    issues.extend(d["nodes"])
                    if not d["pageInfo"]["hasNextPage"]:
                        break
                    cursor = d["pageInfo"]["endCursor"]
            except RuntimeError as exc:
                if not isinstance(exc, GraphQLRateLimitError) and not _is_graphql_rate_limit_error(
                    str(exc)
                ):
                    raise
                cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                issues = (
                    rest_issues_partial
                    if rest_issues_partial is not None
                    else cli_attr("_fetch_open_issues_via_rest")(remote, gh_cli=gh_cli)
                )
                issues_rest_warning = _format_graphql_fallback_warning(cd_state)
                board_warning = _merge_board_warnings(board_warning, issues_rest_warning)

        open_issue_nums = {i["number"] for i in issues}
        cache_issues_patch: dict[str, dict[str, Any]] = {}
        for iss in issues:
            num = iss["number"]
            native_open_blockers = {
                b["number"] for b in iss["blockedBy"]["nodes"] if b["state"] == "OPEN"
            }
            text_open_blockers = {
                b for b in extract_text_blockers(iss.get("body") or "") if b in open_issue_nums
            }
            dep_refs = [
                n
                for n in _extract_dependency_refs(f"{iss['title']}\n{iss.get('body') or ''}")
                if n != num
            ]
            parent = iss.get("parent")
            lbl_names = [lbl["name"] for lbl in iss["labels"]["nodes"]]
            url_str = f"{remote.web_base_url}/issues/{num}"
            normalized_issues.append(
                {
                    "number": num,
                    "title": iss["title"],
                    "body": iss.get("body") or "",
                    "author": iss.get("author"),
                    "authorAssociation": iss.get("authorAssociation") or "",
                    "locked": bool(iss.get("locked", False)),
                    "updatedAt": iss.get("updatedAt") or "",
                    "board_status": (board_by_num.get(num) or {}).get("status"),
                    "milestone": (iss.get("milestone") or {}).get("title"),
                    "epic": parent["number"] if parent else None,
                    "labels": lbl_names,
                    "assignees": [a["login"] for a in iss["assignees"]["nodes"]],
                    "open_blockers": sorted(native_open_blockers | text_open_blockers),
                    "url": url_str,
                }
            )
            cache_issues_patch[str(num)] = {
                "number": num,
                "title": iss["title"],
                "state": "OPEN",
                "labels": lbl_names,
                "url": url_str,
                "closedAt": "",
                "createdAt": iss.get("createdAt") or "",
                "native_open_blockers": sorted(native_open_blockers),
                "text_open_blockers": sorted(text_open_blockers),
                "depends_on_refs": dep_refs,
            }

        fallback_warn = _merge_board_warnings(prs_rest_warning, issues_rest_warning)
        update_gh_meta_cache(
            repo_root,
            issues=cache_issues_patch,
            open_prs=list(enriched_pr_by_num.values()),
            sync_ok=True,
            sync_warning=fallback_warn,
            clear_warning=fallback_warn is None,
        )

    tracked_repo_files = _list_tracked_repo_files(repo_root)
    tracked_repo_set = frozenset(tracked_repo_files)
    shared_code_surface = _infer_shared_code_surface(cfg, tracked_repo_files)
    raw_mentioned_by_num: dict[int, list[str]] = {
        iss["number"]: _extract_mentioned_files(
            f"{iss['title']}\n{iss.get('body') or ''}", tracked_repo_set
        )
        for iss in normalized_issues
    }
    known_repo_paths: set[str] = (
        set(in_flight_files.keys())
        | {p for plist in raw_mentioned_by_num.values() for p in plist}
        | set(tracked_repo_files)
    )

    classified: dict[str, Any] = {
        "repo_slug": remote.repo_slug,
        "web_base_url": remote.web_base_url,
        "backlog_source": backlog_source,
        "board_warning": board_warning,
        "dispatchable_ready": [],
        "soft_ready": [],
        "in_flight_pr": [],
        "blocked": [],
        "human_only": [],
        "teammate_lane": [],
        "epics_and_trackers": [],
        "in_flight_files": in_flight_files,
        "active_edit_files": active_edit_files,
        "settled_review_files": settled_review_files,
        "bundle_candidates": [],
    }

    for iss in normalized_issues:
        num = iss["number"]
        labels = iss["labels"]
        lower_labels = {str(lbl).strip().lower() for lbl in labels if str(lbl).strip()}
        assignees = iss["assignees"]
        assignee_set = set(assignees)
        open_blockers = iss["open_blockers"]
        unbuilt_blockers = [b for b in open_blockers if b not in pr_related_map]
        board_status = iss["board_status"]
        linked_prs = sorted(set(pr_related_map.get(num, [])))

        record: dict[str, Any] = {
            "number": num,
            "title": iss["title"],
            "board_status": board_status,
            "milestone": iss["milestone"],
            "epic": iss["epic"],
            "labels": labels,
            "assignees": assignees,
            "open_blockers": open_blockers,
            "linked_open_prs": linked_prs,
        }
        if iss.get("url"):
            record["url"] = iss["url"]

        is_teammate_owned = bool(
            teammate_logins
            and (assignee_set & teammate_logins)
            and (not owner_login or owner_login not in assignee_set)
        )
        full_text = f"{iss['title']}\n{iss.get('body') or ''}"

        def _populate_ready_fields(
            target: dict[str, Any], blockers_open: list[int], issue_num: int, text: str
        ) -> None:
            target["blocker_open_prs"] = sorted(
                {p for blk in blockers_open for p in pr_related_map.get(blk, [])}
            )
            target["mentioned_files"] = _canonicalize_mentioned_files(
                raw_mentioned_by_num.get(issue_num, []), known_repo_paths
            )
            target["mentioned_locked_files"] = find_edit_target_locked_files(text, in_flight_files)
            target["mentioned_active_edit_files"] = find_edit_target_locked_files(
                text, active_edit_files
            )
            target["mentioned_settled_review_files"] = find_edit_target_settled_files(
                text, settled_review_files
            )

        if (lower_labels & epic_labels) or num in nit_nums:
            classified["epics_and_trackers"].append(record)
        elif lower_labels & human_labels:
            classified["human_only"].append(record)
        elif is_teammate_owned:
            classified["teammate_lane"].append(record)
        elif linked_prs:
            classified["in_flight_pr"].append(record)
        elif ready_label_set and not (lower_labels & ready_label_set):
            # No ready label: not dispatched, not bundled, and not listed as blocked either.
            not_ready.append(record)
        elif (
            ready_label_set
            and (
                untrusted_entry := _evaluate_ready_issue_author_trust(
                    iss,
                    record,
                    remote=remote,
                    gh_cli=gh_cli,
                    ready_label_set=ready_label_set,
                    trusted_logins=trusted_logins,
                    viewer_resolver=viewer_resolver,
                )
            )
            is not None
        ):
            untrusted_author.append(untrusted_entry)
        elif board_status == "Blocked" and not open_blockers:
            classified["blocked"].append(record)
        elif not open_blockers:
            _populate_ready_fields(record, [], num, full_text)
            # mentioned_files lists every file the ticket names. code_overlap_files and
            # doc_overlap_files keep only the edit targets, and non_code_ticket records the
            # text-aware verdict so bundling does not have to re-read the ticket body.
            overlap_split = split_code_and_reference_files(
                record["mentioned_files"], cfg, text=full_text
            )
            record["code_overlap_files"] = overlap_split["code"]
            record["doc_overlap_files"] = overlap_split["docs"]
            record["non_code_ticket"] = _is_non_code_ticket(
                record,
                overlap_split,
                cfg=cfg,
                text=full_text,
                tracked_repo_files=tracked_repo_files,
                shared_surface=shared_code_surface,
            )
            record["depends_on_refs"] = [n for n in _extract_dependency_refs(full_text) if n != num]
            classified["dispatchable_ready"].append(record)
        elif not unbuilt_blockers:
            _populate_ready_fields(record, open_blockers, num, full_text)
            classified["soft_ready"].append(record)
        else:
            classified["blocked"].append(record)
            chain_rec = {**record, "body": iss.get("body") or ""}
            _populate_ready_fields(chain_rec, open_blockers, num, full_text)
            blocked_chain_recs.append(chain_rec)

    classified["bundle_candidates"] = _compute_bundle_candidates(
        classified["dispatchable_ready"],
        cfg=cfg,
        tracked_repo_files=tracked_repo_files,
        active_edit_files=active_edit_files,
        blocked_issues=blocked_chain_recs,
    )

    cli_attr("_compact_expired_runtime_records")(repo_root, cfg)

    # The new keys appear only when they have something to say, so that a project with the
    # setting empty gets the output it always got.
    if ready_labels:
        classified["ready_labels"] = ready_labels
        classified["not_ready"] = not_ready
        classified["untrusted_author"] = untrusted_author
        if not_ready:
            classified["not_ready_note"] = not_ready_note(len(not_ready), ready_labels)
    elif backlog_source == "github":
        # Setting empty: on a public repository any open issue can reach an agent. The code
        # host is asked once; no answer counts as public.
        warning = ready_labels_warning(cli_attr("repo_visibility", repo_visibility)(remote, gh_cli))
        if warning:
            classified["ready_labels_warning"] = warning
            print(f"WARNING (ready_labels): {warning}", file=sys.stderr)

    if args.json:
        print(json.dumps(classified, indent=2))
        return 0

    if board_warning:
        print(f"WARNING (board fallback): {board_warning}", file=sys.stderr)
    for bucket in (
        "dispatchable_ready",
        "soft_ready",
        "in_flight_pr",
        "blocked",
        "human_only",
        "teammate_lane",
    ):
        rows = classified[bucket]
        print(f"\n=== {bucket.upper()} ({len(rows)}) ===")
        for r in rows:
            blk = f" blockers={r['open_blockers']}" if r["open_blockers"] else ""
            prs_str = f" prs={r['linked_open_prs']}" if r["linked_open_prs"] else ""
            epic = f" E#{r['epic']}" if r["epic"] else ""
            who = f" @{','.join(r['assignees'])}" if r["assignees"] else ""
            area = ",".join(lbl for lbl in r["labels"] if lbl.startswith("area:"))
            status_col = r["board_status"] or "-"
            print(
                f"  #{r['number']:<4} [{status_col:<11}]{epic}{who}"
                f" ({area or '-'}): {r['title']}{blk}{prs_str}"
            )

    if not_ready:
        print(f"\n=== NOT_READY ({len(not_ready)}) ===")
        for r in not_ready:
            area = ",".join(lbl for lbl in r["labels"] if lbl.startswith("area:"))
            print(f"  #{r['number']:<4} ({area or '-'}): {r['title']}")
        print(f"  {classified['not_ready_note']}")

    if untrusted_author:
        print(f"\n=== UNTRUSTED_AUTHOR ({len(untrusted_author)}) ===")
        for r in untrusted_author:
            area = ",".join(lbl for lbl in r["labels"] if lbl.startswith("area:"))
            print(
                f"  #{r['number']:<4} [{r['reason']}] ({area or '-'}): "
                f"{r['title']} — {r['operator_action']}"
            )

    if classified["bundle_candidates"]:
        print(f"\n=== BUNDLE_CANDIDATES ({len(classified['bundle_candidates'])}) ===")
        for bc in classified["bundle_candidates"]:
            reason = f" [{bc['bundle_reason']}]" if bc.get("bundle_reason") else ""
            print(
                f"  [{bc['area']}] {bc['branch_slug']} ({bc['closes_clause']}){reason}"
                f" -> shared={bc['shared_files']}"
            )

    if active_edit_files:
        print(f"\n=== ACTIVE_EDIT_FILE_LOCKS ({len(active_edit_files)} files — hard lock) ===")
        for fpath, pr_nums in sorted(
            active_edit_files.items(), key=lambda kv: (-len(kv[1]), kv[0])
        ):
            tag = " [OVERLAP!]" if len(pr_nums) > 1 else ""
            print(f"  {fpath} -> PRs {pr_nums}{tag}")

    if settled_review_files:
        cnt = len(settled_review_files)
        print(f"\n=== SETTLED_REVIEW_FILES ({cnt} files — depth-1 pre-stage ok) ===")
        for fpath, info in sorted(settled_review_files.items()):
            print(f"  {fpath} -> PR #{info['pr']} ({info['head_branch']} @ {info['head_oid'][:7]})")
    return 0


def cmd_ticket(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    backlog_source = resolve_backlog_source(repo_root, cfg)
    issue_num = int(args.issue)
    set_state = getattr(args, "set_state", None)

    if backlog_source == "local":
        tickets = load_local_markdown_tickets(repo_root, cfg)
        match = next((t for t in tickets if t["number"] == issue_num), None)
        if match is None:
            print(f"Ticket #{issue_num} not found in local tickets directory.", file=sys.stderr)
            return 1
        if set_state:
            status_map = {
                "open": "ready-for-agent",
                "in-progress": "in-progress",
                "done": "done",
            }
            match = set_local_ticket_state(Path(match["path"]), status_map[set_state])
        payload = {"backlog_source": "local", **match}
    elif backlog_source == "command":
        if set_state:
            print(
                "Error: --set-state is not supported directly for read-only command adapters.",
                file=sys.stderr,
            )
            return 1
        tickets = load_command_tickets(repo_root, cfg)
        match = next((t for t in tickets if t["number"] == issue_num), None)
        if match is None:
            print(f"Ticket #{issue_num} not found in backlog_command output.", file=sys.stderr)
            return 1
        payload = {"backlog_source": "command", **match}
    else:
        if set_state == "done":
            cli_attr("run_gh_cli", run_gh_cli)(
                gh_cli,
                ["issue", "close", str(issue_num), "-R", remote.gh_repo_arg],
            )
        elif set_state == "open":
            cli_attr("run_gh_cli", run_gh_cli)(
                gh_cli,
                ["issue", "reopen", str(issue_num), "-R", remote.gh_repo_arg],
            )
        if set_state and project_id:
            status_label = {
                "open": "Ready",
                "in-progress": "In progress",
                "done": "Done",
            }[set_state]
            try:
                ns = argparse.Namespace(
                    repo=getattr(args, "repo", None),
                    repo_dir=str(repo_root),
                    config_file=getattr(args, "config_file", None),
                    sub_config_file=getattr(args, "sub_config_file", None),
                    project_id=project_id,
                    gh_cli=gh_cli,
                    issue=issue_num,
                    status=status_label,
                )
                cli_attr("cmd_set_status")(ns)
            except Exception:
                pass
        iss: dict[str, Any] | None = None
        rest_err: Exception | None = None
        used_rest_issue = False
        try:
            rest_iss = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues/{issue_num}",
                host=remote.host,
            )
            if isinstance(rest_iss, dict) and "pull_request" not in rest_iss:
                blocked_by_nodes = (
                    cli_attr("_fetch_rest_issue_blocked_by")(remote, issue_num, gh_cli=gh_cli)
                    if cli_attr("_rest_issue_has_open_blockers")(rest_iss)
                    else []
                )
                iss = cli_attr("_normalize_rest_issue_to_gql_node")(
                    rest_iss, remote, blocked_by_nodes=blocked_by_nodes
                )
                used_rest_issue = True
        except Exception as exc:
            rest_err = exc

        if iss is None and rest_err is not None:
            min_remaining = _resolve_graphql_min_remaining(cfg)
            budget_state = _probe_graphql_budget_if_needed(
                repo_root,
                remote,
                gh_cli=gh_cli,
                min_remaining=min_remaining,
            )
            if not budget_state["active"]:
                try:
                    resp = cli_attr("gql", gql)(
                        """
                        query($o:String!, $r:String!, $i:Int!) {
                          rateLimit { limit remaining resetAt }
                          repository(owner: $o, name: $r) {
                            issue(number: $i) {
                              number
                              title
                              body
                              state
                              url
                              author { login }
                              authorAssociation
                              locked
                              createdAt
                              updatedAt
                              milestone { title }
                              parent { number }
                              assignees(first: 10) { nodes { login } }
                              labels(first: 25) { nodes { name } }
                              blockedBy(first: 20) { nodes { number state } }
                              comments(first: 100) {
                                totalCount
                                pageInfo { hasNextPage endCursor }
                                nodes {
                                  author { login }
                                  authorAssociation
                                  createdAt
                                  body
                                }
                              }
                            }
                          }
                        }
                        """,
                        gh_cli=gh_cli,
                        host=remote.host,
                        o=remote.owner,
                        r=remote.name,
                        i=issue_num,
                    )
                    _observe_graphql_rate_limit(
                        resp,
                        host=remote.host,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                    iss = ((resp.get("data") or {}).get("repository") or {}).get("issue")
                except RuntimeError as exc:
                    if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                        str(exc)
                    ):
                        _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                    else:
                        raise
        if not iss:
            print(f"Ticket #{issue_num} not found in {remote.repo_slug}.", file=sys.stderr)
            return 1
        trusted_logins = configured_trusted_logins(cfg)
        viewer_resolver = _make_viewer_resolver(remote, gh_cli)
        comments_conn = iss.get("comments") if isinstance(iss.get("comments"), dict) else None
        raw_comments: list[dict[str, Any]] = []
        if used_rest_issue:
            total_comments = comments_conn.get("totalCount") if comments_conn is not None else None
            if total_comments is not None and int(total_comments) > 0:
                rest_comments, comments_ok = cli_attr("_rest_list_all_pages")(
                    gh_cli,
                    remote,
                    f"repos/{remote.owner}/{remote.name}/issues/{issue_num}/comments",
                )
                if comments_ok:
                    raw_comments = [cli_attr("_rest_comment_to_node")(c) for c in rest_comments]
                else:
                    gql_comments = _fetch_ticket_comments_gql(
                        remote,
                        issue_num,
                        repo_root=repo_root,
                        cfg=cfg,
                        gh_cli=gh_cli,
                    )
                    if gql_comments is None:
                        print(
                            f"Error: failed to read comments for #{issue_num}.",
                            file=sys.stderr,
                        )
                        return 1
                    raw_comments = gql_comments
        elif comments_conn is not None:
            gql_comments = _fetch_ticket_comments_gql(
                remote,
                issue_num,
                repo_root=repo_root,
                cfg=cfg,
                gh_cli=gh_cli,
                initial_conn=comments_conn,
            )
            if gql_comments is None:
                print(
                    f"Error: failed to read comments for issue #{issue_num} in {remote.repo_slug}.",
                    file=sys.stderr,
                )
                return 1
            raw_comments = gql_comments

        trusted_comments, untrusted_hidden = _filter_issue_comments(
            raw_comments,
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        )
        author_trusted = is_trusted_author(
            iss,
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        )
        locked = bool(iss.get("locked", False))
        if not author_trusted and not locked:
            print(
                f"WARNING: Issue #{issue_num} has an untrusted author and is unlocked; "
                "external post-labeling edits are possible. Lock the issue after vetting or "
                "clone into a maintainer-authored issue.",
                file=sys.stderr,
            )
        native_blk = {
            b["number"]
            for b in ((iss.get("blockedBy") or {}).get("nodes") or [])
            if b.get("state") == "OPEN"
        }
        text_blk = extract_text_blockers(iss.get("body") or "")
        payload = {
            "backlog_source": "github",
            "number": iss["number"],
            "title": iss["title"],
            "body": iss.get("body") or "",
            "state": iss.get("state") or "OPEN",
            "author_trusted": author_trusted,
            "locked": locked,
            "labels": [n["name"] for n in ((iss.get("labels") or {}).get("nodes") or [])],
            "assignees": [n["login"] for n in ((iss.get("assignees") or {}).get("nodes") or [])],
            "epic": (iss.get("parent") or {}).get("number"),
            "milestone": (iss.get("milestone") or {}).get("title"),
            "blocked_by": sorted((native_blk | text_blk) - {iss["number"]}),
            "comments": trusted_comments,
            "untrusted_comments_hidden": untrusted_hidden,
            "url": iss.get("url") or f"{remote.web_base_url}/issues/{iss['number']}",
        }

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"# #{payload['number']}: {payload['title']} [{payload['state']}]")
        if "author_trusted" in payload:
            print(f"Author trusted: {payload['author_trusted']} (locked: {payload['locked']})")
        if payload.get("labels"):
            print(f"Labels: {', '.join(payload['labels'])}")
        if payload.get("blocked_by"):
            print(f"Blocked by: {payload['blocked_by']}")
        if payload.get("url"):
            print(f"URL: {payload['url']}")
        print(f"\n{payload.get('body') or ''}".rstrip())
        if payload.get("untrusted_comments_hidden"):
            print(f"\nUntrusted comments hidden: {payload['untrusted_comments_hidden']}")
        if payload.get("comments"):
            print("\nComments:")
            for c in payload["comments"]:
                print(
                    f"- @{c['author']} [{c['author_association']}] ({c['created_at']}):\n"
                    f"  {c['body']}"
                )
    return 0


_TOP_LEVEL_FILE_EXTS: frozenset[str] = frozenset(
    "py mjs cjs js ts tsx jsx json toml yaml yml md sql sh go rs tf css html proto example "
    "contract".split()
)


_TRACKED_FILES_CACHE: dict[str, tuple[float, list[str]]] = {}
_TRACKED_FILES_LIMIT = 60000


def _list_tracked_repo_files(repo_root: Path | None) -> list[str]:
    """Return repo-relative paths tracked by git, or [] outside a git repository."""
    if repo_root is None:
        return []
    key = str(repo_root)
    try:
        stamp = (repo_root / ".git" / "index").stat().st_mtime
    except OSError:
        stamp = -1.0
    cached = _TRACKED_FILES_CACHE.get(key)
    if cached is not None and stamp >= 0 and cached[0] == stamp:
        return cached[1]
    try:
        proc = subprocess.run(
            ["git", "-C", key, "ls-files", "-z"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0:
        return []
    files = [p for p in proc.stdout.split("\0") if p][:_TRACKED_FILES_LIMIT]
    _TRACKED_FILES_CACHE[key] = (stamp, files)
    return files


def _normalize_prose_path_token(raw: str) -> str:
    """Drop `..` traversal tokens before prefix removal and strip leading `./` or `/` only."""
    cleaned = raw.strip()
    if ".." in cleaned.split("/") or ".." in cleaned.rstrip(",:;)").split("/"):
        return ""
    return _strip_dot_slash(cleaned, strip_leading_slash=True).rstrip(".,:;)")


def _extract_mentioned_files(
    text: str, known_repo_paths: set[str] | frozenset[str] | None = None
) -> list[str]:
    """Extract normalized repo-relative file paths mentioned in ticket title/body.

    `known_repo_paths` (tracked files) lets exact tokens such as `app.contract` or
    `Makefile` count even when their extension is not on the static list.
    """
    if not text:
        return []
    known = known_repo_paths or frozenset()
    cleaned = re.sub(r"(?:https?|file)://\S+", " ", text)
    found: set[str] = set()
    for raw in re.findall(r"[A-Za-z0-9_./-]+", cleaned):
        tok = _normalize_prose_path_token(raw)
        if not tok or tok.startswith("/") or ".." in tok.split("/") or "//" in tok:
            continue
        if tok in known:
            found.add(tok)
        elif "/" in tok:
            leaf = tok.rsplit("/", 1)[-1]
            if re.search(r"\.[A-Za-z][A-Za-z0-9]{0,7}$", leaf):
                found.add(tok)
        elif "." in tok:
            stem, ext = tok.rsplit(".", 1)
            if len(stem) >= 2 and ext.lower() in _TOP_LEVEL_FILE_EXTS:
                found.add(tok)
    return sorted(found)


# The backlog resolves every ready ticket against one shared path set, so the leaf-name
# index for that set is built once and reused.
_LEAF_INDEX_CACHE: list[tuple[set[str], dict[str, list[str]]]] = []


def _canonicalize_mentioned_files(raw_paths: list[str], known_paths: set[str]) -> list[str]:
    """Resolve unambiguous slash-suffix file references against full repo-relative paths."""
    if _LEAF_INDEX_CACHE and _LEAF_INDEX_CACHE[0][0] is known_paths:
        by_leaf = _LEAF_INDEX_CACHE[0][1]
    else:
        by_leaf = {}
        for kp in known_paths:
            by_leaf.setdefault(kp.rsplit("/", 1)[-1], []).append(kp)
        _LEAF_INDEX_CACHE[:] = [(known_paths, by_leaf)]
    out: set[str] = set()
    for p in raw_paths:
        if "/" in p:
            longer = [
                kp
                for kp in by_leaf.get(p.rsplit("/", 1)[-1], [])
                if kp != p and kp.endswith(f"/{p}")
            ]
            if len(longer) == 1:
                out.add(longer[0])
                continue
        out.add(p)
    return sorted(out)


def _find_mentioned_locked_files(
    text: str, in_flight_files: dict[str, list[int]]
) -> list[dict[str, Any]]:
    """Deterministically match repo-relative file tokens in issue text against in_flight_files."""
    if not text or not in_flight_files:
        return []
    raw_tokens = re.findall(r"[A-Za-z0-9_./-]+", text)
    exact_tokens: set[str] = set()
    slash_suffix_tokens: set[str] = set()
    dir_prefix_tokens: set[str] = set()
    for raw in raw_tokens:
        tok = _normalize_prose_path_token(raw)
        if not tok:
            continue
        exact_tokens.add(tok)
        if tok.endswith("/") and len(tok) >= 4:
            dir_prefix_tokens.add(tok)
        elif "/" in tok and len(tok) >= 5:
            slash_suffix_tokens.add(tok)

    matched: list[dict[str, Any]] = []
    for locked_path in sorted(in_flight_files):
        if (
            locked_path in exact_tokens
            or any(locked_path.endswith(f"/{st}") for st in slash_suffix_tokens)
            or any(locked_path.startswith(dp) for dp in dir_prefix_tokens)
        ):
            matched.append({"path": locked_path, "prs": sorted(set(in_flight_files[locked_path]))})
    return matched


def _find_mentioned_settled_files(
    text: str, settled_review_files: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    """Match repo-relative file tokens in issue text against settled_review_files."""
    if not text or not settled_review_files:
        return []
    as_pr_list = {p: [int(info["pr"])] for p, info in settled_review_files.items()}
    hits = _find_mentioned_locked_files(text, as_pr_list)
    return [{"path": h["path"], **settled_review_files[h["path"]]} for h in hits]


# Files that tickets link to as instructions or background, not as edit targets.
_REFERENCE_DOC_BASENAMES: frozenset[str] = frozenset(
    {
        "agents.md",
        "claude.md",
        "gemini.md",
        "glossary.md",
        "readme.md",
        "contributing.md",
        "code_of_conduct.md",
        "security.md",
        "changelog.md",
    }
)
_MANIFEST_BASENAMES: frozenset[str] = frozenset(
    {
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "pyproject.toml",
        "uv.lock",
        "poetry.lock",
        "cargo.toml",
        "cargo.lock",
        "go.mod",
        "go.sum",
        "tsconfig.json",
        "makefile",
    }
)
_SOURCE_FILE_EXTS: frozenset[str] = frozenset(
    "py mjs cjs js ts tsx jsx go rs sql css html proto contract java kt swift rb php c cc cpp "
    "h cs vue svelte".split()
)
_NON_CODE_TICKET_LABEL_RE = re.compile(
    r"(?:^|[^a-z])(?:spike|research|documentation|docs?)(?:$|[^a-z])", re.IGNORECASE
)
_INVOKED_SCRIPT_RE = re.compile(
    r"(?:\b(?:node|deno|bun|tsx|npx|python3?|bash|sh|uv\s+run)\s+(?:\./)?|(?<![\w/])\./)"
    r"([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})"
)
_DEPENDS_ON_REF_RE = re.compile(
    r"(?:depends\s+on|blocked\s+(?:by|on)|requires|after|builds\s+on|follow[- ]?up\s+to|"
    r"prerequisite(?:s)?\s*:?)\s+((?:#\d+(?:\s*(?:,|and|\+|/)\s*)?)+)",
    re.IGNORECASE,
)
MAX_INFERRED_SHARED_FILES = 8


def _extract_invoked_script_files(text: str) -> list[str]:
    """Files a ticket runs as a command (`node exact.mjs test`); tools, not edit targets."""
    out: set[str] = set()
    for m in _INVOKED_SCRIPT_RE.finditer(text or ""):
        raw = m.group(1)
        if ".." in raw.split("/"):
            continue
        norm = _strip_dot_slash(raw, strip_leading_slash=True)
        if norm:
            out.add(norm)
    return sorted(out)


def _extract_dependency_refs(text: str) -> list[int]:
    nums: set[int] = set()
    for m in _DEPENDS_ON_REF_RE.finditer(text or ""):
        nums.update(int(x) for x in re.findall(r"#(\d+)", m.group(1)))
    return sorted(nums)


def _classify_overlap_file(
    path: str,
    cfg: dict[str, Any] | None = None,
    *,
    invoked: set[str] | frozenset[str] = frozenset(),
) -> str:
    """Return 'code', 'docs' (a documentation edit target), or 'reference' (ignored)."""
    conf = cfg or {}
    norm = _strip_dot_slash(path, strip_leading_slash=True)
    base = norm.rsplit("/", 1)[-1].lower()
    if base in _REFERENCE_DOC_BASENAMES or base.startswith("license"):
        return "reference"
    if norm in invoked or matches_any_pattern(
        norm, _config_str_list(conf, "bundle_reference_globs")
    ):
        return "reference"
    if is_effective_sensitive_path(norm, conf):
        return "code"
    if norm.startswith(".agents/"):
        return "reference"
    fast_track = _config_str_list(conf, "fast_track_globs") or list(
        DEFAULT_CONFIG.get("fast_track_globs") or []
    )
    if norm.startswith("docs/") or base.endswith((".md", ".mdx", ".rst")):
        return "docs"
    if matches_any_pattern(norm, fast_track):
        return "docs"
    return "code"


def _config_str_list(cfg: dict[str, Any], key: str) -> list[str]:
    raw = cfg.get(key)
    return [str(x) for x in raw] if isinstance(raw, list) else []


_READ_ONLY_VERB_RE = re.compile(
    r"^(?:please\s+)?(?:read|see(?:\s+also)?|consult|refer(?:ring)?\s+to|cf\.)\s", re.IGNORECASE
)
_READ_ONLY_LABEL_RE = re.compile(
    r"^(?:background|references?|(?:further|related|required)\s+reading|see\s+also)\s*:",
    re.IGNORECASE,
)
_READ_FIRST_RE = re.compile(r"\b(?:first|before)\b", re.IGNORECASE)
_PATH_LIKE_RE = re.compile(r"`|[A-Za-z0-9_-]+/[A-Za-z0-9_.-]|\.[A-Za-z]{1,8}\b")


def _is_read_only_sentence(sentence: str) -> bool:
    """True for a reading directive: "Read `x.md` first.", "See docs/y.md", "References: ..."."""
    clean = sentence.strip().lstrip("*_").strip()
    if _READ_ONLY_LABEL_RE.match(clean):
        return True
    if not _READ_ONLY_VERB_RE.match(clean) or not _PATH_LIKE_RE.search(clean):
        return False
    # "Read" needs "first" or "before" so a feature named "Read receipts" is left alone.
    return not clean.lower().startswith(("read", "please read")) or bool(
        _READ_FIRST_RE.search(clean)
    )


_READ_ONLY_HEADING_RE = re.compile(
    r"^#{1,6}\s*(?:background|references?|further\s+reading|related\s+reading|"
    r"required\s+reading|reading|see\s+also)\b",
    re.IGNORECASE,
)
_READ_ONLY_PAREN_RE = re.compile(r"\((?:see|cf\.?|refer\s+to|ref\.?)\b[^()\n]*\)", re.IGNORECASE)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z`*\[#-])")
_LINE_LEAD_RE = re.compile(r"^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s*)?(?:\*\*|__)?\s*")
_DOC_EDIT_VERB_RE = re.compile(
    r"\b(?:add(?:s|ed|ing)?|updat(?:e|es|ed|ing)|extend(?:s|ed|ing)?|edit(?:s|ed|ing)?|"
    r"writ(?:e|es|ing)|document(?:s|ed|ing)?|amend(?:s|ed|ing)?|revis(?:e|es|ed|ing)|"
    r"rewrit(?:e|es|ing)|chang(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|creat(?:e|es|ed|ing)|"
    r"append(?:s|ed|ing)?|fix(?:es|ed|ing)?|remov(?:e|es|ed|ing)|renam(?:e|es|ed|ing)|"
    r"gains?|record(?:s|ed|ing)?)\b",
    re.IGNORECASE,
)


def _strip_invocations(text: str) -> str:
    """Drop command invocations such as `bun exact.mjs verify`, with their backticks."""

    def drop_span(match: re.Match[str]) -> str:
        return " " if _INVOKED_SCRIPT_RE.search(match.group(0)) else match.group(0)

    without_spans = re.sub(r"`[^`\n]*`", drop_span, text)
    return _INVOKED_SCRIPT_RE.sub(" ", without_spans)


def edit_intent_text(text: str) -> str:
    """Return ticket text with read-only reading directives and command invocations removed.

    What is left is the text that can name an edit target. A file that is cited in a
    "Read ... first" footer and also named in the body of the ticket stays, because only the
    read-only span is removed, not every mention of the file.
    """
    if not text:
        return ""

    # Parentheses that hold a command are a doc hint, e.g. (`bun tool.mjs docs x`; `docs/y.md`).
    def drop_command_paren(match: re.Match[str]) -> str:
        return " " if _INVOKED_SCRIPT_RE.search(match.group(0)) else match.group(0)

    cleaned = re.sub(r"\([^()\n]*\)", drop_command_paren, text)
    cleaned = _READ_ONLY_PAREN_RE.sub(" ", cleaned)

    kept_lines: list[str] = []
    in_read_only_section = False
    for line_idx, line in enumerate(cleaned.split("\n")):
        stripped = line.strip()
        if line_idx == 0:
            # The first line is the title: the subject of the ticket, never a reading list.
            kept_lines.append(line)
            continue
        if stripped.startswith("#"):
            in_read_only_section = bool(_READ_ONLY_HEADING_RE.match(stripped))
            if in_read_only_section:
                continue
        if in_read_only_section:
            continue
        lead = _LINE_LEAD_RE.match(line)
        prefix = lead.group(0) if lead else ""
        body = line[len(prefix) :]
        kept = [
            sentence
            for sentence in _SENTENCE_SPLIT_RE.split(body)
            if not _is_read_only_sentence(sentence)
        ]
        kept_lines.append(prefix + " ".join(kept))
    return _strip_invocations("\n".join(kept_lines))


def _path_tokens(text: str) -> set[str]:
    out: set[str] = set()
    for raw in re.findall(r"[A-Za-z0-9_./-]+", text or ""):
        tok = _normalize_prose_path_token(raw)
        if tok:
            out.add(tok)
    return out


def _path_named_in(path: str, tokens: set[str]) -> bool:
    if path in tokens:
        return True
    return any("/" in tok and path.endswith(f"/{tok}") for tok in tokens)


def _reference_docs_with_edit_intent(edit_text: str) -> set[str]:
    """Instruction and glossary files (lowercase basenames) that the ticket means to edit.

    A bare mention such as "follow AGENTS.md" is not an edit. The file counts when it is in
    the title, or follows an edit verb in the same sentence ("Add Session Fork to GLOSSARY.md").
    """
    found: set[str] = set()
    lines = (edit_text or "").split("\n")
    for idx, line in enumerate(lines):
        for sentence in _SENTENCE_SPLIT_RE.split(line):
            for tok in _path_tokens(sentence):
                base = tok.rsplit("/", 1)[-1].lower()
                if base not in _REFERENCE_DOC_BASENAMES:
                    continue
                before = sentence[: sentence.find(tok)]
                if idx == 0 or _DOC_EDIT_VERB_RE.search(before):
                    found.add(base)
    return found


def find_edit_target_locked_files(
    text: str, in_flight_files: dict[str, list[int]]
) -> list[dict[str, Any]]:
    """Match files a ticket means to edit against files locked by open PRs.

    Reading directives ("Read `docs/x.md` first") and command invocations are ignored, so
    an open docs PR does not lock every ticket that links to that doc as background.
    """
    if not text or not in_flight_files:
        return []
    intent = edit_intent_text(text)
    edited_reference_docs = _reference_docs_with_edit_intent(intent)
    hits = _find_mentioned_locked_files(intent, in_flight_files)
    return [
        h
        for h in hits
        if h["path"].rsplit("/", 1)[-1].lower() not in _REFERENCE_DOC_BASENAMES
        or h["path"].rsplit("/", 1)[-1].lower() in edited_reference_docs
    ]


def find_edit_target_settled_files(
    text: str, settled_review_files: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    if not text or not settled_review_files:
        return []
    as_pr_list = {p: [int(info["pr"])] for p, info in settled_review_files.items()}
    hits = find_edit_target_locked_files(text, as_pr_list)
    return [{"path": h["path"], **settled_review_files[h["path"]]} for h in hits]


def split_code_and_reference_files(
    files: list[str],
    cfg: dict[str, Any] | None = None,
    *,
    text: str = "",
) -> dict[str, list[str]]:
    """Split mentioned files into code/test edit targets, docs targets, and reference links.

    With the ticket `text`, a file named only in a reading directive or a command invocation
    is a reference, and an instruction or glossary file the ticket means to edit is a docs
    target. Without text the split falls back to file names alone.
    """
    out: dict[str, list[str]] = {"code": [], "docs": [], "reference": []}
    if not text:
        for path in files:
            out[_classify_overlap_file(path, cfg)].append(path)
        return out
    intent = edit_intent_text(text)
    intent_tokens = _path_tokens(intent)
    edited_reference_docs = _reference_docs_with_edit_intent(intent)
    for path in files:
        base = path.rsplit("/", 1)[-1].lower()
        if base in _REFERENCE_DOC_BASENAMES:
            out["docs" if base in edited_reference_docs else "reference"].append(path)
        elif not _path_named_in(path, intent_tokens):
            out["reference"].append(path)
        else:
            out[_classify_overlap_file(path, cfg)].append(path)
    return out


_NON_CODE_TITLE_RE = re.compile(
    r"^\s*(?:spike|research(?:\s+note)?|docs?|documentation)\s*[:\u2013\u2014-]", re.IGNORECASE
)
_NON_CODE_PROSE_RE = re.compile(
    r"no\s+production\s+code|the\s+note\s+is\s+the\s+deliverable|\bdocs?[- ]only\b|"
    r"\bdocumentation[- ]only\b",
    re.IGNORECASE,
)
_CODE_VERIFICATION_RE = re.compile(r"\bverif(?:y|ies|ied)\b|\btests?\b|\btype-?checks?\b", re.I)
_DOC_DELIVERABLE_RE = re.compile(
    r"\b(?:update|add|extend|write|document|revise|amend|create)\b[^.\n]{0,120}"
    r"\.(?:md|mdx|rst)\b|`docs/[^`\n]*`\s+gains\b",
    re.IGNORECASE,
)
_DOC_CREATE_VERB_RE = re.compile(r"\b(?:create|add|write|new|draft|start)\b", re.IGNORECASE)


def _is_non_code_ticket(
    rec: dict[str, Any],
    split: dict[str, list[str]],
    *,
    cfg: dict[str, Any] | None = None,
    text: str = "",
    tracked_repo_files: list[str] | None = None,
    shared_surface: list[str] | None = None,
) -> bool:
    """Spikes, research, and docs-only tickets stay out of code bundles."""
    if any(
        is_effective_sensitive_path(path, cfg)
        for path in (*(split.get("code") or ()), *(split.get("docs") or ()))
    ):
        return False
    for lbl in rec.get("labels") or []:
        if _NON_CODE_TICKET_LABEL_RE.search(str(lbl)):
            return True
    if _NON_CODE_TITLE_RE.match(str(rec.get("title") or "")):
        return True
    if text and _NON_CODE_PROSE_RE.search(text):
        return True
    if split["code"] or not split["docs"]:
        return False

    docs = list(split["docs"])
    if tracked_repo_files:
        # A doc path that is not in the repo is an outside reference (a framework recipe,
        # for example) unless the ticket says to create it.
        tracked = set(tracked_repo_files)
        intent = edit_intent_text(text) if text else ""

        def says_to_create(path: str) -> bool:
            for sentence in _SENTENCE_SPLIT_RE.split(intent.replace("\n", " \n ")):
                pos = sentence.find(path)
                if pos >= 0 and _DOC_CREATE_VERB_RE.search(sentence[:pos]):
                    return True
            return False

        docs = [d for d in docs if d in tracked or says_to_create(d)]
        if not docs:
            return False
    if (
        shared_surface
        and text
        and _CODE_VERIFICATION_RE.search(text)
        and not _DOC_DELIVERABLE_RE.search(edit_intent_text(text))
    ):
        # A compact app whose ticket asks for a verified build and names no doc to write is
        # a code slice that happens to cite docs.
        return False
    return True


def _infer_shared_code_surface(
    cfg: dict[str, Any] | None, tracked_repo_files: list[str] | None
) -> list[str]:
    """Core code files that every feature slice in a compact app is expected to touch.

    Uses the concrete (non-wildcard) entries of `shared_contract_patterns` that are code
    files, or, failing that, every source file of a repo that has at most eight of them.
    """
    conf = cfg or {}
    tracked = list(tracked_repo_files or [])
    tracked_set = set(tracked)
    test_globs = _config_str_list(conf, "test_file_globs") or list(
        DEFAULT_CONFIG.get("test_file_globs") or []
    )

    def is_core_code(path: str) -> bool:
        norm = _strip_dot_slash(path, strip_leading_slash=True)
        base = norm.rsplit("/", 1)[-1].lower()
        if base in _MANIFEST_BASENAMES or base.startswith(".") or norm.startswith(".agents/"):
            return False
        if _classify_overlap_file(path, conf) != "code":
            return False
        return not matches_any_pattern(path, test_globs)

    surface: list[str] = []
    for pat in _config_str_list(conf, "shared_contract_patterns"):
        if any(ch in pat for ch in "*?["):
            continue
        norm = _strip_dot_slash(pat, strip_leading_slash=True)
        if norm and is_core_code(norm) and (not tracked_set or norm in tracked_set):
            surface.append(norm)
    if surface:
        return sorted(set(surface))[:MAX_INFERRED_SHARED_FILES]

    sources = [
        p
        for p in tracked
        if "." in p.rsplit("/", 1)[-1]
        and p.rsplit(".", 1)[-1].lower() in _SOURCE_FILE_EXTS
        and is_core_code(p)
    ]
    if 0 < len(sources) <= MAX_INFERRED_SHARED_FILES:
        return sorted(sources)
    return []


def _bundle_group_keys(rec: dict[str, Any]) -> list[str]:
    areas = sorted(str(lbl) for lbl in (rec.get("labels") or []) if str(lbl).startswith("area:"))
    if areas:
        return areas
    epic = rec.get("epic")
    if isinstance(epic, int) and epic > 0:
        return [f"epic:#{epic}"]
    milestone = str(rec.get("milestone") or "").strip()
    if milestone:
        return [f"milestone:{milestone}"]
    return ["shared-app"]


def _extract_dep_chain_chunks(
    pool: set[int], deps: dict[int, set[int]], hard_blockers: dict[int, set[int]]
) -> list[list[list[int]]]:
    """Return base-first 2-3 ticket chunks grouped per dependency component in `pool`."""
    while len(nxt := {n for n in pool if hard_blockers[n] <= pool}) < len(pool):
        pool = nxt
    if len(pool) < 2:
        return []
    children: dict[int, set[int]] = {n: set() for n in pool}
    for v in pool:
        for u in deps[v] & pool:
            children[u].add(v)
    components: list[list[list[int]]] = []
    visited: set[int] = set()
    for root in sorted(pool):
        if root in visited or not (children[root] or (deps[root] & pool)):
            continue
        comp: set[int] = set()
        cq = [root]
        visited.add(root)
        while cq:
            cur = cq.pop(0)
            comp.add(cur)
            for nb in sorted(((children[cur] | deps[cur]) & pool) - visited):
                visited.add(nb)
                cq.append(nb)
        if len(comp) < 2:
            continue
        indeg = {n: len(deps[n] & comp) for n in comp}
        avail = sorted(n for n, d in indeg.items() if d == 0)
        ordered: list[int] = []
        while avail:
            pick = next((n for n in avail if ordered and ordered[-1] in deps[n]), avail[0])
            avail.remove(pick)
            ordered.append(pick)
            for nxt_n in children[pick] & comp:
                indeg[nxt_n] -= 1
                if indeg[nxt_n] == 0:
                    avail.append(nxt_n)
            avail.sort()
        comp_chunks: list[list[int]] = []
        idx = 0
        while len(ordered) - idx >= 2:
            k = 2 if (len(ordered) - idx) in {2, 4} else 3
            chunk = ordered[idx : idx + k]
            idx += k
            if any(u in deps[v] for i, u in enumerate(chunk) for v in chunk[i + 1 :]):
                comp_chunks.append(chunk)
        if comp_chunks:
            components.append(comp_chunks)
    return components


def _compute_bundle_candidates(
    dispatchable_ready: list[dict[str, Any]],
    *,
    cfg: dict[str, Any] | None = None,
    tracked_repo_files: list[str] | None = None,
    active_edit_files: dict[str, list[int]] | None = None,
    blocked_issues: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Group 2-3 ready code tickets that overlap on files or form a dependency chain."""
    shared_surface = _infer_shared_code_surface(cfg, tracked_repo_files)
    human_cfg = cfg if cfg and "human_only_labels" in cfg else DEFAULT_CONFIG
    human_labels = set(normalized_label_names(human_cfg, "human_only_labels"))
    file_sets: dict[int, set[str]] = {}
    inferred_nums: set[int] = set()
    item_by_num: dict[int, dict[str, Any]] = {}
    depends: dict[int, set[int]] = {}
    hard_blockers: dict[int, set[int]] = {}
    phase1_nums: set[int] = set()
    by_key: dict[str, list[int]] = {}

    for is_blocked, recs in ((False, dispatchable_ready), (True, blocked_issues or ())):
        for rec in recs:
            num = int(rec["number"])
            lbls = {
                str(lbl).strip().lower() for lbl in (rec.get("labels") or []) if str(lbl).strip()
            }
            if num in item_by_num or (lbls & human_labels):
                continue
            raw_files = [str(f) for f in (rec.get("mentioned_files") or [])]
            body = str(rec.get("body") or "")
            rec_text = f"{rec.get('title') or ''}\n{body}" if body else ""
            split = split_code_and_reference_files(raw_files, cfg, text=rec_text)
            if isinstance(rec.get("code_overlap_files"), list):
                split["code"] = [str(f) for f in rec["code_overlap_files"]]
            if isinstance(rec.get("doc_overlap_files"), list):
                split["docs"] = [str(f) for f in rec["doc_overlap_files"]]
            non_code = (
                rec["non_code_ticket"]
                if isinstance(rec.get("non_code_ticket"), bool)
                else _is_non_code_ticket(
                    rec,
                    split,
                    cfg=cfg,
                    text=rec_text,
                    tracked_repo_files=tracked_repo_files,
                    shared_surface=shared_surface,
                )
            )
            if non_code:
                continue
            code_files = set(split["code"])
            if not code_files and shared_surface:
                code_files = set(shared_surface)
                if not is_blocked:
                    inferred_nums.add(num)
            hb = {
                int(n)
                for n in (rec.get("open_blockers") or [])
                if isinstance(n, int) or str(n).isdigit()
            }
            if is_blocked and not hb:
                continue
            raw_deps = [*(rec.get("open_blockers") or []), *(rec.get("depends_on_refs") or [])]
            if rec_text and not rec.get("depends_on_refs"):
                raw_deps.extend(_extract_dependency_refs(rec_text))
            deps = {
                int(n)
                for n in raw_deps
                if (isinstance(n, int) or str(n).isdigit()) and int(n) != num
            }
            file_sets[num], item_by_num[num], depends[num], hard_blockers[num] = (
                code_files,
                rec,
                deps,
                hb,
            )
            if not is_blocked and code_files:
                phase1_nums.add(num)
            for key in _bundle_group_keys(rec):
                by_key.setdefault(key, []).append(num)

    def related(a: int, b: int) -> bool:
        return b in depends.get(a, set()) or a in depends.get(b, set())

    seen_issue_tuples: set[tuple[int, ...]] = set()
    bundled_nums: set[int] = set()
    candidates: list[dict[str, Any]] = []
    overlap_group = 0

    def _emit(
        area: str,
        members: list[int],
        grp_id: int,
        inf: list[int] | None = None,
        reason: str | None = None,
    ) -> None:
        all_files = sorted(set().union(*(file_sets[g] for g in members)))
        shared_files = sorted(
            f for f in all_files if sum(1 for g in members if f in file_sets[g]) >= 2
        )
        active_overlaps = sorted(
            {
                m["path"]
                for g in members
                for m in (item_by_num[g].get("mentioned_active_edit_files") or [])
            }
            | (set(all_files) & set(active_edit_files or {}))
        )
        inf_list = inf or []
        entry: dict[str, Any] = {
            "area": area,
            "issues": members,
            "shared_files": shared_files,
            "all_mentioned_files": all_files,
            "active_edit_overlaps": active_overlaps,
            "branch_slug": "dev-" + "-".join(str(g) for g in members),
            "closes_clause": ", ".join(f"Closes #{g}" for g in members),
            "overlap_source": "shared_contract" if inf_list else "explicit",
            "inferred_shared_files": list(shared_surface) if inf_list else [],
            "inferred_issues": inf_list,
            "overlap_group": grp_id,
        }
        if reason:
            entry["bundle_reason"] = reason
        candidates.append(entry)

    for area in sorted(by_key):
        nums = sorted({n for n in by_key[area] if n in phase1_nums})
        if len(nums) < 2:
            continue
        visited: set[int] = set()
        for root_num in nums:
            if root_num in visited:
                continue
            comp: list[int] = []
            queue = [root_num]
            visited.add(root_num)
            while queue:
                cur = queue.pop(0)
                comp.append(cur)
                for other in nums:
                    if other not in visited and (file_sets[cur] & file_sets[other]):
                        visited.add(other)
                        queue.append(other)
            if len(comp) < 2:
                continue
            overlap_group += 1
            remaining = sorted(comp)
            while len(remaining) >= 2:
                target_k = 2 if len(remaining) in {2, 4} else 3
                group = [remaining[0]]
                while len(group) < target_k:
                    group_files = set().union(*(file_sets[g] for g in group))
                    best_num: int | None = None
                    best_overlap = 0
                    for cand_num in remaining:
                        if cand_num in group or any(related(cand_num, g) for g in group):
                            continue
                        ov = len(group_files & file_sets[cand_num])
                        if ov > best_overlap:
                            best_overlap = ov
                            best_num = cand_num
                    if best_num is None:
                        break
                    group.append(best_num)
                for g in group:
                    remaining.remove(g)
                if len(group) < 2:
                    continue
                sorted_group = tuple(sorted(group))
                if sorted_group in seen_issue_tuples:
                    continue
                seen_issue_tuples.add(sorted_group)
                bundled_nums.update(sorted_group)
                _emit(
                    area,
                    list(sorted_group),
                    overlap_group,
                    [g for g in sorted_group if g in inferred_nums],
                )

    for area in sorted(by_key):
        pool = {n for n in by_key[area] if n not in bundled_nums}
        for comp_chunks in _extract_dep_chain_chunks(pool, depends, hard_blockers):
            fresh = [
                c
                for c in comp_chunks
                if tuple(c) not in seen_issue_tuples and not (set(c) & bundled_nums)
            ]
            if not fresh:
                continue
            overlap_group += 1
            for chunk in fresh:
                seen_issue_tuples.add(tuple(chunk))
                bundled_nums.update(chunk)
                _emit(area, chunk, overlap_group, reason="dependency_chain")

    candidates.sort(key=lambda c: (c["issues"][0], c["area"]))
    return candidates


def inspect_main_relation(
    repo_dir: Path,
    head_oid: str,
    changed_files: list[str],
    changed_files_truncated: bool,
    *,
    base_branch: str = "main",
    shared_patterns: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Compute base-branch relation, overlaps, and whether a scratch trial merge is needed."""
    info: dict[str, Any] = {
        "contains_origin_main": None,
        "merge_base_oid": None,
        "main_advanced_files": [],
        "overlapping_files_with_main": [],
        "shared_contract_advanced_on_main": [],
        "needs_trial_merge_gate": True,
    }
    if not head_oid or not repo_dir.exists():
        return info
    has_commit = subprocess.run(
        ["git", "-C", str(repo_dir), "cat-file", "-e", f"{head_oid}^{{commit}}"],
        capture_output=True,
    )
    if has_commit.returncode != 0:
        return info
    base_ref = f"origin/{base_branch}"
    anc = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", base_ref, head_oid],
        capture_output=True,
    )
    contains_main = anc.returncode == 0
    info["contains_origin_main"] = contains_main
    if contains_main:
        info["needs_trial_merge_gate"] = False
        return info

    mb = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", base_ref, head_oid],
        capture_output=True,
        text=True,
    )
    if mb.returncode != 0 or not mb.stdout.strip():
        return info
    mb_oid = mb.stdout.strip()
    info["merge_base_oid"] = mb_oid[:7]

    diff_res = subprocess.run(
        ["git", "-C", str(repo_dir), "diff", "--name-only", f"{mb_oid}..{base_ref}"],
        capture_output=True,
        text=True,
    )
    if diff_res.returncode != 0:
        return info
    main_adv = sorted({ln.strip() for ln in diff_res.stdout.splitlines() if ln.strip()})
    overlaps = sorted(set(changed_files) & set(main_adv))
    shared_hit = sorted(p for p in main_adv if matches_any_pattern(p, shared_patterns))
    info["main_advanced_files"] = main_adv
    info["overlapping_files_with_main"] = overlaps
    info["shared_contract_advanced_on_main"] = shared_hit
    info["needs_trial_merge_gate"] = bool(changed_files_truncated or overlaps or shared_hit)
    return info


_MERGE_CHECK_MIN_GIT = (2, 38)
_GIT_VERSION_CACHE: list[tuple[int, ...] | None] = []
_OLD_GIT_NOTICE_SHOWN: set[str] = set()


def _git_version() -> tuple[int, ...] | None:
    """The installed git version as a tuple of numbers, or None when it cannot be read."""
    if not _GIT_VERSION_CACHE:
        version: tuple[int, ...] | None = None
        try:
            proc = subprocess.run(["git", "--version"], capture_output=True, text=True)
            found = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", proc.stdout or "")
            if proc.returncode == 0 and found:
                version = tuple(int(part) for part in found.groups() if part is not None)
        except OSError:
            version = None
        _GIT_VERSION_CACHE.append(version)
    return _GIT_VERSION_CACHE[0]


def _git_too_old_for_merge_check() -> bool:
    """True, with one warning per run, when git cannot do the automatic-merge comparison."""
    version = cli_attr("_git_version", _git_version)()
    if version is None or version[:2] >= _MERGE_CHECK_MIN_GIT:
        return False
    shown = ".".join(str(part) for part in version)
    if shown not in _OLD_GIT_NOTICE_SHOWN:
        _OLD_GIT_NOTICE_SHOWN.add(shown)
        print(
            f"warning: git {shown} is too old for the merge check, which needs git 2.38 or "
            "newer. Until git is upgraded, every merge of the base branch into a pull "
            "request needs a new adversarial review.",
            file=sys.stderr,
        )
    return True


def is_pure_main_merge_since_adv_lgtm(
    repo_dir: Path,
    last_adv_short_oid: str | None,
    head_oid: str,
    changed_files: list[str],
    *,
    base_branch: str = "main",
) -> bool:
    """Return True if commits after last_adv_short_oid only merge origin/<base> forward.

    Every commit made since the review must either come from the base branch or be a merge
    commit that is exactly what git produces by itself for its two parents. A hand edit in
    the merge commit is new code that nobody reviewed. So is a conflict that a person
    settled, including by taking one side whole: that choice can drop a change the base
    branch made. Both need a new review. `changed_files` is kept for callers; it no longer
    widens what a merge commit may change. Needs `git merge-tree --write-tree` (git 2.38);
    with an older git the answer is False and one warning is printed.
    """
    if not last_adv_short_oid or not repo_dir.exists():
        return False
    rev = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{last_adv_short_oid}^{{commit}}"],
        capture_output=True,
        text=True,
    )
    if rev.returncode != 0 or not rev.stdout.strip():
        return False
    adv_oid = rev.stdout.strip()
    if adv_oid == head_oid:
        return True
    is_anc = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", adv_oid, head_oid],
        capture_output=True,
    )
    if is_anc.returncode != 0:
        return False
    base_ref = f"origin/{base_branch}"
    non_merges = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "rev-list",
            "--no-merges",
            f"{adv_oid}..{head_oid}",
            f"^{base_ref}",
        ],
        capture_output=True,
        text=True,
    )
    if non_merges.returncode != 0 or non_merges.stdout.strip():
        return False
    merges = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "rev-list",
            "--merges",
            "--parents",
            f"{adv_oid}..{head_oid}",
            f"^{base_ref}",
        ],
        capture_output=True,
        text=True,
    )
    merge_rows = [ln.split() for ln in merges.stdout.splitlines() if ln.strip()]
    if merges.returncode != 0 or not merge_rows:
        return False
    if _git_too_old_for_merge_check():
        return False
    for row in merge_rows:
        if len(row) != 3:
            return False  # a merge of more than two parents is never judged pure
        m_oid, parent_one, parent_two = row
        auto = subprocess.run(
            ["git", "-C", str(repo_dir), "merge-tree", "--write-tree", parent_one, parent_two],
            capture_output=True,
            text=True,
        )
        # Exit 0 means git merged the two parents with no conflict; its first output line
        # is the tree it produced. Anything else (a conflict, or an older git) is not pure.
        if auto.returncode != 0 or not auto.stdout.strip():
            return False
        actual = subprocess.run(
            ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{m_oid}^{{tree}}"],
            capture_output=True,
            text=True,
        )
        if actual.returncode != 0 or actual.stdout.strip() != auto.stdout.split()[0]:
            return False
    return True
