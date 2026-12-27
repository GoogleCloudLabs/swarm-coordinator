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

"""GitHub GraphQL and REST queries for open issues, pull requests, and check runs."""

from __future__ import annotations

import contextvars
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_PRS_SNAPSHOT_TTL_SECONDS,
    DEFAULT_RUNTIME_REL,
    GraphQLRateLimitError,
    RemoteRepoInfo,
    _format_graphql_fallback_warning,
    _get_graphql_cooldown_state,
    _is_graphql_rate_limit_error,
    _observe_graphql_rate_limit,
    _probe_graphql_budget_if_needed,
    _record_graphql_cooldown,
    _remote_cache_key,
    extract_pr_issue_refs,
    gh_rest_json,
    gql,
    parse_iso_timestamp,
    read_gh_meta_cache,
    update_gh_meta_cache,
)

_REST_EPIC_HINT_RE = re.compile(
    r"\b(?:Parent\s*:\s*Epic|Part\s+of)\s+#(\d+)\b",
    re.IGNORECASE,
)

_REST_MERGEABLE_STATE_MAP: dict[str, str] = {
    "clean": "CLEAN",
    "dirty": "DIRTY",
    "blocked": "BLOCKED",
    "behind": "BEHIND",
    "unstable": "UNSTABLE",
    "has_hooks": "HAS_HOOKS",
    "draft": "DRAFT",
}


_REST_PARENT_ISSUE_URL_RE = re.compile(r"/issues/(\d+)(?:[/?#]|$)")


def _rest_issue_has_open_blockers(raw: dict[str, Any]) -> bool:
    summary = raw.get("issue_dependencies_summary")
    if not isinstance(summary, dict):
        return False
    try:
        return int(summary.get("blocked_by") or 0) > 0
    except (TypeError, ValueError):
        return False


def _fetch_rest_issue_blocked_by(
    remote: RemoteRepoInfo,
    issue_num: int,
    *,
    gh_cli: str,
) -> list[dict[str, Any]]:
    endpoint = (
        f"repos/{remote.owner}/{remote.name}/issues/{issue_num}/dependencies/blocked_by"
        "?per_page=100"
    )
    try:
        deps = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, endpoint, host=remote.host)
    except Exception:
        return []
    if not isinstance(deps, list):
        return []
    out: list[dict[str, Any]] = []
    for b in deps:
        if not isinstance(b, dict):
            continue
        b_num = int(b.get("number") or 0)
        if b_num > 0:
            out.append({"number": b_num, "state": str(b.get("state") or "open").upper()})
    return out


def _normalize_rest_issue_to_gql_node(
    raw: dict[str, Any],
    remote: RemoteRepoInfo,
    *,
    blocked_by_nodes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    num = int(raw.get("number") or 0)
    body = str(raw.get("body") or "")
    epic_match = _REST_EPIC_HINT_RE.search(body)
    parent_node: dict[str, Any] | None = (
        {"number": int(epic_match.group(1)), "title": ""} if epic_match else None
    )
    if parent_node is None:
        parent_url = str(raw.get("parent_issue_url") or "")
        parent_url_match = _REST_PARENT_ISSUE_URL_RE.search(parent_url)
        if parent_url_match:
            parent_num = int(parent_url_match.group(1))
            if parent_num > 0 and parent_num != num:
                parent_node = {"number": parent_num, "title": ""}
    raw_labels = raw.get("labels") or []
    label_nodes = [
        {"name": str(lbl.get("name") if isinstance(lbl, dict) else lbl)}
        for lbl in raw_labels
        if (lbl.get("name") if isinstance(lbl, dict) else lbl)
    ]
    raw_assignees = raw.get("assignees") or []
    assignee_nodes = [
        {"login": str(a.get("login"))}
        for a in raw_assignees
        if isinstance(a, dict) and a.get("login")
    ]
    milestone_obj = raw.get("milestone")
    user_obj = raw.get("user")
    author_node = (
        {"login": str(user_obj.get("login"))}
        if isinstance(user_obj, dict) and user_obj.get("login")
        else None
    )
    raw_comments_count = raw.get("comments")
    comments_meta = (
        {"totalCount": int(raw_comments_count)}
        if isinstance(raw_comments_count, int) and not isinstance(raw_comments_count, bool)
        else None
    )
    raw_assoc = raw.get("author_association") or raw.get("authorAssociation") or ""
    return {
        "id": str(raw.get("node_id") or f"rest-issue-{num}"),
        "number": num,
        "title": str(raw.get("title") or f"Issue #{num}"),
        "body": body,
        "state": str(raw.get("state") or "open").upper(),
        "url": str(raw.get("html_url") or f"{remote.web_base_url}/issues/{num}"),
        "author": author_node,
        "authorAssociation": str(raw_assoc).strip().upper(),
        "locked": bool(raw.get("locked", False)),
        "createdAt": str(raw.get("created_at") or raw.get("createdAt") or ""),
        "updatedAt": str(raw.get("updated_at") or raw.get("updatedAt") or ""),
        "comments": comments_meta,
        "milestone": (
            {"title": str(milestone_obj.get("title"))}
            if isinstance(milestone_obj, dict) and milestone_obj.get("title")
            else None
        ),
        "assignees": {"nodes": assignee_nodes},
        "labels": {"nodes": label_nodes},
        "parent": parent_node,
        "blockedBy": {"nodes": list(blocked_by_nodes or [])},
    }


def _fetch_open_issues_via_rest_with_meta(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> tuple[list[dict[str, Any]], bool]:
    raw_items: list[dict[str, Any]] = []
    for page in range(1, 11):
        endpoint = (
            f"repos/{remote.owner}/{remote.name}/issues"
            f"?state=open&sort=created&direction=asc&per_page=100&page={page}"
        )
        batch = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, endpoint, host=remote.host)
        if not isinstance(batch, list):
            if page == 1:
                raise RuntimeError("Unexpected non-list REST issues payload")
            break
        if not batch:
            break
        for item in batch:
            if not isinstance(item, dict) or "pull_request" in item:
                continue
            if int(item.get("number") or 0) > 0:
                raw_items.append(item)
        if len(batch) < 100:
            break

    has_dep_summary = any(
        isinstance(it.get("issue_dependencies_summary"), dict) for it in raw_items
    )
    blocked_nums = [int(it["number"]) for it in raw_items if _rest_issue_has_open_blockers(it)]
    deps_by_issue: dict[int, list[dict[str, Any]]] = {}
    if blocked_nums:
        max_workers = min(6, len(blocked_nums))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {
                pool.submit(
                    contextvars.copy_context().run,
                    _fetch_rest_issue_blocked_by,
                    remote,
                    n,
                    gh_cli=gh_cli,
                ): n
                for n in blocked_nums
            }
            for fut, num in futures.items():
                try:
                    deps_by_issue[num] = fut.result()
                except Exception:
                    deps_by_issue[num] = []

    nodes = [
        _normalize_rest_issue_to_gql_node(
            item,
            remote,
            blocked_by_nodes=deps_by_issue.get(int(item["number"])),
        )
        for item in raw_items
    ]
    return nodes, has_dep_summary


def _fetch_open_issues_via_rest(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> list[dict[str, Any]]:
    nodes, _ = _fetch_open_issues_via_rest_with_meta(remote, gh_cli=gh_cli)
    return nodes


_TRUSTED_REST_ASSOCS: frozenset[str] = frozenset({"OWNER", "MEMBER", "COLLABORATOR"})


def _derive_rest_review_decision(
    reviews: list[dict[str, Any]],
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
) -> str:
    norm_trusted = {str(x).strip().lower() for x in (trusted_logins or ()) if str(x).strip()}
    latest_by_author: dict[str, str] = {}
    for rev in reviews:
        if not isinstance(rev, dict):
            continue
        user_obj = rev.get("user") or {}
        author = str(user_obj.get("login") or "") if isinstance(user_obj, dict) else ""
        state = str(rev.get("state") or "").upper()
        if not author or author.endswith("[bot]"):
            continue
        assoc = (
            str(rev.get("author_association") or rev.get("authorAssociation") or "").strip().upper()
        )
        if assoc not in _TRUSTED_REST_ASSOCS and author.strip().lower() not in norm_trusted:
            continue
        if state in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
            latest_by_author[author] = state
    states = set(latest_by_author.values())
    if "CHANGES_REQUESTED" in states:
        return "CHANGES_REQUESTED"
    if "APPROVED" in states:
        return "APPROVED"
    return ""


_REST_PAGE_SIZE = 100
_REST_MAX_PAGES = 30

# Names used in a pull request node's `fetchGaps` list. Each one says that part of the
# pull request could not be read in full, so nothing may be concluded from its absence.
FETCH_GAP_REVIEW_THREADS = "review_threads"
FETCH_GAP_CHECKS = "checks"
FETCH_GAP_COMMENTS = "comments"
FETCH_GAP_REVIEWS = "reviews"
FETCH_GAP_DETAILS = "details"
FETCH_GAP_LABELS = "labels"


def _note_fetch_gap(node: dict[str, Any], gap: str) -> None:
    gaps = node.setdefault("fetchGaps", [])
    if gap not in gaps:
        gaps.append(gap)


def _rest_list_all_pages(
    gh_cli: str,
    remote: RemoteRepoInfo,
    endpoint: str,
    *,
    preserve_non_dict: bool = False,
) -> tuple[list[Any], bool]:
    """Read every page of a REST list.

    The flag is False when a page failed or the page limit was reached, so that a caller
    can tell "there are none" from "could not be read".
    """
    sep = "&" if "?" in endpoint else "?"
    items: list[Any] = []
    for page in range(1, _REST_MAX_PAGES + 1):
        try:
            raw = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"{endpoint}{sep}per_page={_REST_PAGE_SIZE}&page={page}",
                host=remote.host,
            )
        except Exception:
            return items, False
        if not isinstance(raw, list):
            return items, False
        if preserve_non_dict:
            items.extend(raw)
        else:
            items.extend(x for x in raw if isinstance(x, dict))
        if len(raw) < _REST_PAGE_SIZE:
            return items, True
    return items, False


def _rest_comment_to_node(c: dict[str, Any]) -> dict[str, Any]:
    user_obj = c.get("user") or {}
    return {
        "databaseId": c.get("id"),
        "authorAssociation": str(c.get("author_association") or c.get("authorAssociation") or "")
        .strip()
        .upper(),
        "author": {
            "__typename": str(user_obj.get("type") or "") if isinstance(user_obj, dict) else "",
            "login": str(user_obj.get("login") or "") if isinstance(user_obj, dict) else "",
        },
        "createdAt": c.get("created_at"),
        "body": str(c.get("body") or ""),
    }


def _rest_review_to_node(r: dict[str, Any]) -> dict[str, Any]:
    user_obj = r.get("user") or {}
    return {
        "id": str(r.get("node_id") or r.get("id") or ""),
        "databaseId": r.get("id"),
        "state": str(r.get("state") or "").upper(),
        "submittedAt": r.get("submitted_at"),
        "authorAssociation": str(r.get("author_association") or r.get("authorAssociation") or "")
        .strip()
        .upper(),
        "author": {
            "__typename": str(user_obj.get("type") or "") if isinstance(user_obj, dict) else "",
            "login": str(user_obj.get("login") or "") if isinstance(user_obj, dict) else "",
        },
        "commit": {"oid": str(r.get("commit_id") or "")},
        "body": str(r.get("body") or ""),
    }


def _rest_label_nodes(items: list[Any]) -> tuple[list[dict[str, str]], bool]:
    out: list[dict[str, str]] = []
    for item in items:
        if isinstance(item, dict):
            raw_name = item.get("name")
        elif isinstance(item, str):
            raw_name = item
        else:
            return [], False
        if not isinstance(raw_name, str) or not raw_name.strip():
            return [], False
        out.append({"name": raw_name.strip()})
    return out, True


def _page_info_complete(conn: Any) -> bool:
    if not isinstance(conn, dict):
        return False
    page_info = conn.get("pageInfo")
    return isinstance(page_info, dict) and page_info.get("hasNextPage") is False


def _valid_positive_issue_num(raw: Any) -> int | None:
    if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0:
        return raw
    return None


def _label_conn_invalid_or_paged(conn: Any) -> bool:
    if not _page_info_complete(conn):
        return True
    nodes = conn.get("nodes")
    if not isinstance(nodes, list):
        return True
    for item in nodes:
        if not isinstance(item, dict):
            return True
        raw_name = item.get("name")
        if not isinstance(raw_name, str) or not raw_name.strip():
            return True
    return False


def _mark_truncated_connections(node: dict[str, Any]) -> dict[str, Any]:
    """Record which lists of a rich-query node were cut off by the page size."""
    threads = node.get("reviewThreads") or {}
    if (threads.get("pageInfo") or {}).get("hasNextPage"):
        _note_fetch_gap(node, FETCH_GAP_REVIEW_THREADS)
    for commit_node in (node.get("commits") or {}).get("nodes") or []:
        rollup = (commit_node.get("commit") or {}).get("statusCheckRollup") or {}
        if ((rollup.get("contexts") or {}).get("pageInfo") or {}).get("hasNextPage"):
            _note_fetch_gap(node, FETCH_GAP_CHECKS)
    if _label_conn_invalid_or_paged(node.get("labels")):
        _note_fetch_gap(node, FETCH_GAP_LABELS)
    cir = node.get("closingIssuesReferences")
    if not _page_info_complete(cir) or not isinstance(cir.get("nodes"), list):
        _note_fetch_gap(node, FETCH_GAP_LABELS)
    else:
        for iss in cir.get("nodes") or []:
            if (
                not isinstance(iss, dict)
                or _valid_positive_issue_num(iss.get("number")) is None
                or _label_conn_invalid_or_paged(iss.get("labels"))
            ):
                _note_fetch_gap(node, FETCH_GAP_LABELS)
                break
    return node


def _safe_parse_iso_timestamp(ts: Any) -> datetime | None:
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        return parse_iso_timestamp(ts.strip())
    except ValueError:
        return None


def _parse_numeric_check_id(raw_id: Any) -> int | None:
    if isinstance(raw_id, bool) or raw_id is None:
        return None
    if isinstance(raw_id, int):
        return raw_id
    if isinstance(raw_id, str):
        s = raw_id.strip()
        if s.isdigit():
            return int(s)
    return None


def _check_context_kind_and_name(ctx: dict[str, Any]) -> tuple[str, str]:
    raw_type = str(ctx.get("__typename") or "").strip()
    if raw_type == "StatusContext" or (not raw_type and "context" in ctx and "name" not in ctx):
        return "StatusContext", str(ctx.get("context") or "status")
    return "CheckRun", str(ctx.get("name") or "check")


def _check_run_workflow_name(ctx: dict[str, Any]) -> str:
    wf = str(ctx.get("workflowName") or ctx.get("workflow_name") or "").strip()
    if wf:
        return wf
    suite = ctx.get("checkSuite") or ctx.get("check_suite")
    if isinstance(suite, dict):
        wrun = suite.get("workflowRun") or suite.get("workflow_run")
        if isinstance(wrun, dict):
            wobj = wrun.get("workflow")
            if isinstance(wobj, dict):
                wf = str(wobj.get("name") or "").strip()
                if wf:
                    return wf
    return ""


def _check_run_suite_scope(ctx: dict[str, Any]) -> tuple[str, str]:
    """Scope CheckRun grouping by workflow name (or check suite id when workflow is unknown)."""
    wf = _check_run_workflow_name(ctx)
    if wf:
        return "wf", wf
    raw_suite_id = ctx.get("check_suite_id")
    if raw_suite_id is None:
        suite = ctx.get("checkSuite") or ctx.get("check_suite")
        if isinstance(suite, dict):
            raw_suite_id = (
                suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
            )
    suite_id = _parse_numeric_check_id(raw_suite_id)
    if suite_id is not None:
        return "suite", str(suite_id)
    if isinstance(raw_suite_id, str) and raw_suite_id.strip():
        return "suite", raw_suite_id.strip()
    return "unknown", ""


def _needs_suite_workflow_lookup(runs: list[dict[str, Any]]) -> bool:
    counts: dict[str, int] = {}
    for cr in runs:
        if isinstance(cr, dict):
            cname = str(cr.get("name") or "check")
            counts[cname] = counts.get(cname, 0) + 1
    for cr in runs:
        if not isinstance(cr, dict):
            continue
        cname = str(cr.get("name") or "check")
        if counts.get(cname, 0) < 2 or _check_run_workflow_name(cr):
            continue
        suite = cr.get("check_suite") or cr.get("checkSuite")
        raw_sid = cr.get("check_suite_id")
        if raw_sid is None and isinstance(suite, dict):
            raw_sid = suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
        if _parse_numeric_check_id(raw_sid) is not None:
            return True
    return False


def _suite_workflows_from_actions_runs(resp: Any) -> dict[int, str]:
    suite_workflows: dict[int, str] = {}
    if not isinstance(resp, dict):
        return suite_workflows
    for wr in resp.get("workflow_runs") or []:
        if not isinstance(wr, dict):
            continue
        sid = _parse_numeric_check_id(wr.get("check_suite_id"))
        if sid is None:
            continue
        wf_id = _parse_numeric_check_id(wr.get("workflow_id"))
        wf_name = str(wr.get("name") or "").strip()
        if wf_id is not None:
            suite_workflows[sid] = f"id:{wf_id}"
        elif wf_name:
            suite_workflows[sid] = wf_name
    return suite_workflows


def _apply_rest_suite_workflows(
    runs: list[dict[str, Any]], suite_workflows: dict[int, str]
) -> list[dict[str, Any]]:
    enriched: list[dict[str, Any]] = []
    for cr in runs:
        if not isinstance(cr, dict):
            continue
        suite = cr.get("check_suite") or cr.get("checkSuite")
        raw_sid = cr.get("check_suite_id")
        if raw_sid is None and isinstance(suite, dict):
            raw_sid = suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
        sid = _parse_numeric_check_id(raw_sid)
        wf_existing = _check_run_workflow_name(cr)
        wf_resolved = wf_existing or (suite_workflows.get(sid, "") if sid is not None else "")
        if wf_resolved or sid is not None:
            copy_cr = dict(cr)
            if wf_resolved and not wf_existing:
                copy_cr["workflowName"] = wf_resolved
            if sid is not None and copy_cr.get("check_suite_id") is None:
                copy_cr["check_suite_id"] = sid
            enriched.append(copy_cr)
        else:
            enriched.append(cr)
    return enriched


def deduplicate_check_contexts(
    contexts: list[dict[str, Any]] | tuple[dict[str, Any], ...],
) -> list[dict[str, Any]]:
    """Keep only the newest run or status per workflow+check name across GraphQL, REST, and CLI."""
    winners: dict[
        tuple[str, tuple[str, str], str], tuple[tuple[Any, ...], int, dict[str, Any]]
    ] = {}
    for idx, ctx in enumerate(contexts):
        if not isinstance(ctx, dict):
            continue
        kind, cname = _check_context_kind_and_name(ctx)
        if kind == "StatusContext":
            scope = ("", "")
            state = str(ctx.get("state") or "").upper()
            is_incomplete = state == "PENDING"
            primary_dt = _safe_parse_iso_timestamp(
                ctx.get("createdAt") or ctx.get("updated_at") or ctx.get("created_at")
            )
            completed_dt = None
        else:
            scope = _check_run_suite_scope(ctx)
            status = str(ctx.get("status") or "").upper()
            is_incomplete = status != "COMPLETED"
            started_dt = _safe_parse_iso_timestamp(ctx.get("startedAt") or ctx.get("started_at"))
            completed_dt = _safe_parse_iso_timestamp(
                ctx.get("completedAt") or ctx.get("completed_at")
            )
            primary_dt = started_dt or completed_dt
        raw_id = ctx.get("databaseId") if ctx.get("databaseId") is not None else ctx.get("id")
        numeric_id = _parse_numeric_check_id(raw_id)
        active_untimestamped = (
            1 if (is_incomplete and primary_dt is None and completed_dt is None) else 0
        )
        rank = (
            active_untimestamped,
            1 if primary_dt is not None else 0,
            primary_dt.timestamp() if primary_dt is not None else 0.0,
            1 if numeric_id is not None else 0,
            numeric_id if numeric_id is not None else 0,
            1 if is_incomplete else 0,
            1 if completed_dt is not None else 0,
            completed_dt.timestamp() if completed_dt is not None else 0.0,
            idx,
        )
        key = (kind, scope, cname)
        prev = winners.get(key)
        if prev is None or rank > prev[0]:
            winners[key] = (rank, idx, ctx)
    return [item[2] for item in sorted(winners.values(), key=lambda entry: entry[1])]


def _normalize_github_timestamp(raw: Any) -> str | None:
    """Return an ISO timestamp string, or None when absent or GitHub's zero sentinel."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or cleaned.startswith("0001-01-01T00:00:00"):
        return None
    return cleaned


def _rest_check_contexts(
    gh_cli: str, remote: RemoteRepoInfo, head_sha: str
) -> tuple[list[dict[str, Any]], bool]:
    """Every check run and commit status on a commit, over REST, in rich-query shape.

    The flag is False when any call failed or a list could not be read to its end. The
    caller must then treat the check results as unknown, never as "no failures".
    """
    base_ep = f"repos/{remote.owner}/{remote.name}"
    raw_runs: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    complete = True
    seen_runs = 0
    for page in range(1, _REST_MAX_PAGES + 1):
        try:
            resp = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"{base_ep}/commits/{head_sha}/check-runs?per_page={_REST_PAGE_SIZE}&page={page}",
                host=remote.host,
            )
        except Exception:
            complete = False
            break
        if not isinstance(resp, dict):
            complete = False
            break
        runs = [cr for cr in (resp.get("check_runs") or []) if isinstance(cr, dict)]
        raw_runs.extend(runs)
        seen_runs += len(runs)
        try:
            total_runs = int(resp.get("total_count") or seen_runs)
        except (TypeError, ValueError):
            total_runs = seen_runs
        if seen_runs >= total_runs or not runs:
            if seen_runs < total_runs:
                complete = False
            break
    else:
        complete = False

    suite_workflows: dict[int, str] = {}
    if _needs_suite_workflow_lookup(raw_runs):
        try:
            runs_resp = cli_attr("gh_rest_json", gh_rest_json)(
                gh_cli,
                f"{base_ep}/actions/runs?head_sha={head_sha}&per_page={_REST_PAGE_SIZE}",
                host=remote.host,
            )
            suite_workflows = _suite_workflows_from_actions_runs(runs_resp)
        except Exception:
            suite_workflows = {}

    for cr in _apply_rest_suite_workflows(raw_runs, suite_workflows):
        item: dict[str, Any] = {
            "__typename": "CheckRun",
            "name": cr.get("name") or "check",
            "status": str(cr.get("status") or "").upper(),
            "conclusion": str(cr.get("conclusion") or "").upper(),
            "startedAt": cr.get("started_at"),
            "completedAt": cr.get("completed_at"),
        }
        if cr.get("id") is not None:
            item["id"] = cr.get("id")
        wf_name = _check_run_workflow_name(cr)
        if wf_name:
            item["workflowName"] = wf_name
        if cr.get("check_suite_id") is not None:
            item["check_suite_id"] = cr.get("check_suite_id")
        suite_raw = cr.get("check_suite")
        if isinstance(suite_raw, dict) and suite_raw.get("created_at"):
            item["checkSuite"] = {"createdAt": suite_raw.get("created_at")}
        nodes.append(item)

    try:
        status_resp = cli_attr("gh_rest_json", gh_rest_json)(
            gh_cli,
            f"{base_ep}/commits/{head_sha}/status?per_page={_REST_PAGE_SIZE}",
            host=remote.host,
        )
    except Exception:
        status_resp = None
    if not isinstance(status_resp, dict):
        complete = False
    else:
        statuses = [st for st in (status_resp.get("statuses") or []) if isinstance(st, dict)]
        for st in statuses:
            item_st: dict[str, Any] = {
                "__typename": "StatusContext",
                "context": st.get("context") or "status",
                "state": str(st.get("state") or "").upper(),
                "createdAt": st.get("updated_at") or st.get("created_at"),
            }
            if st.get("id") is not None:
                item_st["id"] = st.get("id")
            nodes.append(item_st)
        try:
            if int(status_resp.get("total_count") or len(statuses)) > len(statuses):
                complete = False
        except (TypeError, ValueError):
            pass
    return deduplicate_check_contexts(nodes), complete


_REVIEW_THREADS_PAGE_QUERY = """
query($o:String!, $r:String!, $pr:Int!, $after:String) {
  repository(owner: $o, name: $r) {
    pullRequest(number: $pr) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 10) {
            nodes { databaseId authorAssociation author { __typename login } body createdAt }
          }
        }
      }
    }
  }
}
"""
_REVIEW_THREADS_MAX_PAGES = 20


def _fetch_all_review_threads(
    remote: RemoteRepoInfo, pr_num: int, *, gh_cli: str
) -> list[dict[str, Any]] | None:
    """Every review thread of one pull request, or None when they could not all be read.

    One small query per 50 threads. Used when the wide query cut the list off, and when a
    Ready check needs the resolved state that REST does not carry.
    """
    threads: list[dict[str, Any]] = []
    cursor: str | None = None
    try:
        for _ in range(_REVIEW_THREADS_MAX_PAGES):
            resp = cli_attr("gql", gql)(
                _REVIEW_THREADS_PAGE_QUERY,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                pr=int(pr_num),
                after=cursor,
            )
            conn = resp["data"]["repository"]["pullRequest"]["reviewThreads"]
            threads.extend(t for t in (conn.get("nodes") or []) if isinstance(t, dict))
            page_info = conn.get("pageInfo") or {}
            if not page_info.get("hasNextPage"):
                return threads
            cursor = str(page_info.get("endCursor") or "")
            if not cursor:
                return None
    except Exception:
        return None
    return None


def _fill_review_threads(node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str) -> bool:
    """Replace a node's review threads with the full list. False when that failed."""
    num = int(node.get("number") or 0)
    threads = _fetch_all_review_threads(remote, num, gh_cli=gh_cli) if num > 0 else None
    if threads is None:
        return False
    node["reviewThreads"] = {"pageInfo": {"hasNextPage": False}, "nodes": threads}
    node["fetchGaps"] = [g for g in (node.get("fetchGaps") or []) if g != FETCH_GAP_REVIEW_THREADS]
    return True


def _fill_base_branch(node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str) -> bool:
    """Read one pull request's base branch from the code host when it is missing."""
    num = int(node.get("number") or 0)
    if num <= 0:
        return False
    try:
        detail = cli_attr("gh_rest_json", gh_rest_json)(
            gh_cli,
            f"repos/{remote.owner}/{remote.name}/pulls/{num}",
            host=remote.host,
            retries=1,
        )
    except Exception:
        return False
    if not isinstance(detail, dict):
        return False
    base_ref = str((detail.get("base") or {}).get("ref") or "").strip()
    if not base_ref:
        return False
    node["baseRefName"] = base_ref
    return True


def _complete_rich_pr_node(
    node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str
) -> dict[str, Any]:
    """Top up a rich-query node so that nothing on the pull request is left unread.

    The rich query asks for a bounded number of comments, reviews, review threads and
    checks to keep its cost low. When the pull request has more, the rest are read with a
    follow-up call. Anything that still could not be read is recorded in `fetchGaps`.
    """
    num = int(node.get("number") or 0)
    if num <= 0:
        return _mark_truncated_connections(node)
    base_ep = f"repos/{remote.owner}/{remote.name}"

    if ((node.get("reviewThreads") or {}).get("pageInfo") or {}).get("hasNextPage"):
        if not _fill_review_threads(node, remote, gh_cli=gh_cli):
            _note_fetch_gap(node, FETCH_GAP_REVIEW_THREADS)

    head_sha = str(node.get("headRefOid") or "")
    for commit_node in (node.get("commits") or {}).get("nodes") or []:
        rollup = (commit_node.get("commit") or {}).get("statusCheckRollup") or {}
        if not ((rollup.get("contexts") or {}).get("pageInfo") or {}).get("hasNextPage"):
            continue
        contexts, complete = (
            _rest_check_contexts(gh_cli, remote, head_sha) if head_sha else ([], False)
        )
        if complete:
            rollup["contexts"] = {"pageInfo": {"hasNextPage": False}, "nodes": contexts}
        else:
            _note_fetch_gap(node, FETCH_GAP_CHECKS)

    for key, endpoint, gap, convert in (
        ("comments", f"{base_ep}/issues/{num}/comments", FETCH_GAP_COMMENTS, _rest_comment_to_node),
        ("reviews", f"{base_ep}/pulls/{num}/reviews", FETCH_GAP_REVIEWS, _rest_review_to_node),
    ):
        conn = node.get(key) or {}
        have = len(conn.get("nodes") or [])
        try:
            total = int(conn.get("totalCount") or 0)
        except (TypeError, ValueError):
            total = 0
        if total <= have:
            continue
        items, complete = _rest_list_all_pages(gh_cli, remote, endpoint)
        if complete:
            node[key] = {"totalCount": len(items), "nodes": [convert(x) for x in items]}
        else:
            _note_fetch_gap(node, gap)

    if "labels" not in node:
        lbl_items, lbl_ok = _rest_list_all_pages(
            gh_cli, remote, f"{base_ep}/issues/{num}/labels", preserve_non_dict=True
        )
        lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
        if lbl_ok and lbl_valid:
            node["labels"] = {"pageInfo": {"hasNextPage": False}, "nodes": lbl_nodes}
        else:
            _note_fetch_gap(node, FETCH_GAP_LABELS)
    else:
        lbl_conn = node.get("labels")
        lbl_pi = lbl_conn.get("pageInfo") if isinstance(lbl_conn, dict) else None
        if not isinstance(lbl_conn, dict) or not isinstance(lbl_conn.get("nodes"), list):
            _note_fetch_gap(node, FETCH_GAP_LABELS)
        elif isinstance(lbl_pi, dict) and lbl_pi.get("hasNextPage") is True:
            lbl_items, lbl_ok = _rest_list_all_pages(
                gh_cli, remote, f"{base_ep}/issues/{num}/labels", preserve_non_dict=True
            )
            lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
            if lbl_ok and lbl_valid:
                node["labels"] = {"pageInfo": {"hasNextPage": False}, "nodes": lbl_nodes}
            else:
                _note_fetch_gap(node, FETCH_GAP_LABELS)
        elif _label_conn_invalid_or_paged(lbl_conn):
            _note_fetch_gap(node, FETCH_GAP_LABELS)

    cir = node.get("closingIssuesReferences")
    if (
        "closingIssuesReferences" not in node
        or not isinstance(cir, dict)
        or not isinstance(cir.get("nodes"), list)
    ):
        _note_fetch_gap(node, FETCH_GAP_LABELS)
    else:
        if not _page_info_complete(cir):
            _note_fetch_gap(node, FETCH_GAP_LABELS)
        for iss_node in cir.get("nodes") or []:
            if not isinstance(iss_node, dict):
                _note_fetch_gap(node, FETCH_GAP_LABELS)
                continue
            iss_num = _valid_positive_issue_num(iss_node.get("number"))
            if iss_num is None:
                _note_fetch_gap(node, FETCH_GAP_LABELS)
            if "labels" not in iss_node:
                if iss_num is not None:
                    iss_items, iss_ok = _rest_list_all_pages(
                        gh_cli,
                        remote,
                        f"{base_ep}/issues/{iss_num}/labels",
                        preserve_non_dict=True,
                    )
                    iss_nodes, iss_valid = _rest_label_nodes(iss_items) if iss_ok else ([], False)
                    if iss_ok and iss_valid:
                        iss_node["labels"] = {
                            "pageInfo": {"hasNextPage": False},
                            "nodes": iss_nodes,
                        }
                    else:
                        _note_fetch_gap(node, FETCH_GAP_LABELS)
                else:
                    _note_fetch_gap(node, FETCH_GAP_LABELS)
                continue
            iss_lbl = iss_node.get("labels")
            iss_pi = iss_lbl.get("pageInfo") if isinstance(iss_lbl, dict) else None
            if not isinstance(iss_lbl, dict) or not isinstance(iss_lbl.get("nodes"), list):
                _note_fetch_gap(node, FETCH_GAP_LABELS)
                continue
            if isinstance(iss_pi, dict) and iss_pi.get("hasNextPage") is True:
                if iss_num is not None:
                    iss_items, iss_ok = _rest_list_all_pages(
                        gh_cli,
                        remote,
                        f"{base_ep}/issues/{iss_num}/labels",
                        preserve_non_dict=True,
                    )
                    iss_nodes, iss_valid = _rest_label_nodes(iss_items) if iss_ok else ([], False)
                    if iss_ok and iss_valid:
                        iss_node["labels"] = {
                            "pageInfo": {"hasNextPage": False},
                            "nodes": iss_nodes,
                        }
                    else:
                        _note_fetch_gap(node, FETCH_GAP_LABELS)
                else:
                    _note_fetch_gap(node, FETCH_GAP_LABELS)
            elif _label_conn_invalid_or_paged(iss_lbl):
                _note_fetch_gap(node, FETCH_GAP_LABELS)
    return node


def _build_single_open_pr_node_via_rest(
    pr_summary: dict[str, Any],
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> dict[str, Any]:
    num = int(pr_summary["number"])
    base_ep = f"repos/{remote.owner}/{remote.name}"
    gaps: list[str] = []
    try:
        detail = cli_attr("gh_rest_json", gh_rest_json)(
            gh_cli, f"{base_ep}/pulls/{num}", host=remote.host
        )
        if not isinstance(detail, dict):
            detail = pr_summary
            gaps.append(FETCH_GAP_DETAILS)
    except Exception:
        detail = pr_summary
        gaps.append(FETCH_GAP_DETAILS)

    head_obj = detail.get("head") or pr_summary.get("head") or {}
    base_obj = detail.get("base") or pr_summary.get("base") or {}
    head_sha = str(head_obj.get("sha") or "")
    head_ref = str(head_obj.get("ref") or "")
    base_ref = str(base_obj.get("ref") or "")
    head_repo = head_obj.get("repo")
    base_repo = base_obj.get("repo")
    is_cross_repo: bool | None
    if "repo" in head_obj and head_repo is None:
        is_cross_repo = True
    elif isinstance(head_repo, dict):
        head_full = str(head_repo.get("full_name") or "").strip().lower()
        base_full = (
            str(base_repo.get("full_name") or "").strip().lower()
            if isinstance(base_repo, dict)
            else ""
        )
        if not base_full:
            base_full = f"{remote.owner}/{remote.name}".lower()
        is_cross_repo = bool(head_repo.get("fork")) or (bool(head_full) and head_full != base_full)
    else:
        is_cross_repo = None

    def _try_rest(ep: str) -> tuple[Any, bool]:
        """(value, ok). ok is False when the call failed, so empty is never assumed."""
        try:
            return cli_attr("gh_rest_json", gh_rest_json)(gh_cli, ep, host=remote.host), True
        except Exception:
            return None, False

    reviews_list, reviews_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/pulls/{num}/reviews"
    )
    comments_list, comments_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/issues/{num}/comments"
    )
    files_raw, _ = _try_rest(f"{base_ep}/pulls/{num}/files?per_page=100")
    if not reviews_ok:
        gaps.append(FETCH_GAP_REVIEWS)
    if not comments_ok:
        gaps.append(FETCH_GAP_COMMENTS)

    # REST lists review comments but not whether their threads are resolved. With no
    # review comments there are no threads. With any, the resolved state is unknown.
    review_comments, review_comments_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/pulls/{num}/comments"
    )
    if not review_comments_ok or review_comments:
        gaps.append(FETCH_GAP_REVIEW_THREADS)

    committed_date = str(detail.get("updated_at") or pr_summary.get("updated_at") or "")
    rollup_nodes: list[dict[str, Any]] = []
    if head_sha:
        commit_info, _ = _try_rest(f"{base_ep}/commits/{head_sha}")
        if isinstance(commit_info, dict):
            c_inner = commit_info.get("commit") or {}
            c_date = (c_inner.get("committer") or {}).get("date") or (
                c_inner.get("author") or {}
            ).get("date")
            if c_date:
                committed_date = str(c_date)

        rollup_nodes, checks_complete = _rest_check_contexts(gh_cli, remote, head_sha)
        if not checks_complete:
            gaps.append(FETCH_GAP_CHECKS)

    review_nodes = [_rest_review_to_node(r) for r in reviews_list]
    comment_nodes = [_rest_comment_to_node(c) for c in comments_list]

    files_list = files_raw if isinstance(files_raw, list) else []
    file_nodes = [
        {"path": str(f.get("filename"))}
        for f in files_list
        if isinstance(f, dict) and f.get("filename")
    ]

    raw_mergeable_state = str(detail.get("mergeable_state") or "").lower()
    merge_state_status = _REST_MERGEABLE_STATE_MAP.get(raw_mergeable_state, "UNKNOWN")
    req_revs = [
        {"requestedReviewer": {"login": str(u.get("login"))}}
        for u in (detail.get("requested_reviewers") or [])
        if isinstance(u, dict) and u.get("login")
    ]
    assignees = [
        {"login": str(u.get("login"))}
        for u in (detail.get("assignees") or [])
        if isinstance(u, dict) and u.get("login")
    ]

    pr_label_nodes: list[dict[str, str]] = []
    if FETCH_GAP_DETAILS in gaps:
        gaps.append(FETCH_GAP_LABELS)
    elif "labels" in detail:
        raw_pr_labels = detail.get("labels")
        if isinstance(raw_pr_labels, list):
            if len(raw_pr_labels) >= _REST_PAGE_SIZE:
                lbl_items, lbl_ok = _rest_list_all_pages(
                    gh_cli, remote, f"{base_ep}/issues/{num}/labels", preserve_non_dict=True
                )
                lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
                if lbl_ok and lbl_valid:
                    pr_label_nodes = lbl_nodes
                else:
                    gaps.append(FETCH_GAP_LABELS)
            else:
                lbl_nodes, lbl_valid = _rest_label_nodes(raw_pr_labels)
                if lbl_valid:
                    pr_label_nodes = lbl_nodes
                else:
                    gaps.append(FETCH_GAP_LABELS)
        else:
            gaps.append(FETCH_GAP_LABELS)
    elif isinstance(pr_summary.get("labels"), list):
        raw_sum_labels = pr_summary.get("labels") or []
        if len(raw_sum_labels) >= _REST_PAGE_SIZE:
            lbl_items, lbl_ok = _rest_list_all_pages(
                gh_cli, remote, f"{base_ep}/issues/{num}/labels", preserve_non_dict=True
            )
            lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
            if lbl_ok and lbl_valid:
                pr_label_nodes = lbl_nodes
            else:
                gaps.append(FETCH_GAP_LABELS)
        else:
            lbl_nodes, lbl_valid = _rest_label_nodes(raw_sum_labels)
            if lbl_valid:
                pr_label_nodes = lbl_nodes
            else:
                gaps.append(FETCH_GAP_LABELS)
    else:
        lbl_items, lbl_ok = _rest_list_all_pages(
            gh_cli, remote, f"{base_ep}/issues/{num}/labels", preserve_non_dict=True
        )
        lbl_nodes, lbl_valid = _rest_label_nodes(lbl_items) if lbl_ok else ([], False)
        if lbl_ok and lbl_valid:
            pr_label_nodes = lbl_nodes
        else:
            gaps.append(FETCH_GAP_LABELS)

    title_str = str(detail.get("title") or pr_summary.get("title") or "")
    body_str = str(detail.get("body") or pr_summary.get("body") or "")
    closing_nums, _ = extract_pr_issue_refs(title_str, body_str, head_ref)
    closing_ref_nodes: list[dict[str, Any]] = []
    for iss_num in sorted(closing_nums - {num}):
        iss_items, iss_ok = _rest_list_all_pages(
            gh_cli, remote, f"{base_ep}/issues/{iss_num}/labels", preserve_non_dict=True
        )
        iss_nodes, iss_valid = _rest_label_nodes(iss_items) if iss_ok else ([], False)
        if iss_ok and iss_valid:
            closing_ref_nodes.append(
                {
                    "number": iss_num,
                    "labels": {
                        "pageInfo": {"hasNextPage": False},
                        "nodes": iss_nodes,
                    },
                }
            )
        else:
            gaps.append(FETCH_GAP_LABELS)

    return {
        "number": num,
        "title": title_str,
        "body": body_str,
        "url": str(
            detail.get("html_url")
            or pr_summary.get("html_url")
            or f"{remote.web_base_url}/pull/{num}"
        ),
        "isDraft": bool(detail.get("draft", pr_summary.get("draft", False))),
        "isCrossRepository": is_cross_repo,
        "reviewDecision": _derive_rest_review_decision(reviews_list),
        "mergeStateStatus": merge_state_status,
        "mergeable": {True: "MERGEABLE", False: "CONFLICTING"}.get(
            detail.get("mergeable"), "UNKNOWN"
        ),
        "baseRefName": base_ref,
        "headRefName": head_ref,
        "headRefOid": head_sha,
        "author": {
            "__typename": str(
                ((detail.get("user") or pr_summary.get("user")) or {}).get("type") or ""
            ),
            "login": str(((detail.get("user") or pr_summary.get("user")) or {}).get("login") or ""),
        },
        "labels": {"pageInfo": {"hasNextPage": False}, "nodes": pr_label_nodes},
        "closingIssuesReferences": {
            "pageInfo": {"hasNextPage": False},
            "nodes": closing_ref_nodes,
        },
        "assignees": {"nodes": assignees},
        "reviewRequests": {"nodes": req_revs},
        "commits": {
            "nodes": [
                {
                    "commit": {
                        "oid": head_sha,
                        "committedDate": committed_date,
                        "statusCheckRollup": {
                            "state": "PENDING",
                            "contexts": {"nodes": rollup_nodes},
                        },
                    }
                }
            ]
            if head_sha
            else []
        },
        "reviewThreads": {"nodes": []},
        "reviewCommentCount": len(review_comments),
        "reviews": {"totalCount": len(review_nodes), "nodes": review_nodes},
        "comments": {"totalCount": len(comment_nodes), "nodes": comment_nodes},
        "files": {
            "pageInfo": {"hasNextPage": len(file_nodes) >= 100},
            "nodes": file_nodes,
        },
        "fetchSource": "rest",
        "fetchGaps": sorted(set(gaps)),
    }


def _fetch_open_prs_via_rest(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    preloaded_raw_list: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    if preloaded_raw_list is None:
        endpoint = (
            f"repos/{remote.owner}/{remote.name}/pulls"
            "?state=open&sort=updated&direction=desc&per_page=50"
        )
        raw_list = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, endpoint, host=remote.host)
    else:
        raw_list = preloaded_raw_list
    if not isinstance(raw_list, list) or not raw_list:
        return []
    valid = [p for p in raw_list if isinstance(p, dict) and int(p.get("number") or 0) > 0]
    if not valid:
        return []
    max_workers = min(6, len(valid))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [
            pool.submit(
                contextvars.copy_context().run,
                _build_single_open_pr_node_via_rest,
                item,
                remote,
                gh_cli=gh_cli,
            )
            for item in valid
        ]
        return [fut.result() for fut in futures]


def _fetch_open_prs_with_fallback(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    repo_root: Path | None = None,
    use_cache: bool = True,
    ttl_seconds: float = DEFAULT_PRS_SNAPSHOT_TTL_SECONDS,
    min_remaining: int | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    remote_key = _remote_cache_key(remote)
    now_ts = time.time()
    if repo_root is not None and use_cache and ttl_seconds > 0:
        meta = read_gh_meta_cache(repo_root)
        fetched_at = meta.get("open_prs_raw_fetched_at")
        cached_remote = meta.get("open_prs_raw_remote")
        if (
            isinstance(fetched_at, (int, float))
            and (now_ts - float(fetched_at)) <= float(ttl_seconds)
            and (not cached_remote or cached_remote == remote_key)
        ):
            cached_nodes = meta.get("open_prs_raw")
            if isinstance(cached_nodes, list):
                cached_warn = meta.get("open_prs_raw_warning")
                return list(cached_nodes), (str(cached_warn) if cached_warn else None)

    def _persist_snapshot(
        nodes: list[dict[str, Any]],
        warning: str | None,
        *,
        clear_cooldown: bool = False,
    ) -> None:
        if repo_root is not None:
            update_gh_meta_cache(
                repo_root,
                open_prs_raw=nodes,
                open_prs_raw_fetched_at=time.time(),
                open_prs_raw_remote=remote_key,
                open_prs_raw_warning=warning,
                update_open_prs_raw_warning=True,
                clear_graphql_cooldown=clear_cooldown,
            )

    # REST-first check: listing open PRs via REST costs 0 GraphQL points.
    # When 0 PRs are open, short-circuit immediately without touching GraphQL.
    preloaded_open: list[dict[str, Any]] | None = None
    if repo_root is not None:
        try:
            rest_ep = (
                f"repos/{remote.owner}/{remote.name}/pulls"
                "?state=open&sort=updated&direction=desc&per_page=50"
            )
            probe_list = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, rest_ep, host=remote.host)
            if isinstance(probe_list, list):
                preloaded_open = [
                    p for p in probe_list if isinstance(p, dict) and int(p.get("number") or 0) > 0
                ]
                if not preloaded_open:
                    _persist_snapshot([], None)
                    return [], None
        except Exception:
            preloaded_open = None

    budget_state = _probe_graphql_budget_if_needed(
        repo_root,
        remote,
        gh_cli=gh_cli,
        min_remaining=min_remaining,
        now_ts=now_ts,
    )
    if budget_state["active"]:
        rest_nodes = _fetch_open_prs_via_rest(
            remote, gh_cli=gh_cli, preloaded_raw_list=preloaded_open
        )
        warn_msg = _format_graphql_fallback_warning(budget_state, now_ts=now_ts)
        _persist_snapshot(rest_nodes, warn_msg)
        return rest_nodes, warn_msg

    try:
        nodes: list[dict[str, Any]] = []
        cursor: str | None = None
        for _ in range(20):
            resp = cli_attr("gql", gql)(
                _OPEN_PRS_GQL_QUERY,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                after=cursor,
            )
            _observe_graphql_rate_limit(
                resp,
                host=remote.host,
                repo_root=repo_root,
                min_remaining=min_remaining,
            )
            pr_conn = resp["data"]["repository"]["pullRequests"]
            page_nodes = pr_conn.get("nodes") or []
            nodes.extend(page_nodes)
            page_info = pr_conn.get("pageInfo") or {}
            if not page_info.get("hasNextPage") or not page_info.get("endCursor"):
                break
            cursor = str(page_info["endCursor"])
        nodes = [_complete_rich_pr_node(n, remote, gh_cli=gh_cli) for n in nodes]
        post_state = _get_graphql_cooldown_state(repo_root, host=remote.host)
        _persist_snapshot(nodes, None, clear_cooldown=not post_state["active"])
        return nodes, None
    except RuntimeError as exc:
        if not isinstance(exc, GraphQLRateLimitError) and not _is_graphql_rate_limit_error(
            str(exc)
        ):
            raise
        cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
        rest_nodes = _fetch_open_prs_via_rest(
            remote, gh_cli=gh_cli, preloaded_raw_list=preloaded_open
        )
        warn_msg = _format_graphql_fallback_warning(cd_state)
        _persist_snapshot(rest_nodes, warn_msg)
        return rest_nodes, warn_msg


_OPEN_PRS_GQL_QUERY = """
query($o:String!, $r:String!, $after:String) {
  rateLimit { limit remaining resetAt }
  repository(owner: $o, name: $r) {
    pullRequests(
      states: [OPEN],
      first: 25,
      after: $after,
      orderBy: {field: UPDATED_AT, direction: DESC}
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        url
        isDraft
        isCrossRepository
        reviewDecision
        mergeStateStatus
        mergeable
        baseRefName
        headRefName
        headRefOid
        author { __typename login }
        labels(first: 50) { pageInfo { hasNextPage } nodes { name } }
        closingIssuesReferences(first: 20) {
          pageInfo { hasNextPage }
          nodes {
            number
            labels(first: 50) { pageInfo { hasNextPage } nodes { name } }
          }
        }
        assignees(first: 10) { nodes { login } }
        reviewRequests(first: 15) {
          nodes { requestedReviewer { ... on User { login } } }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 50) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun {
                      databaseId
                      name
                      status
                      conclusion
                      startedAt
                      completedAt
                      checkSuite { createdAt workflowRun { workflow { name } } }
                    }
                    ... on StatusContext { context state createdAt }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first: 30) {
          pageInfo { hasNextPage }
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(first: 10) {
              nodes {
                databaseId
                authorAssociation
                author { __typename login }
                body
                createdAt
                pullRequestReview { state }
              }
            }
          }
        }
        reviews(last: 20) {
          totalCount
          nodes {
            id
            databaseId
            state
            submittedAt
            authorAssociation
            author { __typename login }
            commit { oid }
            body
          }
        }
        comments(last: 25) {
          totalCount
          nodes {
            databaseId
            authorAssociation
            author { __typename login }
            createdAt
            body
          }
        }
        files(first: 60) {
          pageInfo { hasNextPage }
          nodes { path }
        }
      }
    }
  }
}
"""


def _is_settled_gate5_review_pr(pr_row: dict[str, Any]) -> bool:
    """Return True when an open PR is a settled Gate 5 PR awaiting human review/merge."""
    if pr_row.get("is_draft"):
        return False
    if not pr_row.get("ci_settled_5m"):
        return False
    if not pr_row.get("effective_adv_lgtm"):
        return False
    action = str(pr_row.get("next_action") or "")
    return action in {
        "WAITING_HUMAN_REVIEW",
        "AWAITING_WAVE_REVIEW",
        "READY_FOR_MANUAL_MERGE",
        "DRY_RUN_HOLD",
        "DRY_RUN_NO_REVIEWER_PING",
        "NEEDS_REVIEWER_REQUEST",
    } or action.startswith("WAITING_REREVIEW")


def _classify_open_pr_file_locks(
    open_prs: list[dict[str, Any]],
) -> tuple[dict[str, list[int]], dict[str, list[int]], dict[str, dict[str, Any]]]:
    """Partition open PR changed files into in-flight, active edit, and settled review locks."""
    in_flight_files: dict[str, list[int]] = {}
    pr_by_num: dict[int, dict[str, Any]] = {}
    for pr in open_prs:
        pr_num = int(pr["number"])
        pr_by_num[pr_num] = pr
        for fpath in pr.get("changed_files") or []:
            if fpath:
                in_flight_files.setdefault(str(fpath), []).append(pr_num)
    active_edit_files: dict[str, list[int]] = {}
    settled_review_files: dict[str, dict[str, Any]] = {}
    is_settled = cli_attr("_is_settled_gate5_review_pr", _is_settled_gate5_review_pr)
    for fpath in sorted(in_flight_files):
        sorted_prs = sorted(set(in_flight_files[fpath]))
        in_flight_files[fpath] = sorted_prs
        single_pr = pr_by_num.get(sorted_prs[0]) if len(sorted_prs) == 1 else None
        if single_pr is not None and is_settled(single_pr):
            settled_review_files[fpath] = {
                "pr": int(single_pr["number"]),
                "head_branch": str(single_pr.get("head_branch") or ""),
                "head_oid": str(single_pr.get("head_oid") or ""),
            }
        else:
            active_edit_files[fpath] = sorted_prs
    return in_flight_files, active_edit_files, settled_review_files


def _read_bot_pr_transition_map(repo_root: Path) -> dict[int, dict[str, Any]]:
    """Read latest BOT_PR_* transitions indexed by PR/issue number."""
    by_key: dict[int, dict[str, Any]] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            # The archive also holds board messages. `archive_kind` is the field the
            # archive writer sets; `record_type` is accepted for files written by hand.
            if fname == "archive.jsonl":
                kind = str(row.get("archive_kind") or row.get("record_type") or "")
                if kind != "transition":
                    continue
            ev = str(row.get("event") or "").strip().upper()
            raw_pr = row.get("pr")
            raw_issue = row.get("issue")
            keys: list[int] = []
            if isinstance(raw_pr, int) and raw_pr > 0:
                keys.append(raw_pr)
            if isinstance(raw_issue, int) and raw_issue > 0 and raw_issue not in keys:
                keys.append(raw_issue)
            if not keys:
                continue
            if ev == "REOPENED":
                for k in keys:
                    by_key.pop(k, None)
                continue
            if ev not in {"BOT_PR_ASSESSING", "BOT_PR_APPROVED", "BOT_PR_CONCERNS"}:
                continue
            rec = {
                "event": ev,
                "head_oid": str(row.get("head_oid") or "").strip(),
                "reason": str(row.get("reason") or "").strip(),
                "ts": str(row.get("ts") or ""),
                "agent": str(row.get("agent") or "coordinator"),
                "seq": int(row.get("seq") or 0),
            }
            for k in keys:
                by_key[k] = rec
    return by_key
