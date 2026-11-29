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
    _utc_now,
    _view_only,
)
from coord_lib.escapes import classify_stored_escape
from coord_lib.models import _classify_vendor_and_tier, _read_runtime_members
from coord_lib.scorecard_ops import choose_area_label, infer_area_slug
from coord_lib.transitions import _transitions_file_path
from coord_lib.verdicts import VERDICT_CHANGES_NEEDED, VERDICT_LGTM, _verdict_comments_in_order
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
        issue_tags = [str(issue_num)] if issue_num and issue_num > 0 else []
        for name, rec in members.items():
            if not isinstance(rec, dict):
                continue
            role = str(rec.get("role") or "").lower()
            model_val = rec.get("applied_model") or rec.get("model") or rec.get("desired_model")
            fam = _normalize_coarse_family(model_val)
            if not fam:
                continue
            matches_issue = any(
                name == f"dev-{t}" or name == f"adv-rev-{t}" or f"-{t}" in name for t in issue_tags
            )
            if not matches_issue and pr_num > 0:
                matches_issue = name in {f"dev-{pr_num}", f"adv-rev-{pr_num}"}
            if not matches_issue:
                continue
            if not dev_family and (name.startswith("dev-") or role == "dev"):
                dev_family = fam
            elif not adv_family and (name.startswith("adv-rev-") or "adv" in role):
                adv_family = fam

    if not dev_family or not adv_family:
        for row in _read_board_ledger_rows(repo_root, repo_slug):
            row_iss = int(row.get("issue") or 0)
            row_pr = int(row.get("prNumber") or 0)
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


def _count_adv_rounds_and_bounces(
    repo_root: Path,
    pr_num: int,
    issue_num: int | None,
    comments: list[dict[str, Any]],
) -> tuple[int, int]:
    comment_rounds = sum(
        1
        for _cm, parsed, _when in _verdict_comments_in_order(comments, "adversarial")
        if parsed.get("verdict") in {VERDICT_LGTM, VERDICT_CHANGES_NEEDED}
    )

    tx_adv_rounds = 0
    max_explicit_round = 0
    bounces = 0
    for rec in _all_transition_records(repo_root):
        ev = str(rec.get("event") or "").upper()
        rec_pr = rec.get("pr")
        rec_issue = rec.get("issue")
        matches_pr = pr_num > 0 and rec_pr == pr_num
        matches_issue = (
            rec_pr is None and issue_num is not None and issue_num > 0 and rec_issue == issue_num
        )
        if not (matches_pr or matches_issue):
            continue
        if ev == "REOPENED":
            tx_adv_rounds = 0
            max_explicit_round = 0
            bounces = 0
            continue
        if ev == "BOUNCE":
            bounces += 1
        elif ev in {"ADV_CHANGES_NEEDED", "ADV_REVIEW_CLEAN"}:
            tx_adv_rounds += 1
            raw_round = rec.get("round")
            if isinstance(raw_round, int) and not isinstance(raw_round, bool) and raw_round > 0:
                max_explicit_round = max(max_explicit_round, raw_round)

    return max(comment_rounds, tx_adv_rounds, max_explicit_round), bounces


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
    return f"inferred:{slug}" if slug else "unscoped"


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
        raw_pr = row.get("pr")
        raw_iss = row.get("issue")
        if isinstance(raw_pr, int) and not isinstance(raw_pr, bool) and raw_pr > 0:
            escaped_prs.add(raw_pr)
        elif isinstance(raw_iss, int) and not isinstance(raw_iss, bool) and raw_iss > 0:
            escaped_issues.add(raw_iss)

    target_norm = target_area.lower()
    target_inferred = (
        f"inferred:{target_norm.split(':', 1)[1]}" if target_norm.startswith("area:") else ""
    )
    merged_keys: set[str] = set()
    escaped_keys: set[str] = set()
    for row in _read_board_ledger_rows(repo_root, repo_slug):
        if not (row.get("merged") or int(row.get("gate") or 0) >= 6):
            continue
        area_val = _row_area(row).lower()
        if area_val != target_norm and (not target_inferred or area_val != target_inferred):
            continue
        pr_num = int(row.get("prNumber") or 0)
        iss_num = int(row.get("issue") or 0)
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
        pr = int(tr.get("pr") or 0)
        iss = int(tr.get("issue") or 0)
        if pr > 0 and iss > 0:
            pr_of_issue[iss] = pr

    items_by_key: dict[tuple[int, str], dict[str, Any]] = {}
    for row in _read_board_ledger_rows(repo_root, repo_slug):
        iss = int(row.get("issue") or 0)
        pr = int(row.get("prNumber") or 0) or pr_of_issue.get(iss, 0)
        if pr <= 0:
            continue
        causes = [
            str(o).upper()
            for o in (row.get("bounceOrigins") or [])
            if str(o).upper() in BOUNCE_ORIGIN_BUCKETS
        ]
        files = {
            str(f).strip().lstrip("./") for f in (row.get("changedFiles") or []) if str(f).strip()
        }
        area = _row_area(row)
        for origin in causes:
            key = (pr, origin)
            item = items_by_key.setdefault(
                key, {"pr": pr, "origin": origin, "files": set(), "area": area}
            )
            item["files"].update(files)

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
        card_key = f"{first['area']}::{first['origin']}::pr:{first['pr']}"
        if card_key in promoted:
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
) -> dict[str, Any]:
    """Evaluate a pull request's fixed-threshold risk band and plain-English reasons."""
    del cfg  # Thresholds are fixed constants; coordinator.json never alters them.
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
    file_list = [str(p).strip().lstrip("./") for p in (changed_files or []) if str(p).strip()]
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
        repo_root, pr_num, issue_num, comments or []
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


def escape_markdown_text(text: str, *, max_len: int = 300) -> str:
    """Escape untrusted plain text so it cannot break Markdown, inject HTML/links, or ping users."""
    collapsed = " ".join(str(text or "").split())
    if max_len > 0 and len(collapsed) > max_len:
        collapsed = collapsed[: max_len - 3].rstrip() + "..."
    neutralized = collapsed.replace("@", "@\u200b")
    neutralized = neutralized.replace("://", ":\u200b//")
    neutralized = re.sub(r"(?i)\bwww\.", "www\u200b.", neutralized)
    escaped = neutralized.replace("\\", "\\\\")
    escaped = escaped.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    for ch in ("`", "[", "]", "(", ")", "*", "_", "~", "|", "#"):
        escaped = escaped.replace(ch, f"\\{ch}")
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
                if int(row.get("pr") or 0) == pr_num and row.get("is_initial_ready") is True:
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
