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

"""Post-review human escape detection, recording, and reclassification."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    RemoteRepoInfo,
    _is_bot_login,
    _nit_tracker_numbers,
    _runtime_context,
    _utc_now,
    extract_pr_issue_refs,
    gql,
    parse_iso_timestamp,
    select_primary_pr_issue,
)
from coord_lib.scorecard_ops import choose_area_label
from coord_lib.transitions import (
    TRANSITION_EVENTS,
    _atomic_write_text,
    _dedicated_file_lock,
    _runtime_dir_path,
)
from coord_lib.verdicts import (
    configured_trusted_logins,
    is_trusted_author,
    parse_review_sections,
    resolve_viewer_login,
    strip_quotes_and_code,
    summarize_adversarial_reviews,
)


def _escapes_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = False
) -> Path:
    if explicit_path:
        path = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            path.parent.mkdir(parents=True, exist_ok=True)
        return path
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "human_escapes.jsonl").resolve()


def cmd_record_escape(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-escape requires --pr > 0")

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    nit_nums = _nit_tracker_numbers(cfg)
    gql_fn = cli_attr("gql", gql)

    pr_resp = gql_fn(
        """
        query($o:String!, $r:String!, $pr:Int!) {
          repository(owner: $o, name: $r) {
            pullRequest(number: $pr) {
              number
              title
              body
              state
              merged
              headRefName
              headRefOid
              author { login }
              closingIssuesReferences(first: 20) { nodes { number } }
              comments(last: 50) {
                nodes { authorAssociation author { __typename login } createdAt body }
              }
              reviews(last: 40) {
                nodes {
                  authorAssociation
                  author { __typename login }
                  state
                  submittedAt
                  commit { oid }
                  body
                }
              }
              reviewThreads(first: 100) {
                nodes {
                  id
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first: 20) {
                    nodes {
                      authorAssociation
                      author { __typename login }
                      body
                      createdAt
                      pullRequestReview { state }
                    }
                  }
                }
              }
              mergedAt
              commits(last: 100) {
                nodes {
                  commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                }
              }
              files(first: 100) {
                nodes { path }
              }
            }
          }
        }
        """,
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
        pr=pr_num,
    )
    pr_node = ((pr_resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not pr_node:
        raise SystemExit(f"Pull request #{pr_num} not found in {remote.repo_slug}")

    author_login = ((pr_node.get("author") or {}).get("login") or "").strip()
    merged_head_oid = str(pr_node.get("headRefOid") or "")
    eff_trusted = cli_attr("configured_trusted_logins", configured_trusted_logins)(cfg)
    viewer_cache: dict[tuple[str, str], str] = {}
    viewer_fn = cli_attr("resolve_viewer_login", resolve_viewer_login)

    def _viewer_login() -> str:
        return viewer_fn(remote, gh_cli, cache=viewer_cache)

    adv = cli_attr("summarize_adversarial_reviews", summarize_adversarial_reviews)(
        list((pr_node.get("comments") or {}).get("nodes") or []),
        merged_head_oid,
        trusted_logins=eff_trusted,
        viewer_resolver=_viewer_login,
    )
    had_prior_adv_lgtm = bool(adv["had_prior_adv_lgtm"])
    first_adv_lgtm_dt: datetime | None = adv["first_adv_lgtm_dt"]
    adv_lgtm_short_oids: list[str] = list(adv["adv_lgtm_short_oids"])

    human_reviewers_set: set[str] = set()
    reviewer_comments: list[dict[str, Any]] = []
    seen_comments: set[tuple[str, str | None, int | None, str]] = set()
    escaped_adv_oid: str | None = None
    changes_requested_by: set[str] = set()
    approved_at: dict[str, datetime] = {}
    record_extras: dict[str, Any] = {}

    if had_prior_adv_lgtm:
        for rev in (pr_node.get("reviews") or {}).get("nodes") or []:
            r_author_obj = rev.get("author") or {}
            r_author = (r_author_obj.get("login") or "").strip()
            r_author_type = str(r_author_obj.get("__typename") or r_author_obj.get("type") or "")
            if (
                not r_author
                or r_author == author_login
                or _is_bot_login(
                    r_author, bot_logins, author_type=r_author_type, require_allowlist=False
                )
                or not is_trusted_author(
                    rev, trusted_logins=eff_trusted, viewer_resolver=_viewer_login
                )
            ):
                continue
            r_state = (rev.get("state") or "").upper()
            if r_state == "APPROVED":
                app_dt = parse_iso_timestamp(rev.get("submittedAt"))
                if app_dt and (r_author not in approved_at or app_dt > approved_at[r_author]):
                    approved_at[r_author] = app_dt
            if r_state != "CHANGES_REQUESTED":
                continue
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_short = (((rev.get("commit") or {}).get("oid")) or "")[:7]
            if (
                (rev_short and rev_short in adv_lgtm_short_oids)
                or (rev_dt and first_adv_lgtm_dt and rev_dt >= first_adv_lgtm_dt)
                or (first_adv_lgtm_dt is None)
            ):
                human_reviewers_set.add(r_author)
                changes_requested_by.add(r_author)
                if rev_short and rev_short in adv_lgtm_short_oids and escaped_adv_oid is None:
                    escaped_adv_oid = rev_short
                r_body = " ".join((rev.get("body") or "").split())[:500]
                if r_body:
                    sig = (r_author, None, None, r_body)
                    if sig not in seen_comments:
                        seen_comments.add(sig)
                        reviewer_comments.append(
                            {"author": r_author, "path": None, "line": None, "body": r_body}
                        )

        # With the commit times at hand, the shared rules decide which inline notes led
        # to work: a note that is not part of an approval, with a commit after it.
        commit_nodes = (pr_node.get("commits") or {}).get("nodes")
        inline_escape_by: set[str] | None = None
        if isinstance(commit_nodes, list) and first_adv_lgtm_dt is not None:
            feedback = cli_attr(
                "detect_post_ready_human_feedback", detect_post_ready_human_feedback
            )(
                {
                    "reviewThreads": pr_node.get("reviewThreads") or {},
                    "reviews": pr_node.get("reviews") or {},
                },
                author_login=author_login,
                owner_login=str(cfg.get("owner_login") or "").strip(),
                workers_share_owner_login=cli_attr(
                    "workers_share_owner_login_setting", workers_share_owner_login_setting
                )(cfg),
                bot_logins=bot_logins,
                ready_at=first_adv_lgtm_dt - timedelta(seconds=1),
                head_committed_at=None,
                head_is_merge_sync=False,
                commits=pr_commit_facts(commit_nodes, merged_head_oid),
                merged_at=parse_iso_timestamp(pr_node.get("mergedAt")),
                trusted_logins=eff_trusted,
                viewer_resolver=_viewer_login,
            )
            record_extras = cli_attr("escape_record_extras", escape_record_extras)(
                feedback,
                cli_attr("read_agent_approvals", read_agent_approvals)(repo_root).get(pr_num),
            )
            inline_escape_by = (
                set(feedback["reviewers"]) if feedback["classification"] == "escape" else set()
            )
        for th in (pr_node.get("reviewThreads") or {}).get("nodes") or []:
            t_comments = ((th.get("comments") or {}).get("nodes")) or []
            if not t_comments:
                continue
            first = t_comments[0]
            c_author_obj = first.get("author") or {}
            c_author = (c_author_obj.get("login") or "").strip()
            c_author_type = str(c_author_obj.get("__typename") or c_author_obj.get("type") or "")
            if (
                not c_author
                or c_author == author_login
                or _is_bot_login(
                    c_author, bot_logins, author_type=c_author_type, require_allowlist=False
                )
                or not is_trusted_author(
                    first, trusted_logins=eff_trusted, viewer_resolver=_viewer_login
                )
            ):
                continue
            c_dt = parse_iso_timestamp(first.get("createdAt"))
            if first_adv_lgtm_dt is not None and c_dt is not None and c_dt < first_adv_lgtm_dt:
                continue
            # A note sent with or before the person's approval is part of the approval, not
            # an escape. So is a note when no commit followed an adversarial approval:
            # nothing was changed because of it. After a fix the new head gets its own
            # adversarial approval, so "a commit followed" means an approved commit exists
            # that is not the merged head.
            head_moved = any(o and not merged_head_oid.startswith(o) for o in adv_lgtm_short_oids)
            with_approval = bool(
                c_author in approved_at
                and c_dt is not None
                and c_dt <= approved_at[c_author] + timedelta(seconds=60)
            )
            if inline_escape_by is not None:
                if c_author not in changes_requested_by and c_author not in inline_escape_by:
                    continue
            elif c_author not in changes_requested_by and (with_approval or not head_moved):
                continue
            human_reviewers_set.add(c_author)
            c_body = " ".join((first.get("body") or "").split())[:500]
            c_path = th.get("path") if th.get("path") is not None else first.get("path")
            c_line = th.get("line") if th.get("line") is not None else first.get("line")
            if c_body:
                sig = (c_author, c_path, c_line, c_body)
                if sig not in seen_comments:
                    seen_comments.add(sig)
                    reviewer_comments.append(
                        {"author": c_author, "path": c_path, "line": c_line, "body": c_body}
                    )

    if not human_reviewers_set:
        noop_payload = {"recorded": False, "pr": pr_num, "reason": "no_human_escape"}
        if args.json:
            print(json.dumps(noop_payload, indent=2))
        else:
            print(f"PR #{pr_num}: no post-Adv-LGTM human escape detected (no-op).")
        return 0

    pr_title = pr_node.get("title") or ""
    pr_body = pr_node.get("body") or ""
    pr_branch = pr_node.get("headRefName") or ""
    closing_issues, related_issues = extract_pr_issue_refs(
        pr_title,
        pr_body,
        pr_branch,
        nit_nums,
        closing_issues_references=pr_node.get("closingIssuesReferences"),
    )
    issue_num: int | None = int(args.issue) if args.issue is not None else None
    if issue_num is None:
        if closing_issues:
            issue_num = select_primary_pr_issue(closing_issues, title=pr_title, branch=pr_branch)
        elif related_issues:
            issue_num = select_primary_pr_issue(related_issues, title=pr_title, branch=pr_branch)

    area_label = "unscoped"
    area_matches: list[str] = []
    if issue_num is not None:
        try:
            iss_resp = gql_fn(
                """
                query($o:String!, $r:String!, $i:Int!) {
                  repository(owner: $o, name: $r) {
                    issue(number: $i) {
                      number
                      labels(first: 20) { nodes { name } }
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
            iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get("issue") or {}
            iss_labels = [
                str(lbl.get("name") or "")
                for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
            ]
            area_matches = [lbl for lbl in iss_labels if lbl.lower().startswith("area:")]
        except (Exception, SystemExit):
            pass

    adv_lgtm_oid = escaped_adv_oid or (adv_lgtm_short_oids[0] if adv_lgtm_short_oids else "")
    escape_class = "escape"
    escape_rule = "changes_requested" if changes_requested_by else "comment_then_commit"
    pr_changed_files = sorted(
        {
            str(n["path"])
            for n in (((pr_node.get("files") or {}).get("nodes")) or [])
            if n.get("path")
        }
    )
    fix_files = pr_changed_files
    if adv_lgtm_oid and merged_head_oid and repo_root.exists() and (repo_root / ".git").exists():
        diff_proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_root),
                "diff",
                "--name-only",
                f"{adv_lgtm_oid}..{merged_head_oid}",
            ],
            capture_output=True,
            text=True,
        )
        if diff_proc.returncode == 0:
            diff_files = sorted({ln.strip() for ln in diff_proc.stdout.splitlines() if ln.strip()})
            if diff_files:
                fix_files = diff_files

    if area_matches:
        area_label = cli_attr("choose_area_label", choose_area_label)(
            area_matches, fix_files or pr_changed_files
        )

    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=True)
    now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
    with _dedicated_file_lock(escapes_path):
        # Every other line is written back as it was, readable or not.
        kept_lines: list[str] = []
        prev_match: dict[str, Any] | None = None
        existing_lines = (
            escapes_path.read_text(encoding="utf-8").splitlines() if escapes_path.is_file() else []
        )
        for ln in existing_lines:
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                obj = None
            if (
                isinstance(obj, dict)
                and (not obj.get("repo_slug") or obj.get("repo_slug") == remote.repo_slug)
                and _int_or_zero(obj.get("pr")) == pr_num
            ):
                prev_match = obj
            else:
                kept_lines.append(ln)

        dev_model = str(args.dev_model or "").strip() or str(
            (prev_match or {}).get("dev_model") or ""
        )
        adv_model = str(args.adv_model or "").strip() or str(
            (prev_match or {}).get("adv_model") or ""
        )
        distilled = bool((prev_match or {}).get("distilled", False))

        escape_record: dict[str, Any] = {
            "ts": (prev_match or {}).get("ts") or now_iso,
            "updated_at": now_iso,
            "repo_slug": remote.repo_slug,
            "pr": pr_num,
            "issue": issue_num,
            "title": str(pr_node.get("title") or ""),
            "area": area_label,
            "dev_model": dev_model,
            "adv_model": adv_model,
            "human_reviewers": sorted(human_reviewers_set),
            "adv_lgtm_oid": adv_lgtm_oid,
            "merged_head_oid": merged_head_oid,
            "reviewer_comments": reviewer_comments,
            "fix_files": fix_files,
            "distilled": distilled,
            "classification": escape_class,
            "rule": escape_rule,
            "classifier": ESCAPE_CLASSIFIER_VERSION,
        }
        if (prev_match or {}).get("distilled_at"):
            escape_record["distilled_at"] = prev_match["distilled_at"]

        for key in ("cause", "found_by", "sweep_classifier"):
            # What the coordinator or the sweep noted on the record stays on it.
            if (prev_match or {}).get(key):
                escape_record[key] = prev_match[key]
        # The deciding commit and the agent approval before the review, when known.
        escape_record.update(record_extras)

        kept_lines.append(json.dumps(escape_record))
        _atomic_write_text(escapes_path, "".join(f"{kept}\n" for kept in kept_lines))

    out_payload = {"recorded": True, "escape": escape_record}
    if args.json:
        print(json.dumps(out_payload, indent=2))
    else:
        print(
            f"Captured human escape on PR #{pr_num} (#{issue_num}, {area_label}): "
            f"reviewers={escape_record['human_reviewers']} fix_files={fix_files}"
        )
    return 0


def fetch_pr_escape_facts(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    """Read one pull request again for a re-check of its escape record. None when unreadable.

    `{"missing": True}` when the code host answers that there is no such pull request: that
    is an answer, not a failed read, and asking again would not change it.

    Returns the reviews, comments and inline comments, the time it was last marked ready
    (its creation time when it never was a draft), the merge time and every commit as
    (time, is a merge commit).
    """
    resp: dict[str, Any] | None = None
    attempts = int(cli_attr("ESCAPE_FACTS_ATTEMPTS", ESCAPE_FACTS_ATTEMPTS))
    for attempt in range(1, attempts + 1):
        resp = _fetch_pr_escape_facts_once(remote, gh_cli, pr_num)
        if resp is not None:
            break
        if attempt < attempts:
            # The code host fails a read now and then under many reads in a row.
            time.sleep(1.5 * attempt)
    if resp is None:
        return None
    if resp.get("missing"):
        return {"missing": True}
    return _escape_facts_from_response(resp)


def _says_pull_request_is_gone(message: str) -> bool:
    """True when a failed query's errors say there is no such pull request."""
    if re.search(r"Could not resolve to a PullRequest with the number of \d+", message or ""):
        return True
    _, _, tail = (message or "").partition("GraphQL failed: ")
    try:
        errors = json.loads(tail)
    except ValueError:
        return False
    return isinstance(errors, list) and any(
        isinstance(err, dict)
        and err.get("type") == "NOT_FOUND"
        and "pullRequest" in (err.get("path") or [])
        for err in errors
    )


ESCAPE_FACTS_ATTEMPTS = 3
# After this many pull requests in a row that could not be read, the code host is taken
# to be down and the rest are not asked for.
ESCAPE_GIVE_UP_AFTER = 3


def _fetch_pr_escape_facts_once(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    try:
        resp = cli_attr("gql", gql)(
            """
            query($o:String!, $r:String!, $pr:Int!) {
              repository(owner: $o, name: $r) {
                pullRequest(number: $pr) {
                  number
                  title
                  headRefOid
                  createdAt
                  mergedAt
                  author { login }
                  comments(last: 100) {
                    nodes { authorAssociation author { __typename login } createdAt body }
                  }
                  reviews(last: 100) {
                    nodes {
                      authorAssociation
                      author { __typename login }
                      state
                      submittedAt
                      commit { oid }
                      body
                    }
                  }
                  reviewThreads(first: 100) {
                    nodes {
                      path
                      line
                      comments(first: 20) {
                        nodes {
                          authorAssociation
                          author { __typename login }
                          body
                          createdAt
                          pullRequestReview { state }
                        }
                      }
                    }
                  }
                  commits(last: 100) {
                    nodes {
                      commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                    }
                  }
                  timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) {
                    nodes { ... on ReadyForReviewEvent { createdAt } }
                  }
                }
              }
            }
            """,
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
            pr=pr_num,
        )
    except RuntimeError as exc:
        return {"missing": True} if _says_pull_request_is_gone(str(exc)) else None
    except (Exception, SystemExit):  # noqa: BLE001 - any failure means "could not be read"
        return None
    repo_node = (resp.get("data") or {}).get("repository") if isinstance(resp, dict) else None
    if isinstance(repo_node, dict) and repo_node.get("pullRequest", 0) is None:
        return {"missing": True}
    return resp


def _escape_facts_from_response(resp: dict[str, Any]) -> dict[str, Any] | None:
    node = ((resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not isinstance(node, dict):
        return None
    ready_nodes = ((node.get("timelineItems") or {}).get("nodes")) or []
    ready_at = (
        parse_iso_timestamp((ready_nodes[-1] or {}).get("createdAt")) if ready_nodes else None
    )
    return {
        "pr": node,
        "author_login": str((node.get("author") or {}).get("login") or ""),
        "ready_at": ready_at or parse_iso_timestamp(node.get("createdAt")),
        "merged_at": parse_iso_timestamp(node.get("mergedAt")),
        "commits": pr_commit_facts(
            ((node.get("commits") or {}).get("nodes")) or [], str(node.get("headRefOid") or "")
        ),
        "title": str(node.get("title") or ""),
        "head_oid": str(node.get("headRefOid") or ""),
    }


def pr_commit_facts(commit_nodes: list[Any], head_oid: str) -> list[dict[str, Any]]:
    """The commits of a pull request, each with whether it came in by a merge.

    Each entry holds `oid`, `at`, `is_merge` (two or more parents) and `via_merge`. A pull
    request's own line is its head commit, that commit's first parent, that one's first
    parent, and so on: what `git log --first-parent` lists. A merge of the base branch, or
    of the branch the pull request is stacked on, has the pull request's own previous
    commit as its first parent, so everything the merge brought in hangs off its other
    parents and is not on that line. `via_merge` is True for a commit off the line and
    False for one on it.

    `via_merge` is None, for every commit, when that cannot be told: a commit has no id or
    no parent ids in the answer, or the head commit is not in the list. It is None for one
    commit when the head does not lead back to it through the commits in the list, as
    happens when the list is cut short and a commit in between is missing. A branch that was
    rebased onto, or fast-forwarded to, another branch has no merge commit to show where
    its commits came from, so those commits read as its own.
    """
    commits: list[dict[str, Any]] = []
    parents_of: dict[str, list[str]] = {}
    complete = True
    for item in commit_nodes or []:
        commit = (item or {}).get("commit") or {}
        oid = str(commit.get("oid") or "")
        parents = commit.get("parents") or {}
        total = int(parents.get("totalCount") or 1)
        nodes = parents.get("nodes")
        ids = [str((n or {}).get("oid") or "") for n in nodes] if isinstance(nodes, list) else []
        if not oid or not ids or not all(ids) or len(ids) < min(total, 2):
            complete = False
        else:
            parents_of[oid] = ids
        commits.append(
            {
                "oid": oid,
                "at": parse_iso_timestamp(commit.get("committedDate")),
                "is_merge": total >= 2,
                "via_merge": None,
            }
        )
    if not complete or not head_oid or head_oid not in parents_of:
        return commits
    own_line: set[str] = set()
    cur = head_oid
    while cur in parents_of and cur not in own_line:
        own_line.add(cur)
        cur = parents_of[cur][0]
    # Everything the head leads back to through the commits in the list. A commit the
    # walk cannot reach, because a commit between it and the head is not in the list,
    # cannot be placed: it is left as not told.
    reachable: set[str] = set()
    stack = [head_oid]
    while stack:
        oid = stack.pop()
        if oid in reachable or oid not in parents_of:
            continue
        reachable.add(oid)
        stack.extend(parents_of[oid])
    for entry in commits:
        if entry["oid"] in own_line:
            entry["via_merge"] = False
        elif entry["oid"] in reachable:
            entry["via_merge"] = True
    return commits


def read_agent_approvals(repo_root: Path) -> dict[int, list[dict[str, Any]]]:
    """Every adversarial approval in the transition records, per pull request, oldest first."""
    found: dict[int, list[dict[str, Any]]] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if AGENT_APPROVAL_EVENT not in ln.upper():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                not isinstance(row, dict)
                or str(row.get("event") or "").upper() != AGENT_APPROVAL_EVENT
            ):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num = _int_or_zero(row.get("pr"))
            when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
            if pr_num <= 0 or when is None:
                continue
            found.setdefault(pr_num, []).append(
                {
                    "event": AGENT_APPROVAL_EVENT,
                    "at": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "commit": str(row.get("head_oid") or ""),
                    "agent": str(row.get("agent") or ""),
                    "_when": when,
                }
            )
    for rows in found.values():
        rows.sort(key=lambda r: r["_when"])
    return found


AGENT_APPROVAL_EVENT = "ADV_REVIEW_CLEAN"
# What an escape record keeps beside its evidence, so it can be checked from the file.
ESCAPE_RECORD_EXTRAS = ("fix_commit", "fix_commit_at", "fix_commit_checked", "agent_approval")


def escape_record_extras(
    feedback: dict[str, Any], approvals: list[dict[str, Any]] | None
) -> dict[str, Any]:
    """The deciding commit and the agent approval before the review, for the record.

    `feedback` is the answer of `detect_post_ready_human_feedback`. The agent approval is
    the last adversarial approval in the transition records at or before the deciding
    review. A key is left out when there is nothing on record for it.
    """
    extras: dict[str, Any] = {}
    fix = feedback.get("fix") or {}
    if fix:
        extras["fix_commit"] = str(fix.get("commit") or "")
        extras["fix_commit_at"] = str(fix.get("at") or "")
        extras["fix_commit_checked"] = bool(fix.get("checked"))
    review_at = parse_iso_timestamp(feedback["review_at"]) if feedback.get("review_at") else None
    if review_at is not None:
        before = [a for a in approvals or [] if a["_when"] <= review_at]
        if before:
            extras["agent_approval"] = {k: v for k, v in before[-1].items() if k != "_when"}
    return extras


def classify_stored_escape(row: dict[str, Any]) -> tuple[str, str]:
    """Classify an escape record from what the record itself holds. Returns (class, rule).

    A record with saved evidence is decided from the evidence. A record from before 0.5.0
    has only the comment text and how it was detected: an approval that the old phrase
    match took for a request is not an escape; a comment the old detection saw followed by
    a commit is an escape, or a follow-up when the comment was an approval.
    """
    evidence = row.get("evidence")
    if (
        "classifier" in row
        and not isinstance(evidence, list)
        and str(row.get("classification") or "") in _ESCAPE_RANK
    ):
        # Decided by this version from facts the row does not hold, such as a formal
        # request for changes with no text.
        return str(row["classification"]), str(row.get("rule") or "")
    if isinstance(evidence, list) and "classifier" in row:
        # Saved by this version. An empty list means nobody but workers wrote anything.
        classification, rule = classify_escape_evidence(evidence)
        if classification != "none":
            return classification, rule
        approved = any(e.get("approval") for e in evidence)
        return "not_escape", "approval" if approved else "no_feedback_led_to_work"
    human = [
        str(c.get("body") or "")
        for c in (row.get("reviewer_comments") or [])
        if isinstance(c, dict) and not _is_worker_comment(str(c.get("body") or ""))
    ]
    if not human:
        return "not_escape", "worker_comment_only"
    detection = str(row.get("detection") or "")
    had_commit = "comment_then_commit" in detection
    approvals = [b for b in human if _is_approval_text(b)]
    feedback = [b for b in human if not _is_approval_text(b)]
    if not detection and not row.get("auto_detected"):
        # Written by `record-escape` at merge time, which looked for a review that asked
        # for changes after the adversarial approval.
        if feedback:
            return "escape", "recorded_changes_requested"
        return "not_escape", "approval"
    if feedback and had_commit:
        return "escape", "comment_then_commit"
    if approvals and had_commit:
        return "follow_up", "commit_after_approval"
    if approvals:
        return "not_escape", "approval"
    return "not_escape", "no_feedback_led_to_work"


def _int_or_zero(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def read_merged_prs(repo_root: Path) -> tuple[set[int], set[int]]:
    """Merged work in the transition records, archived ones included.

    Returns (merged pull request numbers, tickets merged with no pull request on record).
    A ticket that has a merge row with a pull request and one without counts once.
    """
    prs, issues_only, _, _ = read_merge_records(repo_root)
    return prs, issues_only


def read_merge_records(
    repo_root: Path,
) -> tuple[set[int], set[int], dict[int, int], dict[int, datetime]]:
    """What the transition records say about merges and hand-overs.

    Returns (merged pull requests, tickets merged with no pull request on record, the
    ticket of each merged pull request, the first TAKEOVER time of each pull request).
    The first TAKEOVER is when the pipeline first handed the pull request to people: human
    feedback before it is not an escape, because nothing had been handed over yet.
    """
    prs: set[int] = set()
    issue_of: dict[int, int] = {}
    first_takeover: dict[int, datetime] = {}
    issues_with_pr: set[int] = set()
    issues_only: set[int] = set()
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
            event = str(row.get("event") or "").upper() if isinstance(row, dict) else ""
            if event not in ("MERGED", "TAKEOVER"):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num, issue_num = _int_or_zero(row.get("pr")), _int_or_zero(row.get("issue"))
            if event == "TAKEOVER":
                when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
                if (
                    pr_num > 0
                    and when
                    and (pr_num not in first_takeover or when < first_takeover[pr_num])
                ):
                    first_takeover[pr_num] = when
                continue
            if pr_num > 0:
                prs.add(pr_num)
                if issue_num > 0:
                    issues_with_pr.add(issue_num)
                    issue_of.setdefault(pr_num, issue_num)
            elif issue_num > 0:
                issues_only.add(issue_num)
    return prs, issues_only - issues_with_pr, issue_of, first_takeover


def reclassify_escapes(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    escapes_path: Path,
    *,
    dry_run: bool,
    offline: bool,
    all_merged: bool = False,
    leave_unhandled: bool = False,
) -> dict[str, Any]:
    """Re-check every stored escape record against the current rules.

    With `all_merged` it also reads every merged pull request on record that has no stored
    record, and adds one for each escape or follow-up it finds. Those records are marked as
    found by the sweep and, unless `leave_unhandled` is set, as already handled, so that old
    pull requests are not handed out for distilling.

    Each pull request is read again from the code host unless `offline` is set or it cannot
    be read; then the record is decided from what it holds. No line of the file is ever
    removed: a record that is not an escape stays, classified as such, so it can be audited;
    a line that cannot be read is kept as it is. Before a save the file is copied to
    `<name>.before-reclassify.bak`.
    """
    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()
    merged_prs, merged_issues, issue_of_pr, first_takeover = cli_attr(
        "read_merge_records", read_merge_records
    )(repo_root)
    agent_approvals = cli_attr("read_agent_approvals", read_agent_approvals)(repo_root)
    shared_setting = cli_attr(
        "workers_share_owner_login_setting", workers_share_owner_login_setting
    )(cfg)

    detect_fn = cli_attr("detect_post_ready_human_feedback", detect_post_ready_human_feedback)
    extras_fn = cli_attr("escape_record_extras", escape_record_extras)
    fetch_fn = cli_attr("fetch_pr_escape_facts", fetch_pr_escape_facts)
    give_up_after = int(cli_attr("ESCAPE_GIVE_UP_AFTER", ESCAPE_GIVE_UP_AFTER))
    utc_now_fn = cli_attr("_utc_now", _utc_now)
    eff_trusted = cli_attr("configured_trusted_logins", configured_trusted_logins)(cfg)
    viewer_cache: dict[tuple[str, str], str] = {}
    viewer_fn = cli_attr("resolve_viewer_login", resolve_viewer_login)

    def _viewer_login() -> str:
        return viewer_fn(remote, gh_cli, cache=viewer_cache)

    def classify_from_facts(pr_num: int, facts: dict[str, Any]) -> dict[str, Any]:
        return detect_fn(
            facts["pr"],
            author_login=facts["author_login"],
            owner_login=owner_login,
            bot_logins=bot_logins,
            # Ready means the pipeline's first hand-over when it is on record, else the
            # code host's own Ready time.
            ready_at=first_takeover.get(pr_num) or facts["ready_at"],
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=facts["commits"],
            merged_at=facts["merged_at"],
            workers_share_owner_login=shared_setting,
            trusted_logins=eff_trusted,
            viewer_resolver=_viewer_login,
        )

    report: dict[str, Any] = {
        "dry_run": dry_run,
        "changed": 0,
        "unreadable_lines": 0,
        "records": [],
    }
    missing_prs: set[int] = set()
    reading = {"failed_in_a_row": 0, "gave_up": False}

    def read_pr(pr_num: int) -> dict[str, Any] | None:
        """One pull request's facts; None when it could not be read or is gone."""
        if reading["gave_up"]:
            return None
        facts = fetch_fn(remote, gh_cli, pr_num)
        if facts is None:
            reading["failed_in_a_row"] += 1
            reading["gave_up"] = reading["failed_in_a_row"] >= give_up_after
            return None
        reading["failed_in_a_row"] = 0
        if facts.get("missing"):
            missing_prs.add(pr_num)
            return None
        return facts

    def is_mine(row: dict[str, Any]) -> bool:
        return not (
            remote.repo_slug and row.get("repo_slug") and row.get("repo_slug") != remote.repo_slug
        )

    def parse(line: str) -> dict[str, Any] | None:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            return None
        return obj if isinstance(obj, dict) else None

    # First pass, without the file lock: read the records and the pull requests.
    # Decisions are kept per line of the file, so two rows for one pull request are each
    # decided on their own, and a row another writer changes meanwhile is left to it.
    decisions: dict[str, dict[str, Any]] = {}
    lines = escapes_path.read_text(encoding="utf-8").splitlines() if escapes_path.is_file() else []
    by_class: dict[str, set[str]] = {"escape": set(), "follow_up": set(), "not_escape": set()}
    escapes_merged: set[str] = set()
    unread_stored: list[int] = []
    for line in lines:
        if not line.strip():
            continue
        row = parse(line)
        if row is None:
            report["unreadable_lines"] += 1
            continue
        if not is_mine(row):
            continue
        pr_num = _int_or_zero(row.get("pr"))
        before = str(row.get("classification") or "") or "unclassified"
        before_rule = str(row.get("rule") or "")
        facts = None if offline or pr_num <= 0 else read_pr(pr_num)
        if facts is None and not offline and pr_num > 0 and pr_num not in missing_prs:
            unread_stored.append(pr_num)
        evidence: list[dict[str, Any]] | None = None
        extras: dict[str, Any] | None = None
        if facts is not None:
            res = classify_from_facts(pr_num, facts)
            evidence = res["evidence"]
            extras = extras_fn(res, agent_approvals.get(pr_num))
            after, rule = res["classification"], res["rule"]
            if after == "none":
                approved = any(e.get("approval") for e in evidence)
                after = "not_escape"
                rule = "approval" if approved else "no_feedback_led_to_work"
            basis = "pull request"
        else:
            after, rule = classify_stored_escape(row)
            basis = "stored record"
        changed = (before, before_rule) != (after, rule)
        evidence_changed = evidence is not None and (
            row.get("evidence") != evidence
            or {k: row[k] for k in ESCAPE_RECORD_EXTRAS if k in row} != extras
        )
        pr_key = str(row.get("pr"))
        decisions[line] = {
            "after": after,
            "rule": rule,
            "basis": basis,
            "changed": changed,
            "evidence": evidence if (changed or evidence_changed) else None,
            "extras": extras if (changed or evidence_changed) else None,
            "touch": changed or evidence_changed,
        }
        report["changed"] += int(changed)
        by_class[after].add(pr_key)
        if after == "escape" and (
            pr_num in merged_prs or _int_or_zero(row.get("issue")) in merged_issues
        ):
            escapes_merged.add(pr_key)
        report["records"].append(
            {
                "pr": row.get("pr") if pr_num <= 0 else pr_num,
                "before": before,
                "after": after,
                "rule": rule,
                "basis": basis,
                "changed": changed,
            }
        )

    # The sweep: merged pull requests on record that have no stored record at all.
    additions: list[dict[str, Any]] = []
    report["added"] = []
    if all_merged:
        known = {
            _int_or_zero(parse(ln).get("pr"))
            for ln in lines
            if ln.strip() and parse(ln) and is_mine(parse(ln))
        }
        sweep_now = utc_now_fn().strftime("%Y-%m-%dT%H:%M:%SZ")
        unreadable_prs: list[int] = []
        for pr_num in sorted(merged_prs - known):
            facts = read_pr(pr_num)
            if facts is None:
                if pr_num not in missing_prs:
                    unreadable_prs.append(pr_num)
                continue
            res = classify_from_facts(pr_num, facts)
            if res["classification"] == "none":
                continue
            record: dict[str, Any] = {
                "ts": sweep_now,
                "updated_at": sweep_now,
                "repo_slug": remote.repo_slug,
                "pr": pr_num,
                "issue": issue_of_pr.get(pr_num),
                "title": str(facts.get("title") or ""),
                "area": "unscoped",
                "dev_model": "",
                "adv_model": "",
                "human_reviewers": res["reviewers"],
                "adv_lgtm_oid": "",
                "merged_head_oid": str(facts.get("head_oid") or ""),
                "reviewer_comments": res["comments"],
                "fix_files": [],
                "distilled": not leave_unhandled,
                "auto_detected": True,
                "detection": res["rule"],
                "classification": res["classification"],
                "rule": res["rule"],
                "classifier": ESCAPE_CLASSIFIER_VERSION,
                "evidence": res["evidence"],
                "classified_at": sweep_now,
                "classified_from": "pull request",
                "found_by": "sweep",
                # From 0.5.1 on. A record of a sweep by 0.5.0 has no such key, and is how
                # the board knows a project that 0.5.0 swept; a sweep by this version is
                # known by the file it writes when it finishes.
                "sweep_classifier": ESCAPE_CLASSIFIER_VERSION,
                **extras_fn(res, agent_approvals.get(pr_num)),
            }
            if not leave_unhandled:
                record["distilled_at"] = sweep_now
            additions.append(record)
            by_class[res["classification"]].add(str(pr_num))
            if res["classification"] == "escape":
                escapes_merged.add(str(pr_num))
            report["added"].append(
                {"pr": pr_num, "after": res["classification"], "rule": res["rule"]}
            )
        report["unreadable_prs"] = sorted({*unread_stored, *unreadable_prs})
    else:
        report["unreadable_prs"] = sorted(set(unread_stored))
    report["missing_prs"] = sorted(missing_prs)
    report["gave_up"] = bool(reading["gave_up"])

    # Second pass, under the lock: apply the decisions to the file as it is now. Only the
    # changed rows are rewritten; every other line keeps its bytes. Records the sweep found
    # go at the end, unless a record for that pull request has appeared meanwhile.
    if not dry_run and (additions or any(d["touch"] for d in decisions.values())):
        now_iso = utc_now_fn().strftime("%Y-%m-%dT%H:%M:%SZ")
        with _dedicated_file_lock(escapes_path):
            current = escapes_path.read_text(encoding="utf-8") if escapes_path.is_file() else ""
            # Every save keeps the file as it was, under a name of its own.
            stamp = utc_now_fn().strftime("%Y%m%dT%H%M%SZ")
            backup = escapes_path.with_name(f"{escapes_path.name}.before-reclassify.{stamp}.bak")
            serial = 1
            while backup.exists():
                serial += 1
                backup = escapes_path.with_name(
                    f"{escapes_path.name}.before-reclassify.{stamp}-{serial}.bak"
                )
            backup.write_text(current, encoding="utf-8")
            report["backup"] = str(backup)
            out_lines: list[str] = []
            for line in current.splitlines():
                row = parse(line) if line.strip() else None
                decision = decisions.get(line) if row is not None and is_mine(row) else None
                if row is None or decision is None or not decision["touch"]:
                    out_lines.append(line)
                    continue
                if decision["changed"]:
                    row["classification"] = decision["after"]
                    row["rule"] = decision["rule"]
                    row["classified_at"] = now_iso
                    row["classified_from"] = decision["basis"]
                row["classifier"] = ESCAPE_CLASSIFIER_VERSION
                if decision["evidence"] is not None:
                    row["evidence"] = decision["evidence"]
                if decision["extras"] is not None:
                    # What the pull request shows now replaces what was kept before.
                    for key in ESCAPE_RECORD_EXTRAS:
                        row.pop(key, None)
                    row.update(decision["extras"])
                out_lines.append(json.dumps(row))
            present = {_int_or_zero(r.get("pr")) for r in map(parse, out_lines) if r and is_mine(r)}
            for record in additions:
                if record["pr"] not in present:
                    out_lines.append(json.dumps(record))
            text = "".join(f"{ln}\n" for ln in out_lines)
            _atomic_write_text(escapes_path, text)

    merged_total = len(merged_prs) + len(merged_issues)
    report["rate"] = {
        "escapes": len(escapes_merged),
        "escapes_not_merged": len(by_class["escape"] - escapes_merged),
        "follow_ups": len(by_class["follow_up"]),
        "not_escapes": len(by_class["not_escape"]),
        "merged_prs": merged_total,
        "rate_pct": round(100 * len(escapes_merged) / merged_total) if merged_total else 0,
    }
    # A sweep that read every merged pull request on record is noted in a file of its own,
    # also when it found nothing to add. Until then the Scorecard shows no escape rate: a
    # project that was never swept has no records, and that is not the same as no escapes.
    report["sweep_recorded"] = False
    if all_merged and not dry_run and not report["unreadable_prs"] and not report["gave_up"]:
        sweep_name = str(cli_attr("ESCAPE_SWEEP_FILE", ESCAPE_SWEEP_FILE))
        cli_attr("write_escape_sweep_file", write_escape_sweep_file)(
            escapes_path.with_name(sweep_name), remote.repo_slug, merged_total
        )
        report["sweep_recorded"] = True
    return report


def write_escape_sweep_file(
    marker: Path, repo_slug: str, merged_total: int, *, written_by: str = ""
) -> None:
    """Note that every merged pull request on record has been looked at for escapes."""
    marker.parent.mkdir(parents=True, exist_ok=True)
    note: dict[str, Any] = {
        "swept_at": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repo_slug": repo_slug,
        "merged_prs": merged_total,
        "classifier": ESCAPE_CLASSIFIER_VERSION,
    }
    if written_by:
        note["written_by"] = written_by
    tmp = marker.with_name(f".{marker.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(note, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, marker)


def project_has_no_merges_on_record(repo_root: Path) -> bool:
    """True when nothing in the project's runtime folder records a merge.

    Looks at the transition records, live and archived, and at the board history. A file
    that is there but cannot be read, or that holds a line that cannot be read, is not
    taken for "no merges": the answer is then False.
    """
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for name in ("archive.jsonl", "transitions.jsonl", "board_ledger.jsonl"):
        fpath = rt_dir / name
        if not fpath.exists():
            continue
        if not fpath.is_file():
            return False
        try:
            text = fpath.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        for ln in text.splitlines():
            try:
                row = json.loads(ln) if ln.strip() else None
            except json.JSONDecodeError:
                # A line that cannot be read may be a merge.
                return False
            if name != "board_ledger.jsonl" or not isinstance(row, dict):
                continue
            if row.get("merged") or _int_or_zero(row.get("gate")) == 6:
                return False
    merged_prs, merged_issues, _, _ = read_merge_records(repo_root)
    return not merged_prs and not merged_issues


# Written beside human_escapes.jsonl by a finished `escapes --reclassify --all-merged`.
ESCAPE_SWEEP_FILE = "escape_sweep.json"


def cmd_escapes(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = cli_attr("_runtime_context", _runtime_context)(args)
    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=False)

    if (
        args.dry_run or args.offline or args.all_merged or args.leave_unhandled
    ) and not args.reclassify:
        raise SystemExit(
            "escapes: --dry-run, --offline, --all-merged and --leave-unhandled are only "
            "for use with --reclassify"
        )
    if args.leave_unhandled and not args.all_merged:
        raise SystemExit("escapes: --leave-unhandled is only for use with --all-merged")
    if args.all_merged and args.offline:
        raise SystemExit(
            "escapes: --all-merged reads pull requests from the code host and cannot run --offline"
        )
    if args.reclassify and (
        args.mark_distilled is not None or args.set_cause is not None or args.cause
    ):
        raise SystemExit(
            "escapes: --reclassify cannot be combined with --mark-distilled, --set-cause or --cause"
        )
    if args.mark_distilled is not None and args.set_cause is not None:
        raise SystemExit(
            "escapes: give --mark-distilled or --set-cause, not both "
            "(--mark-distilled takes --cause too)"
        )
    for flag, value in (("--mark-distilled", args.mark_distilled), ("--set-cause", args.set_cause)):
        if value is not None and int(value) <= 0:
            raise SystemExit(f"escapes: {flag} needs a pull request number above 0")
    if getattr(args, "reclassify", False):
        report = cli_attr("reclassify_escapes", reclassify_escapes)(
            repo_root,
            cfg,
            remote,
            gh_cli,
            escapes_path,
            dry_run=bool(args.dry_run),
            offline=bool(args.offline),
            all_merged=bool(args.all_merged),
            leave_unhandled=bool(args.leave_unhandled),
        )
        # A real run that could not read every pull request has saved what it could. It
        # ends with a failure code so that the caller runs it again to finish the job.
        unfinished = bool(report.get("unreadable_prs")) and not report["dry_run"]
        if args.json:
            print(json.dumps(report, indent=2))
            return 3 if unfinished else 0
        for rec in report["records"]:
            if rec["changed"]:
                print(
                    f"PR #{rec['pr']}: {rec['before']} -> {rec['after']} ({rec['rule']})"
                    f" [from the {rec['basis']}]"
                )
            else:
                print(f"PR #{rec['pr']}: {rec['after']} ({rec['rule']}), unchanged")
        # A dry run saves nothing, so it says what would be added and what would change.
        dry = bool(report["dry_run"])
        for rec in report.get("added") or []:
            lead = "Would be added by the sweep" if dry else "Added by the sweep"
            print(f"{lead}: PR #{rec['pr']}: {rec['after']} ({rec['rule']})")
        if report.get("added"):
            how = "left to be handled" if args.leave_unhandled else "marked as already handled"
            count = len(report["added"])
            noun = "record" if count == 1 else "records"
            verb = "would be added" if dry else "added"
            print(f"{count} {noun} {verb} by the sweep and {how}.")
        if report.get("unreadable_prs"):
            print(
                "Could not be read from the code host: "
                + ", ".join(f"#{n}" for n in report["unreadable_prs"])
                + ". They were not swept; a stored record among them was judged from what it holds."
            )
            if report.get("gave_up"):
                give_up_after = int(cli_attr("ESCAPE_GIVE_UP_AFTER", ESCAPE_GIVE_UP_AFTER))
                print(
                    f"The code host did not answer for {give_up_after} pull requests in "
                    "a row, so reading stopped there and the rest were not asked for."
                )
            if unfinished:
                print(
                    "What could be classified was saved. Run the command again to finish: "
                    "each run only adds or re-checks what is missing."
                )
        if report.get("missing_prs"):
            print(
                "No longer on the code host: "
                + ", ".join(f"#{n}" for n in report["missing_prs"])
                + ". Nothing to sweep there; a stored record among them was judged "
                "from what it holds."
            )
        rate = report["rate"]
        stored = len(report["records"])
        noun = "stored record" if stored == 1 else "stored records"
        if dry:
            print(
                f"{report['changed']} of {stored} {noun} would change (dry run: nothing was saved)."
            )
        else:
            print(f"{report['changed']} of {stored} {noun} changed.")
        if report.get("sweep_recorded"):
            print(
                "Every merged pull request on record has been swept, so the Scorecard now "
                "shows the escape rate."
            )
        if report.get("backup"):
            print(f"The file as it was before this save is kept as {report['backup']}")
        if report["unreadable_lines"]:
            print(
                f"{report['unreadable_lines']} lines could not be read and were left as they are."
            )
        if rate["merged_prs"]:
            print(
                f"Human escapes: {rate['escapes']} of {rate['merged_prs']} merged PRs "
                f"({rate['rate_pct']}%)"
            )
        else:
            print(f"Human escapes: {rate['escapes']} (no merged PRs on record, so no rate)")
        if rate["escapes_not_merged"]:
            one = rate["escapes_not_merged"] == 1
            print(
                f"{rate['escapes_not_merged']} more on "
                f"{'a pull request' if one else 'pull requests'} with no merge on record "
                "(not in the rate)."
            )
        print(
            f"Follow-ups after an approval: {rate['follow_ups']} (not in the rate). "
            f"Not escapes: {rate['not_escapes']}."
        )
        return 3 if unfinished else 0

    if args.cause and args.mark_distilled is None and args.set_cause is None:
        raise SystemExit("escapes: --cause is for use with --mark-distilled or --set-cause")
    if args.set_cause is not None and not args.cause:
        raise SystemExit("escapes: --set-cause needs --cause code or --cause process")
    if args.mark_distilled is not None or args.set_cause is not None:
        marking = args.mark_distilled is not None
        target_pr = int(args.mark_distilled if marking else args.set_cause)
        if not escapes_path.is_file():
            payload = {"updated": False, "pr": target_pr, "escape": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            else:
                print(f"No human_escapes.jsonl found for PR #{target_pr}.")
            return 0

        matched: dict[str, Any] | None = None
        now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
        with _dedicated_file_lock(escapes_path):
            # Only the matching record is rewritten; every other line, readable or
            # not, is written back as it was.
            out_lines: list[str] = []
            existing_lines = (
                escapes_path.read_text(encoding="utf-8").splitlines()
                if escapes_path.is_file()
                else []
            )
            for ln in existing_lines:
                try:
                    obj = json.loads(ln) if ln.strip() else None
                except json.JSONDecodeError:
                    obj = None
                same_repo = isinstance(obj, dict) and (
                    not remote.repo_slug
                    or not obj.get("repo_slug")
                    or obj.get("repo_slug") == remote.repo_slug
                )
                if isinstance(obj, dict) and same_repo and _int_or_zero(obj.get("pr")) == target_pr:
                    if marking:
                        obj["distilled"] = True
                        obj["distilled_at"] = now_iso
                    if args.cause:
                        # Whether the escape was about the code or about the process
                        # (wrong base branch, a stacked pull request, a merge conflict).
                        obj["cause"] = args.cause
                    matched = obj
                    out_lines.append(json.dumps(obj))
                else:
                    out_lines.append(ln)
            if matched is not None:
                _atomic_write_text(escapes_path, "".join(f"{ln}\n" for ln in out_lines))

        payload = {"updated": matched is not None, "pr": target_pr, "escape": matched}
        if args.json:
            print(json.dumps(payload, indent=2))
        elif matched is not None and marking:
            cause_note = f" Cause: {args.cause}." if args.cause else ""
            print(f"Marked human escape on PR #{target_pr} as distilled.{cause_note}")
        elif matched is not None:
            print(f"Set the cause of the human escape on PR #{target_pr} to {args.cause}.")
        else:
            print(f"No captured escape found for PR #{target_pr}.")
        return 0

    rows_out: list[dict[str, Any]] = []
    if escapes_path.is_file():
        for ln in escapes_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("distilled"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching human review escapes.")
    else:
        for r in rows_out:
            status = "distilled" if r.get("distilled") else "UNDISTILLED"
            print(
                f"PR #{r.get('pr')} (#{r.get('issue') or '-'}, {r.get('area') or 'unscoped'}) "
                f"[{r.get('classification') or 'not re-checked'}] "
                f"{'cause=' + str(r.get('cause')) + ' ' if r.get('cause') else ''}"
                f"[{status}] reviewers={r.get('human_reviewers', [])} "
                f"files={r.get('fix_files', [])}"
            )
    return 0


AGENT_COMMENT_MARKER_RE = re.compile(
    r"(?-i:^ORIGIN:\s*[A-Z][A-Z_]+)"
    r"|^\s{0,3}#{1,6}\s*(?:Adversarial\s+Review|Test\s+Review|Fix\s+Round|Bot\s+PR\s+Assessment)"
    r"|^\s*<!--\s*swarm-coordinator:reading-guide\s*-->"
    r"|^\s*<!--\s*guided-pr-review-link\s*-->",
    re.IGNORECASE | re.MULTILINE,
)
HUMAN_ACTION_PHRASE_RE = re.compile(
    r"\bchanges?\s+requested\b|\bneeds?\s+an?\s+update\b|\bbefore\s+merg(?:e|ing)\b|"
    r"\bplease\s+fix\b|\bmust\s+fix\b|\bblocking\b",
    re.IGNORECASE,
)

# What a human escape record is classified as. An escape is human review feedback, after
# the pull request was marked ready, that led to more work. A follow-up is a commit that
# came after an approval: it is recorded and kept out of the headline rate.
ESCAPE_CLASSIFIER_VERSION = 3
_ESCAPE_RANK = {"escape": 3, "follow_up": 2, "not_escape": 1}
_NEGATION_BEFORE_RE = re.compile(
    r"(?:\b(?:no|not|non|none|never|nothing|without|zero)\b|n't)(?:\W+\w+){0,4}\W*$",
    re.IGNORECASE,
)
_NEGATION_AFTER_RE = re.compile(r"\W*(?:none|nothing|no|n/a|0)\b", re.IGNORECASE)
_APPROVAL_OPENING_RE = re.compile(
    r"^(?:approved|approving|approve|lgtm|looks\s+good|ship\s+it)\b", re.IGNORECASE
)
_APPROVAL_CONDITION_RE = re.compile(
    r"\b(?:once|after|when|if|but|pending|except|until|unless|provided|however|though|"
    r"just|fix|needs?|should|must)\b",
    re.IGNORECASE,
)


def _asks_for_change(text: str) -> bool:
    """Action wording such as "please fix" or "blocking", unless it is negated.

    "non-blocking", "not blocking", "no changes requested", "nothing needs an update before
    merge" and "Blocking: none" say the opposite of the words they hold. A phrase is negated
    by a negating word shortly before it in the same clause, or by "none" right after it. A
    negating word elsewhere does not cancel a request: "the lock is not released, please
    fix" asks for a change. This is only a hint that a person is waiting for a change:
    wording alone never makes an escape.
    """
    for sentence in re.split(r"[.!?;\n]+", text):
        for m in HUMAN_ACTION_PHRASE_RE.finditer(sentence):
            clause = re.split(r"[,:(]|\s[-\u2013\u2014]\s", sentence[: m.start()])[-1]
            if _NEGATION_BEFORE_RE.search(clause):
                continue
            if _NEGATION_AFTER_RE.match(sentence[m.end() :]):
                continue
            return True
    return False


def _is_approval_text(body: str) -> bool:
    """An approval written as a comment: it opens with an approval word and asks for nothing.

    On a single-owner project the owner cannot approve their own pull request, so the
    approval arrives as a plain comment. "LGTM once the check is added", "Looks good, just
    fix the null check" and "LGTM. Please fix the typo before merging" are not approvals.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    first = re.sub(r"^[\W_]+", "", lines[0]) if lines else ""
    if not _APPROVAL_OPENING_RE.match(first):
        return False
    sentence = re.split(r"(?<=[.!?])\s", first, maxsplit=1)[0]
    if _APPROVAL_CONDITION_RE.search(sentence):
        return False
    return not _asks_for_change(" ".join(" ".join(lines).split()))


_READY_TO_MERGE_RE = re.compile(r"\bready\s+(?:to|for)\s+merge\b", re.IGNORECASE)
_READY_HELD_BACK_RE = re.compile(
    r"(?:\b(?:no|not|non|never|nearly|almost|isn't|hardly)\b|n't)(?:\W+\w+){0,3}\W*$",
    re.IGNORECASE,
)
_NO_CHANGE_NOTE_RE = re.compile(
    r"\b(?:no|without|zero)\s+(?:\w+\s+){0,2}"
    r"(?:changes?|corrections?|fix(?:es)?|nits?|comments?|notes?|edits?|updates?|concerns?)"
    r"(?:\s+(?:needed|required|requested|left))?\b",
    re.IGNORECASE,
)
_READY_QUALIFIER_RE = re.compile(
    r"\b(?:corrections?|changes?|fix(?:es|ed)?|nits?|tweaks?|edits?|updates?|comments?|"
    r"notes?|suggestions?|concerns?|with|after|once|when|if|but|except|pending|until|"
    r"unless|minus|modulo|one|two|three|few|small|minor|too|early|prematurely|yet|"
    r"wrongly|mistakenly)\b",
    re.IGNORECASE,
)
_NOTHING_TO_DO_RE = re.compile(r"\bnothing\s+(?:to|needs?|needed|left)\b[^.!?;]*", re.IGNORECASE)
# Wording under a "ready to merge" title that asks for work, checked sentence by sentence.
_READY_BODY_REQUEST_RE = re.compile(
    r"\bplease\b|\b(?:must|needs?|ha(?:s|ve)\s+to|ought\s+to)\b|"
    r"\bshould\s+(?:be\s+)?(?:fix|chang|add|remov|renam|updat|correct|handl|us|mov|drop)\w*|"
    r"\b(?:corrections?|nits?|typos?|todo)\b|"
    r"\bbefore\s+(?:merg\w+|this\s+(?:goes|lands))\b|\bfirst\W*$|"
    r"^\W*(?:fix|add|remove|rename|change|correct|update|replace|move|drop|revert|handle|"
    r"use|make|ensure|split|delete|restore)\b|"
    r"^\W*(?:check|test)\s+(?:the|that|this|these|those|an?|for|with|it|whether|if|how)\b",
    re.IGNORECASE,
)


# A code span opens and closes with backtick runs of the same length.
_INLINE_CODE_RE = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)")
# Prose inside what looks like a code span: a word, a question mark, then more words.
# Backticks that do not pair up as the writer meant must not hide a question.
_PROSE_QUESTION_IN_CODE_RE = re.compile(r"\w\?\s+\S")
_WEB_ADDRESS_RE = re.compile(r"(?:\bhttps?://|\bwww\.)[^\s<>]+", re.IGNORECASE)
# A "?" that opens a query string, "?source=" or "?page=2", has a name and "=" after it.
_QUESTION_MARK_RE = re.compile(r"\?(?![A-Za-z0-9_.\-\[\]%]*=)")


def _without_code_and_addresses(text: str) -> str:
    """The text with inline code and web addresses blanked out.

    Punctuation that closes the sentence after a web address is kept: in "did you open
    https://example.com/items?page=2?" the last "?" belongs to the sentence.
    """

    def keep_closing_punctuation(m: re.Match[str]) -> str:
        address = m.group(0)
        return " " + address[len(address.rstrip("?.,;:!)]}\"'*_")) :]

    def blank_code(m: re.Match[str]) -> str:
        return m.group(0) if _PROSE_QUESTION_IN_CODE_RE.search(m.group(2)) else " "

    return _WEB_ADDRESS_RE.sub(keep_closing_punctuation, _INLINE_CODE_RE.sub(blank_code, text))


def _asks_a_question(text: str) -> bool:
    """True when the text holds a "?" that a person wrote as a question mark.

    A "?" inside inline code, inside a web address, or at the start of a bare query string
    such as "?source=" is not a question.
    """
    return bool(_QUESTION_MARK_RE.search(_without_code_and_addresses(text)))


def _text_under_title_asks_for_work(body: str) -> bool:
    """True when the text under a review's first line asks for something to be done.

    Wider than `_asks_for_change`, and used only to hold back an approval read from a
    "ready to merge" title: "Please add a test", "Fix the typo first", "One small
    correction: ..." and "the empty cart case needs a test" all ask for work, and so does
    any question (see `_asks_a_question` for what counts as one). "Nothing to change" and
    "No nits" do not. A defect stated with none of these words is not caught.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    for line in lines[1:]:
        if _asks_a_question(line):
            # A question under the verdict waits for an answer or a change.
            return True
        for sentence in re.split(r"[.!;]+(?:\s|$)", line):
            cleaned = _NOTHING_TO_DO_RE.sub(" ", _NO_CHANGE_NOTE_RE.sub(" ", sentence)).strip()
            if cleaned and _READY_BODY_REQUEST_RE.search(cleaned):
                return True
    return False


def _title_says_ready_to_merge(body: str) -> bool:
    """The first line of a review says "ready to merge" and holds nothing back.

    An owner who reviews their own pull request cannot approve it formally, so the verdict
    is in the title of a plain comment review. "Not ready to merge", "Ready to merge once
    the test is added" and "Ready to merge, one small correction" are not approvals. Only
    the first line the reviewer wrote is read: the words further down do not make a title.
    A question ("Ready to merge?") and a complaint ("marked ready to merge too early") are
    not approvals either.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    if not lines:
        return False
    if _asks_a_question(lines[0]):
        return False
    # Every word of the title counts, also inside inline code or a web address: "`not`
    # ready to merge" and "ready to merge (`1 nit`)" are not approvals.
    title = lines[0]
    m = _READY_TO_MERGE_RE.search(title)
    if not m or _READY_HELD_BACK_RE.search(title[: m.start()]):
        return False
    if _APPROVAL_CONDITION_RE.search(title[: m.start()]):
        return False
    if re.search(r"\b(?:marked|flagged|called|yet)\b", title[: m.start()], re.IGNORECASE):
        return False
    tail = _NO_CHANGE_NOTE_RE.sub(" ", title[m.end() :])
    return not _READY_QUALIFIER_RE.search(tail) and not _APPROVAL_CONDITION_RE.search(tail)


def _is_worker_comment(body: str) -> bool:
    """A comment a worker wrote: a review verdict, a fix-round note or another marked note.

    Workers post under the owner's login on a single-owner project, so the login cannot
    tell them apart. The review verdict parser can: anything it reads as a review is a
    worker's.
    """
    if AGENT_COMMENT_MARKER_RE.search(body):
        return True
    # A status note opens with one of the plugin's own event words, such as
    # "TESTS_APPROVED @ abc1234" or "[#12] TAKEOVER PR #12".
    first = next((ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()), "")
    word = re.match(r"(?:\[#?\d+\]\s*)?[\W_]*([A-Z][A-Z0-9_]+)\b", first)
    if word and word.group(1) in TRANSITION_EVENTS:
        # People do not type TESTS_APPROVED. They do start sentences with MERGED or BOUNCE:
        # a plain event word is a status note only when no sentence follows it.
        rest = first[word.end() :]
        if "_" in word.group(1) or len(re.findall(r"\b[a-z]{2,}\b", rest)) <= 1:
            return True
    try:
        return bool(parse_review_sections(body, "adversarial"))
    except Exception:  # noqa: BLE001 - a comment the parser cannot read is not a review
        return False


def workers_share_owner_login_setting(cfg: dict[str, Any]) -> bool | None:
    """The `workers_post_as_owner` setting: true, false, or None to decide per pull request."""
    value = cfg.get("workers_post_as_owner")
    return value if isinstance(value, bool) else None


def classify_escape_evidence(evidence: list[dict[str, Any]]) -> tuple[str, str]:
    """Decide from the facts about each human comment or review. Returns (class, rule).

    The rules, in order:
    1. a review that asks for changes is an escape;
    2. feedback that is not an approval, followed by a new commit that is not a merge of
       the base branch, is an escape;
    3. an approval is not an escape, and a commit after it is a follow-up.
    Wording alone decides nothing: a request with no commit after it has led to no work.
    """
    if any(str(e.get("state") or "") == "CHANGES_REQUESTED" for e in evidence):
        return "escape", "changes_requested"
    feedback = [e for e in evidence if not e.get("approval")]
    if any(e.get("followed_by_fix") for e in feedback):
        return "escape", "comment_then_commit"
    if any(e.get("approval") and e.get("followed_by_fix") for e in evidence):
        return "follow_up", "commit_after_approval"
    return "none", ""


def detect_post_ready_human_feedback(
    pr: dict[str, Any],
    *,
    author_login: str,
    owner_login: str,
    bot_logins: set[str],
    ready_at: datetime | None,
    head_committed_at: datetime | None,
    head_is_merge_sync: bool,
    commits: list[Any] | None = None,
    merged_at: datetime | None = None,
    workers_share_owner_login: bool | None = None,
    head_oid: str = "",
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Callable[[], str] | None = None,
    require_trusted: bool = True,
) -> dict[str, Any]:
    """Classify what people said on a pull request after it was marked ready.

    Workers and the owner can share one login. That is taken to be so when the pull request
    was opened under the owner's login, unless `workers_share_owner_login` says otherwise
    (the `workers_post_as_owner` setting). A plain comment from a shared login may be a
    worker's, so it is never feedback: the owner's feedback then counts only as a review
    with text or as the comment that opens an inline thread.

    Looks at reviews, comments and inline comments left after the Ready flip by a person:
    not a bot, not a worker (see `_is_worker_comment`), and not the pull request's author
    unless the author is the project owner. `commits` are the pull request's commits as
    `pr_commit_facts` gives them, or as (time, is a merge) pairs; when only the head commit
    is known, pass it as `head_committed_at` and `head_is_merge_sync`. The result's
    `classification` is "escape", "follow_up" or "none" (see `classify_escape_evidence`
    for the rules), and `detected` is true for an escape only.

    A following commit is a commit on the pull request's own line that is not a merge. A
    commit that came in by a merge, of the base branch or of the branch the pull request is
    stacked on, is not a fix to this pull request. Where it cannot be told how a commit
    came in, the commit counts, as it did before, and the evidence says it was not checked.
    """
    out: dict[str, Any] = {
        "detected": False,
        "reviewers": [],
        "comments": [],
        "detection": "",
        "classification": "none",
        "rule": "",
        "evidence": [],
        "pending_request": False,
        "review_at": "",
        "fix": {},
    }
    if ready_at is None:
        return out
    owner = owner_login.strip()
    shared_login = (
        bool(owner) and author_login == owner
        if workers_share_owner_login is None
        else bool(workers_share_owner_login)
    )
    commit_list: list[dict[str, Any]] = []
    for entry in commits or []:
        if isinstance(entry, dict):
            commit_list.append(entry)
        else:
            commit_list.append(
                {"oid": "", "at": entry[0], "is_merge": bool(entry[1]), "via_merge": None}
            )
    if not commit_list and head_committed_at is not None:
        commit_list = [
            {
                "oid": str(head_oid or ""),
                "at": head_committed_at,
                "is_merge": bool(head_is_merge_sync),
                "via_merge": None,
            }
        ]
    fix_commits = sorted(
        (
            c
            for c in commit_list
            if c.get("at") is not None
            and not c.get("is_merge")
            and c.get("via_merge") is not True
            and (merged_at is None or c["at"] <= merged_at)
        ),
        key=lambda c: c["at"],
    )

    eff_trusted = (
        {str(x).strip().lower() for x in trusted_logins if str(x).strip()}
        if trusted_logins is not None
        else set()
    )
    if owner:
        eff_trusted.add(owner.lower())

    candidates: list[
        tuple[str, str, str, dict[str, Any], str, str, datetime | None, str | None, int | None]
    ] = []
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        r_author_obj = rev.get("author") or {}
        candidates.append(
            (
                "review",
                str(r_author_obj.get("login") or ""),
                str(r_author_obj.get("__typename") or r_author_obj.get("type") or ""),
                rev,
                str(rev.get("state") or "").upper(),
                str(rev.get("body") or ""),
                parse_iso_timestamp(rev.get("submittedAt")),
                None,
                None,
            )
        )
    for cm in (pr.get("comments") or {}).get("nodes") or []:
        c_author_obj = cm.get("author") or {}
        candidates.append(
            (
                "comment",
                str(c_author_obj.get("login") or ""),
                str(c_author_obj.get("__typename") or c_author_obj.get("type") or ""),
                cm,
                "",
                str(cm.get("body") or ""),
                parse_iso_timestamp(cm.get("createdAt")),
                None,
                None,
            )
        )
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        # Only the comment that opens an inline thread is feedback. Replies are discussion
        # of it: a reply under the owner's login in a thread a review bot opened is triage
        # of the bot's finding, not a person's review.
        for cm in (((th.get("comments") or {}).get("nodes")) or [])[:1]:
            t_author_obj = cm.get("author") or {}
            candidates.append(
                (
                    "inline",
                    str(t_author_obj.get("login") or ""),
                    str(t_author_obj.get("__typename") or t_author_obj.get("type") or ""),
                    cm,
                    # The state of the review this note was sent with, when the code host
                    # told us. An inline note has no verdict of its own.
                    "WITH_" + str((cm.get("pullRequestReview") or {}).get("state") or "").upper(),
                    str(cm.get("body") or ""),
                    parse_iso_timestamp(cm.get("createdAt")),
                    th.get("path") if th.get("path") is not None else cm.get("path"),
                    th.get("line") if th.get("line") is not None else cm.get("line"),
                )
            )

    items: list[dict[str, Any]] = []
    for kind, login, author_type, raw_item, state, body, when, path, line in candidates:
        text = " ".join(body.split())
        sent_with_approval = state == "WITH_APPROVED"
        if state.startswith("WITH_"):
            state = ""
        verdict_review = state in {"APPROVED", "CHANGES_REQUESTED"}
        if not login or when is None or when <= ready_at or (not text and not verdict_review):
            continue
        if merged_at is not None and when > merged_at:
            continue
        if shared_login and login == owner and kind == "comment":
            continue
        if _is_bot_login(
            login, bot_logins, author_type=author_type, require_allowlist=False
        ) or _is_worker_comment(body):
            continue
        if require_trusted and not is_trusted_author(
            raw_item, trusted_logins=eff_trusted, viewer_resolver=viewer_resolver
        ):
            continue
        # The PR author only counts when they are the configured repo owner (solo-owner mode).
        if login == author_login and login != owner:
            continue
        asks = _asks_for_change(text)
        approval_basis = ""
        if state == "APPROVED":
            approval_basis = "review state"
        elif sent_with_approval:
            approval_basis = "sent with an approval"
        elif state != "CHANGES_REQUESTED" and _is_approval_text(body):
            approval_basis = "wording"
        elif (
            # Only a review by the pull request's own author, who is the project owner:
            # the code host stores that review as a comment review whatever it says.
            kind == "review"
            and state != "CHANGES_REQUESTED"
            and bool(owner)
            and login == owner
            and login == author_login
            and not asks
            and _title_says_ready_to_merge(body)
            and not _text_under_title_asks_for_work(body)
        ):
            approval_basis = "title says ready to merge"
        approval = bool(approval_basis)
        items.append(
            {
                "kind": kind,
                "author": login,
                "state": state,
                "when": when,
                "approval": approval,
                "approval_basis": approval_basis,
                "asks_for_change": bool(not approval and asks),
                "text": text,
                "path": path,
                "line": line,
            }
        )
    items.sort(key=lambda it: it["when"])

    grace = timedelta(seconds=60)
    for it in items:
        # The first commit that answers this item, when there is one.
        if it["approval"]:
            answers = [c for c in fix_commits if c["at"] > it["when"]]
        else:
            # A commit answers this feedback unless the same person approved in between:
            # then the commit followed the approval, and notes sent with an approval
            # belong to it.
            answers = [
                c
                for c in fix_commits
                if c["at"] > it["when"]
                and not any(
                    a["approval"]
                    and a["author"] == it["author"]
                    and it["when"] - grace <= a["when"] <= c["at"]
                    for a in items
                )
            ]
        it["fix"] = answers[0] if answers else None
        it["followed_by_fix"] = bool(answers)

    evidence: list[dict[str, Any]] = []
    for it in items:
        entry: dict[str, Any] = {
            "kind": it["kind"],
            "author": it["author"],
            "state": it["state"],
            "at": it["when"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "approval": it["approval"],
            "approval_basis": it["approval_basis"],
            "asks_for_change": it["asks_for_change"],
            "followed_by_fix": it["followed_by_fix"],
        }
        if it["fix"] is not None:
            # The commit that followed, so the record can be checked without the code
            # host. `fix_commit_checked` is true when the commit is known to be on the
            # pull request's own line, and false when that could not be told.
            entry["fix_commit"] = str(it["fix"].get("oid") or "")
            entry["fix_commit_at"] = it["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ")
            entry["fix_commit_checked"] = it["fix"].get("via_merge") is False
        evidence.append(entry)
    classification, rule = classify_escape_evidence(evidence)
    out["evidence"] = evidence
    out["classification"] = classification
    out["rule"] = rule
    # A person asked for a change and no commit has answered yet. Shown on the open pull
    # request; it becomes an escape when the fix lands.
    out["pending_request"] = bool(
        classification == "none"
        and any(it["asks_for_change"] and not it["followed_by_fix"] for it in items)
    )
    # The review the answer rests on, for looking up what the agents had said before it.
    out["review_at"] = evidence[0]["at"] if evidence else ""
    out["fix"] = {}
    if classification == "none":
        return out
    if rule == "changes_requested":
        deciding = [it for it in items if it["state"] == "CHANGES_REQUESTED" or not it["approval"]]
    elif rule == "comment_then_commit":
        deciding = [it for it in items if not it["approval"] and it["followed_by_fix"]]
    else:
        deciding = [it for it in items if it["approval"] and it["followed_by_fix"]]
    # The review the answer rests on: the first request for changes, or the first item
    # that a commit answered.
    if rule == "changes_requested":
        resting_on = [it for it in items if it["state"] == "CHANGES_REQUESTED"]
    else:
        resting_on = deciding
    if resting_on:
        out["review_at"] = resting_on[0]["when"].strftime("%Y-%m-%dT%H:%M:%SZ")
    first_fixed = next((it for it in resting_on if it["fix"] is not None), None)
    if first_fixed is not None:
        out["fix"] = {
            "commit": str(first_fixed["fix"].get("oid") or ""),
            "at": first_fixed["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "checked": first_fixed["fix"].get("via_merge") is False,
        }
    comments: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for it in deciding:
        sig = (it["author"], it["text"][:200])
        if it["text"] and sig not in seen:
            seen.add(sig)
            comments.append(
                {
                    "author": it["author"],
                    "path": it["path"],
                    "line": it["line"],
                    "body": it["text"][:500],
                }
            )
    out.update(
        {
            "detected": classification == "escape",
            "reviewers": sorted({it["author"] for it in deciding}),
            "comments": comments,
            "detection": rule,
        }
    )
    return out


def auto_record_human_escape(
    repo_root: Path,
    repo_slug: str,
    *,
    pr_num: int,
    issue_num: int | None,
    title: str,
    area: str,
    head_oid: str,
    adv_lgtm_oid: str,
    reviewers: list[str],
    comments: list[dict[str, Any]],
    fix_files: list[str],
    detection: str,
    classification: str = "escape",
    rule: str = "",
    evidence: list[dict[str, Any]] | None = None,
    extras: dict[str, Any] | None = None,
) -> bool:
    """Add or extend the human_escapes.jsonl row for a PR. Returns True when the file changed.

    `extras` are the deciding commit and the agent approval before the review (see
    `escape_record_extras`); they are saved with the classification they belong to.

    A row's classification only ever rises: a pull request seen as an escape stays one when
    a later look, after the approval, would call the newest commit a follow-up.
    """
    escapes_path = _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    now_iso = cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ")
    with _dedicated_file_lock(escapes_path):
        # Every other line is written back as it was, readable or not.
        rows: list[str] = []
        prev: dict[str, Any] | None = None
        existing_lines = (
            escapes_path.read_text(encoding="utf-8").splitlines() if escapes_path.is_file() else []
        )
        for ln in existing_lines:
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                obj = None
            if (
                isinstance(obj, dict)
                and (not obj.get("repo_slug") or obj.get("repo_slug") == repo_slug)
                and _int_or_zero(obj.get("pr")) == pr_num
            ):
                prev = obj
            else:
                rows.append(ln)
        prev_comments = list((prev or {}).get("reviewer_comments") or [])
        known = {(str(c.get("author")), str(c.get("body"))[:200]) for c in prev_comments}
        new_comments = [
            c for c in comments if (str(c.get("author")), str(c.get("body"))[:200]) not in known
        ]
        merged_reviewers = sorted({*((prev or {}).get("human_reviewers") or []), *reviewers})
        prev_class = str((prev or {}).get("classification") or "")
        keep_prev = _ESCAPE_RANK.get(prev_class, 0) >= _ESCAPE_RANK.get(classification, 0)
        if (
            prev is not None
            and not new_comments
            and merged_reviewers == sorted(prev.get("human_reviewers") or [])
            and keep_prev
        ):
            return False
        record: dict[str, Any] = {
            **(prev or {}),
            "ts": (prev or {}).get("ts") or now_iso,
            "updated_at": now_iso,
            "repo_slug": repo_slug,
            "pr": pr_num,
            "issue": (prev or {}).get("issue") or issue_num,
            "title": title or str((prev or {}).get("title") or ""),
            "area": (prev or {}).get("area") or area,
            "dev_model": str((prev or {}).get("dev_model") or ""),
            "adv_model": str((prev or {}).get("adv_model") or ""),
            "human_reviewers": merged_reviewers,
            "adv_lgtm_oid": (prev or {}).get("adv_lgtm_oid") or adv_lgtm_oid,
            "merged_head_oid": head_oid,
            "reviewer_comments": [*prev_comments, *new_comments],
            "fix_files": sorted({*((prev or {}).get("fix_files") or []), *fix_files}),
            "distilled": bool((prev or {}).get("distilled", False)),
            "auto_detected": bool((prev or {}).get("auto_detected", prev is None)),
            "detection": detection or str((prev or {}).get("detection") or ""),
            "classification": prev_class if keep_prev else classification,
            "rule": str((prev or {}).get("rule") or "") if keep_prev else rule,
            "classifier": ESCAPE_CLASSIFIER_VERSION,
            "evidence": (
                list((prev or {}).get("evidence") or []) if keep_prev else list(evidence or [])
            ),
        }
        if not keep_prev:
            for key in ESCAPE_RECORD_EXTRAS:
                record.pop(key, None)
            record.update(extras or {})
        rows.append(json.dumps(record))
        _atomic_write_text(escapes_path, "".join(f"{row}\n" for row in rows))
        return True
