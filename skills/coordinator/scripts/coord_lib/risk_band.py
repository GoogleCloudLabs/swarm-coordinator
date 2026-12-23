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

"""Fixed-threshold pull request risk band evaluation and Ready-time log persistence."""

from __future__ import annotations

import fcntl
import json
import os
import re
from pathlib import Path
from typing import Any

from coord_lib import cli_attr
from coord_lib.config import (
    BOUNCE_ORIGIN_BUCKETS,
    DEFAULT_RUNTIME_REL,
    _strip_dot_slash,
    _utc_now,
    _view_only,
)
from coord_lib.escapes import _int_or_zero, classify_stored_escape
from coord_lib.models import _classify_vendor_and_tier, _read_runtime_members
from coord_lib.scorecard_ops import choose_area_label, infer_area_slug
from coord_lib.transitions import _transitions_file_path
from coord_lib.verdicts import (
    configured_trusted_logins,
    resolve_viewer_login,
    summarize_adversarial_reviews,
)
from coord_lib.worktrees_gates import _read_gate_receipt_map

# Fixed cross-project thresholds (never read from coordinator.json).
SOURCE_LINES_HIGH = 500
SOURCE_LINES_MEDIUM_MIN = 200
ADV_ROUNDS_HIGH = 3
ADV_ROUNDS_MEDIUM = 2
BOUNCES_HIGH = 1
AREA_ESCAPE_RATE_MEDIUM_PCT = 15
AREA_ESCAPE_MIN_MERGED_PRS = 10
RISK_BANDS_FILENAME = "risk_bands.jsonl"
RISK_BAND_VALUES: tuple[str, ...] = ("Low", "Medium", "High", "Unknown")

_UNSET_MODEL_RE = re.compile(
    r"^(?:auto|automatic|inherit|inherited|default|unknown|none)$",
    re.IGNORECASE,
)
_UNSET_LABEL_RE = re.compile(
    r"(?:\((?:auto|automatic|inherit|inherited|default)\)\s*$|^host default\b)",
    re.IGNORECASE,
)
_WORKER_HANDLE_RE = re.compile(
    r"^(dev|adv-rev|adv-rerev)-(\d+(?:-\d+)*)(?:-r\d+)?$",
    re.IGNORECASE,
)


def _risk_bands_file_path(repo_root: Path, *, ensure_dir: bool = True) -> Path:
    rt = repo_root / DEFAULT_RUNTIME_REL
    if ensure_dir and not _view_only():
        rt.mkdir(parents=True, exist_ok=True)
    return (rt / RISK_BANDS_FILENAME).resolve()


def _read_jsonl_dicts(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    try:
        for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                rows.append(obj)
    except OSError:
        return []
    return rows


def _read_board_ledger_rows(repo_root: Path, repo_slug: str = "") -> list[dict[str, Any]]:
    ledger_path = (repo_root / DEFAULT_RUNTIME_REL / "board_ledger.jsonl").resolve()
    rows: list[dict[str, Any]] = []
    for obj in _read_jsonl_dicts(ledger_path):
        if "ledgerFormat" in obj and "issue" not in obj:
            continue
        if repo_slug and obj.get("repoSlug") and str(obj.get("repoSlug")) != repo_slug:
            continue
        rows.append(obj)
    return rows


def _normalize_coarse_family(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text or _UNSET_MODEL_RE.match(text) or _UNSET_LABEL_RE.search(text):
        return ""
    vendor, _tier, _rank = _classify_vendor_and_tier(text)
    if vendor in {"Claude", "Gemini", "OpenAI"}:
        return vendor
    return ""


def _worker_handle_tokens(name: str) -> tuple[str, list[int]]:
    """Return ('dev'|'adv'|'', integer tokens) for exact worker handle names."""
    match = _WORKER_HANDLE_RE.match(str(name or "").strip())
    if not match:
        return "", []
    prefix = match.group(1).lower()
    kind = "dev" if prefix == "dev" else "adv"
    tokens = [_int_or_zero(seg) for seg in match.group(2).split("-") if _int_or_zero(seg) > 0]
    return kind, tokens


def _resolve_model_family_pairing(
    repo_root: Path,
    repo_slug: str,
    pr_num: int,
    issue_num: int | None,
    *,
    dev_model_override: str = "",
    adv_model_override: str = "",
) -> tuple[str, str]:
    dev_family = _normalize_coarse_family(dev_model_override)
    adv_family = _normalize_coarse_family(adv_model_override)

    # Check members.json first for active worker assignments, then board_ledger.jsonl.
    members = _read_runtime_members(repo_root)
    if members:
        target_nums: list[int] = []
        if issue_num is not None and issue_num > 0:
            target_nums.append(issue_num)
        if pr_num > 0 and pr_num not in target_nums:
            target_nums.append(pr_num)

        exact_dev = ""
        exact_adv = ""
        bundle_dev = ""
        bundle_adv = ""
        for name, rec in members.items():
            if not isinstance(rec, dict):
                continue
            model_val = rec.get("applied_model") or rec.get("model") or rec.get("desired_model")
            fam = _normalize_coarse_family(model_val)
            if not fam:
                continue
            kind, tokens = _worker_handle_tokens(name)
            if not kind or not tokens:
                continue
            is_exact = any(tokens == [t] for t in target_nums)
            is_bundle = any(t in tokens for t in target_nums)
            if not is_bundle:
                continue
            if kind == "dev":
                if is_exact and not exact_dev:
                    exact_dev = fam
                elif not bundle_dev:
                    bundle_dev = fam
            elif kind == "adv":
                if is_exact and not exact_adv:
                    exact_adv = fam
                elif not bundle_adv:
                    bundle_adv = fam

        if not dev_family:
            dev_family = exact_dev or bundle_dev
        if not adv_family:
            adv_family = exact_adv or bundle_adv

    if not dev_family or not adv_family:
        for row in _read_board_ledger_rows(repo_root, repo_slug):
            row_iss = _int_or_zero(row.get("issue"))
            row_pr = _int_or_zero(row.get("prNumber"))
            if not (
                (pr_num > 0 and row_pr == pr_num)
                or (issue_num is not None and issue_num > 0 and row_iss == issue_num)
            ):
                continue
            if not dev_family:
                dev_family = _normalize_coarse_family(row.get("devFamily") or row.get("devModel"))
            if not adv_family:
                adv_family = _normalize_coarse_family(row.get("advFamily") or row.get("advModel"))
            if dev_family and adv_family:
                break

    return dev_family, adv_family


def _all_transition_records(repo_root: Path) -> list[dict[str, Any]]:
    rt = repo_root / DEFAULT_RUNTIME_REL
    archive_rows = [
        r
        for r in _read_jsonl_dicts((rt / "archive.jsonl").resolve())
        if str(r.get("archive_kind") or "transition") == "transition"
    ]
    tx_path = _transitions_file_path(repo_root, None)
    return [*archive_rows, *_read_jsonl_dicts(tx_path)]


def _positive_non_bool_int(value: Any) -> int:
    if isinstance(value, (bool, float)):
        return 0
    parsed = _int_or_zero(value)
    return parsed if parsed > 0 else 0


def _normalize_transition_token(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().lower()


def _count_adv_rounds_and_bounces(
    repo_root: Path,
    pr_num: int,
    issue_num: int | None,
    comments: list[dict[str, Any]],
    head_oid: str = "",
    *,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
) -> tuple[int, int]:
    comment_rounds = _int_or_zero(
        summarize_adversarial_reviews(
            comments,
            head_oid,
            trusted_logins=trusted_logins,
            viewer_resolver=viewer_resolver,
        ).get("adv_review_rounds")
    )

    explicit_rounds: set[int] = set()
    max_explicit_round = 0
    explicit_keys: set[tuple[int, str, str, str]] = set()
    unnumbered_by_key: dict[tuple[int, str, str, str], dict[int, int]] = {}
    uncoalesced_unnumbered = 0
    bounces = 0
    for rec in _all_transition_records(repo_root):
        ev = str(rec.get("event") or "").upper()
        rec_pr = _positive_non_bool_int(rec.get("pr"))
        rec_issue = _positive_non_bool_int(rec.get("issue"))
        matches_pr = pr_num > 0 and rec_pr == pr_num
        matches_issue = (
            rec.get("pr") is None
            and issue_num is not None
            and issue_num > 0
            and rec_issue == issue_num
        )
        if not (matches_pr or matches_issue):
            continue
        if ev == "REOPENED":
            explicit_rounds.clear()
            max_explicit_round = 0
            explicit_keys.clear()
            unnumbered_by_key.clear()
            uncoalesced_unnumbered = 0
            bounces = 0
            continue
        if ev == "BOUNCE":
            bounces += 1
        elif ev in {"ADV_CHANGES_NEEDED", "ADV_REVIEW_CLEAN"}:
            norm_head = _normalize_transition_token(rec.get("head_oid"))
            norm_agent = _normalize_transition_token(rec.get("agent"))
            key: tuple[int, str, str, str] | None = (
                (rec_pr, ev, norm_head, norm_agent)
                if rec_pr > 0 and rec_issue > 0 and norm_head and norm_agent
                else None
            )
            raw_round = rec.get("round")
            if isinstance(raw_round, int) and not isinstance(raw_round, bool) and raw_round > 0:
                explicit_rounds.add(raw_round)
                max_explicit_round = max(max_explicit_round, raw_round)
                if key is not None:
                    explicit_keys.add(key)
            elif key is not None:
                issue_counts = unnumbered_by_key.setdefault(key, {})
                issue_counts[rec_issue] = issue_counts.get(rec_issue, 0) + 1
            else:
                uncoalesced_unnumbered += 1

    if explicit_rounds:
        extra_unnumbered = sum(
            max(counts.values())
            for k, counts in unnumbered_by_key.items()
            if k not in explicit_keys
        )
        tx_rounds = max(max_explicit_round, len(explicit_rounds) + extra_unnumbered)
    else:
        tx_rounds = uncoalesced_unnumbered + sum(
            max(counts.values()) for counts in unnumbered_by_key.values()
        )
    return max(comment_rounds, tx_rounds), bounces


def _lookup_passing_gate_receipt(
    repo_root: Path,
    head_oid: str,
    issue_num: int | None,
) -> dict[str, Any] | None:
    receipt_map = cli_attr("_read_gate_receipt_map", _read_gate_receipt_map)(repo_root)
    if not receipt_map:
        return None
    norm_head = str(head_oid or "").strip().lower()
    if norm_head:
        for oid, rec in reversed(list(receipt_map.items())):
            low = oid.lower()
            if low == norm_head or (
                min(len(low), len(norm_head)) >= 7
                and (low.startswith(norm_head) or norm_head.startswith(low))
            ):
                return rec
        return None
    if issue_num is not None and issue_num > 0:
        for rec in reversed(list(receipt_map.values())):
            if rec.get("issue") == issue_num:
                return rec
    return None


def _row_area(row: dict[str, Any]) -> str:
    raw_areas = [
        str(a).strip()
        for a in (row.get("areas") or [])
        if str(a).strip().lower().startswith("area:")
    ]
    raw_area = str(row.get("area") or "").strip()
    if raw_area.lower().startswith("area:") and raw_area not in raw_areas:
        raw_areas.insert(0, raw_area)
    files = [str(f).strip() for f in (row.get("changedFiles") or []) if str(f).strip()]
    if raw_areas:
        return choose_area_label(raw_areas, files) or raw_areas[0]
    slug = infer_area_slug(files, str(row.get("title") or ""))
    return f"inferred:{slug}" if slug else "repo-wide"


def _compute_area_escape_history(
    repo_root: Path,
    repo_slug: str,
    changed_files: list[str],
    pr_area_labels: list[str],
    pr_title: str,
) -> tuple[str, int, int]:
    """Return (target_area, escaped_merged_prs, total_merged_prs) for the PR's area."""
    explicit_labels = [
        str(lbl).strip()
        for lbl in (pr_area_labels or [])
        if str(lbl).strip().lower().startswith("area:")
    ]
    if explicit_labels:
        target_area = choose_area_label(explicit_labels, changed_files) or explicit_labels[0]
    else:
        slug = infer_area_slug(changed_files, pr_title)
        target_area = f"area:{slug}" if slug else ""

    if not target_area:
        return "", 0, 0

    escapes_path = (repo_root / DEFAULT_RUNTIME_REL / "human_escapes.jsonl").resolve()
    escaped_prs: set[int] = set()
    escaped_issues: set[int] = set()
    for row in _read_jsonl_dicts(escapes_path):
        if repo_slug and row.get("repo_slug") and str(row.get("repo_slug")) != repo_slug:
            continue
        explicit_cls = str(row.get("classification") or "").strip().lower()
        if explicit_cls:
            if explicit_cls != "escape":
                continue
        elif classify_stored_escape(row)[0] != "escape":
            continue
        raw_pr = _int_or_zero(row.get("pr"))
        raw_iss = _int_or_zero(row.get("issue"))
        if raw_pr > 0:
            escaped_prs.add(raw_pr)
        elif raw_iss > 0:
            escaped_issues.add(raw_iss)

    target_norm = target_area.lower()
    target_inferred = (
        f"inferred:{target_norm.split(':', 1)[1]}" if target_norm.startswith("area:") else ""
    )
    merged_keys: set[str] = set()
    escaped_keys: set[str] = set()
    for row in _read_board_ledger_rows(repo_root, repo_slug):
        if not (row.get("merged") or _int_or_zero(row.get("gate")) >= 6):
            continue
        area_val = _row_area(row).lower()
        if area_val != target_norm and (not target_inferred or area_val != target_inferred):
            continue
        pr_num = _int_or_zero(row.get("prNumber"))
        iss_num = _int_or_zero(row.get("issue"))
        unit = f"pr:{pr_num}" if pr_num > 0 else f"issue:{iss_num}"
        if not pr_num and not iss_num:
            continue
        merged_keys.add(unit)
        if (pr_num > 0 and pr_num in escaped_prs) or (iss_num > 0 and iss_num in escaped_issues):
            escaped_keys.add(unit)

    return target_area, len(escaped_keys), len(merged_keys)


def _active_repeat_finding_files(repo_root: Path, repo_slug: str) -> set[str]:
    """Return changed files listed on active Scorecard repeat-finding cards."""
    op_path = (repo_root / DEFAULT_RUNTIME_REL / "operator_state.json").resolve()
    promoted: set[str] = set()
    if op_path.is_file():
        try:
            op = json.loads(op_path.read_text(encoding="utf-8"))
            if isinstance(op, dict) and isinstance(op.get("promotedPitfalls"), dict):
                promoted = {str(k) for k, v in op["promotedPitfalls"].items() if v}
        except (OSError, json.JSONDecodeError):
            promoted = set()

    transitions = _all_transition_records(repo_root)
    pr_of_issue: dict[int, int] = {}
    for tr in transitions:
        pr = _int_or_zero(tr.get("pr"))
        iss = _int_or_zero(tr.get("issue"))
        if pr > 0 and iss > 0:
            pr_of_issue[iss] = pr

    items_by_key: dict[tuple[int, str], dict[str, Any]] = {}
    for row in _read_board_ledger_rows(repo_root, repo_slug):
        iss = _int_or_zero(row.get("issue"))
        pr = _int_or_zero(row.get("prNumber")) or pr_of_issue.get(iss, 0)
        if pr <= 0:
            continue
        causes = [
            str(o).upper()
            for o in (row.get("bounceOrigins") or [])
            if str(o).upper() in BOUNCE_ORIGIN_BUCKETS
        ]
        files = {
            norm
            for f in (row.get("changedFiles") or [])
            if (norm := _strip_dot_slash(str(f), strip_leading_slash=True))
        }
        area = _row_area(row)
        explicit_areas = {
            str(a).strip()
            for a in (row.get("areas") or [])
            if str(a).strip().lower().startswith("area:")
        }
        raw_area = str(row.get("area") or "").strip()
        if raw_area.lower().startswith("area:"):
            explicit_areas.add(raw_area)
        for origin in causes:
            key = (pr, origin)
            item = items_by_key.setdefault(
                key,
                {
                    "pr": pr,
                    "origin": origin,
                    "files": set(),
                    "area": area,
                    "explicit_areas": set(),
                },
            )
            item["files"].update(files)
            item["explicit_areas"].update(explicit_areas)

    sorted_items = sorted(items_by_key.values(), key=lambda it: (it["pr"], it["origin"]))
    clusters: list[list[dict[str, Any]]] = []
    for item in sorted_items:
        placed = False
        for cluster in clusters:
            first = cluster[0]
            if first["origin"] != item["origin"]:
                continue
            shared = sorted(item["files"] & first["files"])
            fewer = min(len(item["files"]), len(first["files"]))
            if fewer > 0 and (len(shared) / fewer) >= 0.5:
                cluster.append(item)
                placed = True
                break
        if not placed:
            clusters.append([item])

    active_files: set[str] = set()
    for cluster in clusters:
        if len(cluster) < 2:
            continue
        first = cluster[0]
        areas = sorted({m["area"] for m in cluster})
        group_area = first["area"]
        if len(areas) >= 2:
            explicit_pool = sorted({a for m in cluster for a in m["explicit_areas"]})
            all_shared: list[str] = sorted(
                {f for m in cluster[1:] for f in (m["files"] & first["files"])}
            )
            if explicit_pool:
                group_area = choose_area_label(explicit_pool, all_shared) or "area:global"
            else:
                group_area = "area:global"
        candidate_keys = {
            f"{group_area}::{first['origin']}::pr:{first['pr']}",
            f"{first['area']}::{first['origin']}::pr:{first['pr']}",
            f"area:global::{first['origin']}::pr:{first['pr']}",
        }
        if candidate_keys & promoted:
            continue
        file_counts: dict[str, int] = {}
        for idx, member in enumerate(cluster):
            if idx == 0:
                continue
            for fpath in member["files"] & first["files"]:
                file_counts[fpath] = file_counts.get(fpath, 0) + 1
        top_shared = sorted(file_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:3]
        for fpath, _cnt in top_shared:
            active_files.add(fpath)
    return active_files


def evaluate_risk_band(
    repo_root: Path,
    *,
    repo_slug: str = "",
    pr_num: int = 0,
    issue_num: int | None = None,
    head_oid: str = "",
    source_lines: int | None = None,
    sensitive_paths_matched: list[str] | None = None,
    changed_files: list[str] | None = None,
    changes_after_approval: dict[str, Any] | None = None,
    comments: list[dict[str, Any]] | None = None,
    diff_readable: bool = True,
    approval_readable: bool = True,
    pr_area_labels: list[str] | None = None,
    pr_title: str = "",
    dev_model_override: str = "",
    adv_model_override: str = "",
    cfg: dict[str, Any] | None = None,
    trusted_logins: set[str] | frozenset[str] | None = None,
    viewer_resolver: Any = None,
    remote: Any = None,
    gh_cli: str = "gh",
) -> dict[str, Any]:
    """Evaluate a pull request's fixed-threshold risk band and plain-English reasons."""
    eff_trusted = (
        trusted_logins
        if trusted_logins is not None
        else (configured_trusted_logins(cfg) if cfg is not None else None)
    )
    eff_viewer_resolver = viewer_resolver
    if eff_viewer_resolver is None and remote is not None:
        viewer_cache: dict[tuple[str, str], str] = {}

        def _resolve_viewer() -> str:
            return resolve_viewer_login(remote, gh_cli, cache=viewer_cache)

        eff_viewer_resolver = _resolve_viewer
    missing_core: list[str] = []
    core_reasons: list[str] = []
    if not diff_readable or source_lines is None:
        missing_core.append("diff_stats")
        core_reasons.append("Diff stats could not be read.")
    if not approval_readable:
        missing_core.append("adv_approval_status")
        core_reasons.append("Adversarial approval status could not be read.")
    if missing_core:
        return {
            "band": "Unknown",
            "reasons": core_reasons,
            "missing_inputs": missing_core,
            "high_triggers": [],
            "medium_triggers": [],
            "notes": [],
            "head_oid": head_oid,
            "summary": f"Unknown. {' '.join(core_reasons)}",
        }

    assert source_lines is not None
    sens_list = [str(p) for p in (sensitive_paths_matched or []) if str(p)]
    file_list = [
        norm
        for p in (changed_files or [])
        if (norm := _strip_dot_slash(str(p), strip_leading_slash=True))
    ]
    caa = changes_after_approval or {}
    caa_status = str(caa.get("status") or "no_approval")

    high_triggers: list[str] = []
    medium_triggers: list[str] = []
    reasons: list[str] = []
    missing_inputs: list[str] = []
    notes: list[str] = []

    # High direct triggers
    if source_lines > SOURCE_LINES_HIGH:
        high_triggers.append("source_lines_gt_500")
        reasons.append(f"{source_lines:,} source lines (>{SOURCE_LINES_HIGH}).")

    if caa_status == "changed":
        high_triggers.append("changes_after_approval")
        reasons.append("Non-merge commits added after the last adversarial approval.")
    elif caa_status == "no_approval":
        high_triggers.append("no_adv_approval")
        reasons.append("No adversarial approval on record (forced Ready).")

    adv_rounds, bounces = _count_adv_rounds_and_bounces(
        repo_root,
        pr_num,
        issue_num,
        comments or [],
        head_oid,
        trusted_logins=eff_trusted,
        viewer_resolver=eff_viewer_resolver,
    )
    if bounces >= BOUNCES_HIGH:
        high_triggers.append("post_ready_bounce")
        reasons.append(f"{bounces} post-Ready bounce(s) on record.")
    if adv_rounds >= ADV_ROUNDS_HIGH:
        high_triggers.append("adv_rounds_gte_3")
        reasons.append(f"{adv_rounds} adversarial review rounds (>={ADV_ROUNDS_HIGH}).")

    # Medium triggers (#1-#7)
    if sens_list:
        medium_triggers.append("sensitive_path")
        sample = ", ".join(sens_list[:3])
        extra = f" (+{len(sens_list) - 3} more)" if len(sens_list) > 3 else ""
        reasons.append(f"Touches sensitive path(s): {sample}{extra}.")

    if SOURCE_LINES_MEDIUM_MIN <= source_lines <= SOURCE_LINES_HIGH:
        medium_triggers.append("source_lines_200_to_500")
        reasons.append(
            f"{source_lines:,} source lines ({SOURCE_LINES_MEDIUM_MIN}–{SOURCE_LINES_HIGH})."
        )

    dev_family, adv_family = _resolve_model_family_pairing(
        repo_root,
        repo_slug,
        pr_num,
        issue_num,
        dev_model_override=dev_model_override,
        adv_model_override=adv_model_override,
    )
    if not dev_family or not adv_family:
        missing_inputs.append("model_family_pairing")
        reasons.append("Missing model-family pairing; flooring at Medium.")
    elif dev_family == adv_family:
        medium_triggers.append("same_model_family")
        reasons.append(
            f"Developer and adversarial reviewer from the same model family ({dev_family})."
        )

    if adv_rounds == ADV_ROUNDS_MEDIUM:
        medium_triggers.append("adv_rounds_eq_2")
        reasons.append(f"{adv_rounds} adversarial review rounds.")

    target_area, area_escapes, area_merged = _compute_area_escape_history(
        repo_root, repo_slug, file_list, pr_area_labels or [], pr_title
    )
    if target_area:
        if area_merged >= AREA_ESCAPE_MIN_MERGED_PRS:
            if area_escapes * 100 >= AREA_ESCAPE_RATE_MEDIUM_PCT * area_merged:
                pct = round(100 * area_escapes / area_merged)
                medium_triggers.append("area_escape_rate")
                reasons.append(
                    f"Area {target_area} escape rate is {pct}% "
                    f"({area_escapes}/{area_merged} merged PRs)."
                )
        else:
            note = (
                f"Area escape history ({target_area}): not enough data yet "
                f"({area_merged}/{AREA_ESCAPE_MIN_MERGED_PRS} merged PRs)."
            )
            notes.append(note)
    else:
        notes.append("Area escape history: no area label or inferred area on record.")

    repeat_files = _active_repeat_finding_files(repo_root, repo_slug)
    hit_repeat = sorted(set(file_list) & repeat_files)
    if hit_repeat:
        medium_triggers.append("repeat_finding_file")
        reasons.append(
            f"Touches file on an active repeat-finding card: {', '.join(hit_repeat[:3])}."
        )

    receipt = _lookup_passing_gate_receipt(repo_root, head_oid, issue_num)
    if receipt is None:
        missing_inputs.append("local_gate_receipt")
        short_sha = head_oid[:7] if head_oid else "unknown"
        reasons.append(
            f"Missing passing local gate receipt for head {short_sha}; flooring at Medium."
        )
    else:
        scoped_pat = str(receipt.get("scoped_gate_pattern") or "").strip()
        if scoped_pat:
            medium_triggers.append("scoped_gate")
            reasons.append(f"Local gate ran a scoped gate ({scoped_pat}) instead of full checks.")

    if "sensitive_path" in medium_triggers and len(medium_triggers) >= 2:
        high_triggers.append("sensitive_with_other_medium")
    elif len(medium_triggers) >= 2 and not high_triggers:
        high_triggers.append("multiple_medium_triggers")

    if high_triggers:
        band = "High"
    elif medium_triggers or missing_inputs:
        band = "Medium"
    else:
        band = "Low"
        reasons.append(
            f"{source_lines:,} source lines (<{SOURCE_LINES_MEDIUM_MIN}), "
            f"different model families ({dev_family} / {adv_family}), "
            f"{adv_rounds} review round(s), full local gate passed."
        )

    reasons.extend(notes)
    return {
        "band": band,
        "reasons": reasons,
        "missing_inputs": missing_inputs,
        "high_triggers": high_triggers,
        "medium_triggers": medium_triggers,
        "notes": notes,
        "head_oid": head_oid,
        "summary": f"{band}. {' '.join(reasons)}",
    }


def _truncate_at_boundary(text: str, max_len: int) -> str:
    """Trim collapsed text at a word boundary without cutting mid-word when spaces exist."""
    if max_len <= 0 or len(text) <= max_len:
        return text
    if max_len <= 3:
        return text[:max_len]
    limit = max_len - 3
    space_idx = text.rfind(" ", 0, limit + 1)
    if space_idx > 0:
        return text[:space_idx] + "..."
    return text[:limit] + "..."


def escape_markdown_text(text: str, *, max_len: int = 300) -> str:
    """Escape untrusted text against HTML/Markdown injection while keeping prose readable."""
    collapsed = _truncate_at_boundary(" ".join(str(text or "").split()), max_len)
    neutralized = collapsed.replace("@", "@\u200b")
    neutralized = neutralized.replace("://", ":\u200b//")
    neutralized = re.sub(r"(?i)\bwww\.", "www\u200b.", neutralized)
    neutralized = neutralized.replace("-->", "--\u200b>")
    escaped = neutralized.replace("\\", "\\\\").replace("<", "&lt;")
    for ch in ("[", "]", "`", "|"):
        escaped = escaped.replace(ch, f"\\{ch}")
    if escaped.startswith(("#", ">", "~")):
        escaped = f"\\{escaped}"
    return escaped


def format_risk_band_banner(risk_band: dict[str, Any]) -> str:
    """Format the risk band and plain-English reasons for the top of the reading guide."""
    band = escape_markdown_text(str(risk_band.get("band") or "Unknown"), max_len=32)
    reasons = [
        escape_markdown_text(str(r).strip(), max_len=320)
        for r in (risk_band.get("reasons") or [])
        if str(r).strip()
    ]
    joined = " ".join(reasons) if reasons else "No details available."
    return f"**Risk band: {band}** — {joined}"


def record_risk_band(
    repo_root: Path,
    *,
    pr_num: int,
    issue_num: int | None,
    repo_slug: str,
    head_oid: str,
    evaluation: dict[str, Any],
    dry_run: bool = False,
) -> dict[str, Any] | None:
    """Append a Ready-time risk band snapshot to runtime/risk_bands.jsonl under a file lock."""
    if _view_only() or dry_run or pr_num <= 0:
        return None
    rb_path = _risk_bands_file_path(repo_root, ensure_dir=True)
    rb_path.parent.mkdir(parents=True, exist_ok=True)
    with rb_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            has_initial = False
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    row = json.loads(ln)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                if repo_slug and row.get("repo_slug") and str(row.get("repo_slug")) != repo_slug:
                    continue
                if _int_or_zero(row.get("pr")) == pr_num and row.get("is_initial_ready") is True:
                    has_initial = True
                    break
            entry = {
                "pr": int(pr_num),
                "issue": int(issue_num) if issue_num and issue_num > 0 else None,
                "repo_slug": repo_slug,
                "head_oid": str(head_oid or ""),
                "band": str(evaluation.get("band") or "Unknown"),
                "reasons": list(evaluation.get("reasons") or []),
                "missing_inputs": list(evaluation.get("missing_inputs") or []),
                "ts": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
                "is_initial_ready": not has_initial,
            }
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    return entry
