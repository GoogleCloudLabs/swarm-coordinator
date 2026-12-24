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

"""Model quota routing, local worker roster, and reviewer session spawning."""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from urllib import request as urllib_request
from urllib.parse import urlparse

from coord_lib import cli_attr
from coord_lib.config import (
    DEFAULT_RUNTIME_REL,
    SCRIPT_DIR,
    _coerce_epoch_float,
    _profiles,
    _runtime_context,
    _utc_now,
)
from coord_lib.telemetry import (
    record_spawn_capacity_snapshot,
    resolve_effective_cross_family_review,
    resolve_selected_model_family,
)
from coord_lib.transitions import (
    _append_board_entry,
    _atomic_write_text,
    _board_file_path,
    _dedicated_file_lock,
    _runtime_dir_path,
)


def _ls_base_url(addr: str) -> str:
    """Normalize the Language Server address to `scheme://host[:port]`.

    Accepts bare `host:port` as well as full `http://` or `https://` URLs. HTTPS is used
    only when the address asks for it.
    """
    text = (addr or "").strip()
    if not text:
        return ""
    if not re.match(r"^[a-z][a-z0-9+.-]*://", text, re.IGNORECASE):
        text = f"http://{text}"
    try:
        parts = urlparse(text)
    except ValueError:
        return ""
    if not parts.netloc:
        return ""
    scheme = "https" if parts.scheme.lower() == "https" else "http"
    return f"{scheme}://{parts.netloc}"


def _call_ls_rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Query the local host Language Server ConnectRPC JSON endpoint when env vars exist."""
    addr = (os.environ.get("ANTIGRAVITY_LS_ADDRESS") or "").strip()
    csrf = (os.environ.get("ANTIGRAVITY_CSRF_TOKEN") or "").strip()
    if not addr or not csrf:
        return None
    base_url = _ls_base_url(addr)
    if not base_url:
        return None
    url = f"{base_url}/exa.language_server_pb.LanguageServerService/{method}"
    payload = json.dumps(body or {}).encode("utf-8")
    req_mod = cli_attr("urllib_request", urllib_request)
    req = req_mod.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-codeium-csrf-token": csrf,
        },
    )
    try:
        with req_mod.urlopen(req, timeout=4.0) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _classify_vendor_and_tier(raw: str) -> tuple[str, str, int]:
    """Return (vendor_family, tier, cost_rank) for a model ID or label."""
    text = (raw or "").strip()
    lower = text.lower()
    if re.search(r"claude|anthropic|opus|sonnet|haiku", lower):
        vendor = "Claude"
    elif re.search(r"gemini|flash|\bpro\b|ultra", lower):
        vendor = "Gemini"
    elif re.search(r"gpt|openai|\bo[134]\b", lower):
        vendor = "OpenAI"
    else:
        vendor = "Other"

    if re.search(r"\b(?:lite|nano|mini|haiku)\b|flash[-_\s]?lite", lower):
        tier = "lite"
    elif re.search(r"\bflash\b", lower):
        tier = "flash"
    else:
        tier = "frontier"

    # Prefer newer frontier coding pools over Max thinking tiers and legacy 3.1-pro
    if re.search(r"\bmax\b", lower):
        cost_rank = 2
    elif (re.search(r"\bopus\b", lower) and "sonnet" not in lower) or re.search(
        r"gemini[-_.\s]*3\.1[-_.\s]*pro", lower
    ):
        cost_rank = 1
    else:
        cost_rank = 0
    return vendor, tier, cost_rank


QUOTA_FIVE_HOUR_MAX_HOURS = 6.0
QUOTA_WEEKLY_MIN_HOURS = 120.0
_QUOTA_UNIT_HOURS = {"w": 168.0, "d": 24.0, "h": 1.0, "m": 1.0 / 60.0, "s": 1.0 / 3600.0}


def _parse_quota_window_hours(raw: Any) -> float | None:
    """Parse a quota window such as '5h', '7d', '168h', 'PT5H', or 'Weekly limit' into hours."""
    text = str(raw or "").strip().lower()
    if not text:
        return None
    m = re.fullmatch(r"p?t?(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*", text)
    if m:
        return float(m.group(1)) * _QUOTA_UNIT_HOURS[m.group(2)]
    if re.search(r"\bweek", text):
        return 168.0
    if re.search(r"\bfive[\s_-]*hour|\b5[\s_-]*h(?:ou)?r?s?\b", text):
        return 5.0
    if re.search(r"\b(?:daily|day)\b", text):
        return 24.0
    return None


def classify_quota_window_kind(
    window: Any = "",
    display_name: Any = "",
    reset_time: Any = None,
    *,
    now_ts: float | None = None,
) -> str:
    """Return '5h', '7d', another horizon such as '20h', or '' when nothing is known.

    A declared window wins. Without one, the reset horizon decides: more than six hours
    away is treated as the weekly window and anything sooner as the five-hour window.
    """
    hours = _parse_quota_window_hours(window)
    if hours is None:
        hours = _parse_quota_window_hours(display_name)
    if hours is not None:
        if hours <= QUOTA_FIVE_HOUR_MAX_HOURS:
            return "5h"
        if hours >= QUOTA_WEEKLY_MIN_HOURS:
            return "7d"
        return f"{hours:g}h"
    reset_ts = _coerce_epoch_float(reset_time) if reset_time else 0.0
    if reset_ts <= 0:
        return ""
    now = time.time() if now_ts is None else float(now_ts)
    return "7d" if (reset_ts - now) > QUOTA_FIVE_HOUR_MAX_HOURS * 3600.0 else "5h"


def quota_window_label(kind: str) -> str:
    if kind == "7d":
        return "Weekly"
    return kind or "quota"


def _normalize_quota_summary(resp: Any, *, now_ts: float | None = None) -> list[dict[str, Any]]:
    """Flatten RetrieveUserQuotaSummary into pools, each with one entry per quota window."""
    inner = resp.get("response") if isinstance(resp, dict) else None
    if not isinstance(inner, dict):
        inner = resp if isinstance(resp, dict) else {}
    raw_groups = inner.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        legacy = inner.get("buckets")
        raw_groups = [{"displayName": "", "buckets": legacy}] if isinstance(legacy, list) else []
    pools: list[dict[str, Any]] = []
    for group in raw_groups:
        if not isinstance(group, dict):
            continue
        windows: list[dict[str, Any]] = []
        for bucket in group.get("buckets") or []:
            if not isinstance(bucket, dict) or bucket.get("disabled"):
                continue
            rem = bucket.get("remainingFraction")
            if not isinstance(rem, (int, float)) or isinstance(rem, bool):
                continue
            reset_time = bucket.get("resetTime") or None
            kind = classify_quota_window_kind(
                bucket.get("window"), bucket.get("displayName"), reset_time, now_ts=now_ts
            )
            windows.append(
                {
                    "bucket_id": str(bucket.get("bucketId") or ""),
                    "kind": kind,
                    "label": quota_window_label(kind),
                    "pct": round(float(rem) * 100),
                    "reset_time": reset_time,
                }
            )
        if not windows:
            continue
        description = str(group.get("description") or "")
        m_members = re.search(r"models within this group:\s*(.+)$", description, re.IGNORECASE)
        members = (
            [part.strip() for part in m_members.group(1).split(", ") if part.strip()]
            if m_members
            else []
        )
        pools.append(
            {
                "display_name": str(group.get("displayName") or "").strip(),
                "members": members,
                "windows": windows,
            }
        )
    return pools


def _quota_pool_for_model(
    pools: list[dict[str, Any]], label: str, reset_time: Any
) -> dict[str, Any] | None:
    wanted = (label or "").strip().lower()
    if wanted:
        for pool in pools:
            if any(wanted == str(member).strip().lower() for member in pool["members"]):
                return pool
    if reset_time:
        for pool in pools:
            if any(w.get("reset_time") == reset_time for w in pool["windows"]):
                return pool
    return None


def effective_quota(windows: list[dict[str, Any]]) -> dict[str, Any]:
    """Collapse quota windows to the tightest one while keeping weekly and five-hour values."""
    known = [w for w in windows if isinstance(w.get("pct"), (int, float))]
    out: dict[str, Any] = {
        "pct": None,
        "reset_time": None,
        "window_kind": "",
        "weekly_pct": None,
        "weekly_reset_time": None,
        "five_hour_pct": None,
        "five_hour_reset_time": None,
        "quota_windows": [dict(w) for w in windows],
    }
    if not known:
        return out
    # On a tie the window that resets later is the one that holds work back longer.
    binding = min(
        known, key=lambda w: (int(w["pct"]), -_coerce_epoch_float(w.get("reset_time") or 0))
    )
    out["pct"] = int(binding["pct"])
    out["reset_time"] = binding.get("reset_time")
    out["window_kind"] = str(binding.get("kind") or "")
    for key, kind in (("weekly", "7d"), ("five_hour", "5h")):
        matches = [w for w in known if w.get("kind") == kind]
        if matches:
            tight = min(matches, key=lambda w: int(w["pct"]))
            out[f"{key}_pct"] = int(tight["pct"])
            out[f"{key}_reset_time"] = tight.get("reset_time")
    return out


_MODEL_QUOTA_KEYS = (
    "pct",
    "reset_time",
    "window_kind",
    "weekly_pct",
    "weekly_reset_time",
    "five_hour_pct",
    "five_hour_reset_time",
    "quota_windows",
    "quota_pool",
    "quota_source",
)


def _model_quota_fields(q_meta: dict[str, Any]) -> dict[str, Any]:
    return {key: q_meta.get(key) for key in _MODEL_QUOTA_KEYS}


def compute_cross_family_status(
    models: list[dict[str, Any]],
    *,
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
) -> dict[str, Any]:
    """Report whether cross-family review is on, off, or on but held back by low quota."""
    frontier = [m for m in models if m.get("tier") == "frontier"] or list(models)
    family_pct: dict[str, int | None] = {}
    family_reset: dict[str, Any] = {}
    for m in frontier:
        fam = str(m.get("vendor_family") or "")
        if fam not in {"Claude", "Gemini", "OpenAI"}:
            continue
        pct = m.get("pct")
        if not isinstance(pct, (int, float)):
            family_pct.setdefault(fam, None)
            continue
        prev = family_pct.get(fam)
        if prev is None or int(pct) > prev:
            family_pct[fam] = int(pct)
            family_reset[fam] = m.get("reset_time")
    healthy = sorted(f for f, v in family_pct.items() if v is None or v >= min_quota_pct)
    below = sorted(f for f, v in family_pct.items() if v is not None and v < min_quota_pct)
    if not cross_family_review:
        state = "off"
    elif below and len(healthy) < 2:
        state = "reserve"
    else:
        state = "on"
    resets = sorted(str(family_reset[f]) for f in below if family_reset.get(f))
    return {
        "state": state,
        "min_cross_family_quota_pct": min_quota_pct,
        "family_pct": family_pct,
        "healthy_families": healthy,
        "families_below_floor": below,
        "next_reset_time": resets[0] if resets else None,
    }


def discover_available_models() -> list[dict[str, Any]]:
    """Join GetAvailableModels catalog IDs with GetCascadeModelConfigData live quota pools."""
    call_ls = cli_attr("_call_ls_rpc", _call_ls_rpc)
    avail_resp = call_ls("GetAvailableModels", {}) or {}
    cascade_resp = call_ls("GetCascadeModelConfigData", {}) or {}
    # The quota summary lists every window (for example weekly and five-hour) per shared pool,
    # while quotaInfo on a model carries only one of them.
    quota_pools = _normalize_quota_summary(call_ls("RetrieveUserQuotaSummary", {}) or {})

    resp_inner = avail_resp.get("response") if isinstance(avail_resp, dict) else {}
    if not isinstance(resp_inner, dict):
        resp_inner = {}
    catalog_models = resp_inner.get("models") or {}
    if not isinstance(catalog_models, dict):
        catalog_models = {}

    ordered_ids: list[str] = []
    seen_ids: set[str] = set()
    for sort_entry in resp_inner.get("agentModelSorts") or []:
        for group in (sort_entry or {}).get("groups") or []:
            for mid in (group or {}).get("modelIds") or []:
                s_mid = str(mid or "").strip()
                if s_mid and s_mid not in seen_ids:
                    seen_ids.add(s_mid)
                    ordered_ids.append(s_mid)
    for mid in sorted(catalog_models):
        s_mid = str(mid or "").strip()
        if s_mid and s_mid not in seen_ids:
            seen_ids.add(s_mid)
            ordered_ids.append(s_mid)

    by_placeholder: dict[str, dict[str, Any]] = {}
    for cfg in (
        cascade_resp.get("clientModelConfigs") if isinstance(cascade_resp, dict) else []
    ) or []:
        if not isinstance(cfg, dict):
            continue
        moa = cfg.get("modelOrAlias") or {}
        enum_key = str(moa.get("model") or moa.get("alias") or cfg.get("model") or "").strip()
        if not enum_key:
            continue
        q_info = cfg.get("quotaInfo") or {}
        rem = q_info.get("remainingFraction")
        pct = round(float(rem) * 100) if isinstance(rem, (int, float)) else None
        cfg_label = str(cfg.get("label") or "").strip()
        reset_time = q_info.get("resetTime")
        pool = _quota_pool_for_model(quota_pools, cfg_label, reset_time)
        if pool is not None:
            quota = effective_quota(pool["windows"])
            quota["quota_pool"] = pool["display_name"]
            quota["quota_source"] = "quota_summary"
        else:
            single_kind = classify_quota_window_kind(reset_time=reset_time)
            quota = effective_quota(
                [
                    {
                        "bucket_id": "",
                        "kind": single_kind,
                        "label": quota_window_label(single_kind),
                        "pct": pct,
                        "reset_time": reset_time,
                    }
                ]
                if pct is not None
                else []
            )
            quota["quota_pool"] = ""
            quota["quota_source"] = "model_config"
        by_placeholder[enum_key] = {"label": cfg_label, **quota}

    results: list[dict[str, Any]] = []
    matched_placeholders: set[str] = set()
    for catalog_id in ordered_ids:
        details = catalog_models.get(catalog_id)
        if not isinstance(details, dict) or details.get("disabled"):
            continue
        placeholder = str(details.get("model") or "").strip()
        # The catalog also lists internal and unconfigured IDs (chat, tab, and legacy
        # models). Only models the host has a config entry for can be selected, so the
        # rest are left out whenever the config list is available.
        if by_placeholder and placeholder not in by_placeholder:
            continue
        matched_placeholders.add(placeholder)
        q_meta = by_placeholder.get(placeholder, {})
        label = str(q_meta.get("label") or catalog_id)
        vendor, tier, cost_rank = _classify_vendor_and_tier(f"{catalog_id} {label}")
        results.append(
            {
                "catalog_id": catalog_id,
                "label": label,
                "vendor_family": vendor,
                "tier": tier,
                "cost_rank": cost_rank,
                **_model_quota_fields(q_meta),
            }
        )

    # Fallback when GetAvailableModels is unavailable: surface non-placeholder slugs only
    if not results:
        for enum_key, q_meta in by_placeholder.items():
            if enum_key.startswith("MODEL_PLACEHOLDER_"):
                continue
            label = str(q_meta.get("label") or enum_key)
            vendor, tier, cost_rank = _classify_vendor_and_tier(f"{enum_key} {label}")
            results.append(
                {
                    "catalog_id": enum_key,
                    "label": label,
                    "vendor_family": vendor,
                    "tier": tier,
                    "cost_rank": cost_rank,
                    **_model_quota_fields(q_meta),
                }
            )
    return results


def _members_file_path(repo_root: Path, *, ensure_dir: bool = False) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "members.json"
    return (repo_root / DEFAULT_RUNTIME_REL / "members.json").resolve()


def _read_runtime_members(repo_root: Path) -> dict[str, dict[str, Any]]:
    m_path = _members_file_path(repo_root)
    if not m_path.is_file():
        return {}
    try:
        parsed = json.loads(m_path.read_text(encoding="utf-8"))
        members = parsed.get("members") if isinstance(parsed, dict) else {}
        return dict(members) if isinstance(members, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _upsert_runtime_member(
    repo_root: Path,
    *,
    title: str,
    name: str,
    model: str,
    role: str = "worker",
    conversation_id: str = "",
    state: str = "working",
) -> dict[str, Any]:
    m_path = _members_file_path(repo_root, ensure_dir=True)
    with _dedicated_file_lock(m_path):
        raw = m_path.read_text(encoding="utf-8").strip() if m_path.is_file() else ""
        doc: dict[str, Any] = {}
        if raw:
            try:
                doc = json.loads(raw)
            except json.JSONDecodeError:
                doc = {}
        if not isinstance(doc, dict):
            doc = {}
        members = doc.get("members")
        if not isinstance(members, dict):
            members = {}
        prev = members.get(name) if isinstance(members.get(name), dict) else {}
        norm_state = state.strip().lower()
        entry = {
            **prev,
            "conversation_id": conversation_id.strip() or str(prev.get("conversation_id") or ""),
            "role": role.strip() or str(prev.get("role") or "worker"),
            "model": model.strip() or str(prev.get("model") or "inherit"),
            "killed": norm_state == "killed",
            "wake_mode": "working" if norm_state == "working" else "waiting",
            "updated_at": cli_attr("_utc_now", _utc_now)().strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        members[name] = entry
        doc["title"] = doc.get("title") or title
        doc["members"] = members
        _atomic_write_text(m_path, json.dumps(doc, indent=2) + "\n")
        return entry


def _known_model_pct(m: dict[str, Any]) -> int | None:
    pct_val = m.get("pct")
    if isinstance(pct_val, (int, float)) and not isinstance(pct_val, bool):
        return int(pct_val)
    return None


def _bucket_summary(entry: str, m: dict[str, Any]) -> dict[str, Any]:
    return {
        "entry": entry,
        "catalog_id": str(m.get("catalog_id") or ""),
        "label": str(m.get("label") or m.get("catalog_id") or ""),
        "vendor_family": str(m.get("vendor_family") or "Other"),
        "quota_pool": str(m.get("quota_pool") or ""),
        "pct": _known_model_pct(m),
    }


def _match_model_entry(
    entry: str,
    catalog: list[dict[str, Any]],
    rank_key: Any,
    *,
    preferred_tiers: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Match a configured model ID, label, quota pool, or vendor family against `catalog`."""
    wanted = (entry or "").strip().lower()
    if not wanted:
        return []
    exact = [
        (i, m)
        for i, m in enumerate(catalog)
        if wanted
        in {
            str(m.get("catalog_id") or "").strip().lower(),
            str(m.get("label") or "").strip().lower(),
        }
    ]
    if exact:
        exact.sort(key=rank_key)
        return [m for _, m in exact]
    grouped = [
        (i, m)
        for i, m in enumerate(catalog)
        if wanted
        in {
            str(m.get("quota_pool") or "").strip().lower(),
            str(m.get("vendor_family") or "").strip().lower(),
        }
    ]
    if not grouped:
        return []
    wanted_tiers = preferred_tiers if preferred_tiers is not None else {"frontier"}
    preferred = [(i, m) for i, m in grouped if m.get("tier") in wanted_tiers]
    chosen_group = preferred if preferred else grouped
    chosen_group.sort(key=rank_key)
    return [m for _, m in chosen_group]


MODEL_ROUTING_ROLES = (
    "monitor",
    "pr-mgr",
    "test-rev",
    "dev",
    "adv-rev",
    "adv-rerev",
    "adv-rev-wave",
)
MODEL_RISK_LEVELS = ("low", "standard", "high")
_MECHANICAL_ROLES = frozenset({"monitor", "pr-mgr"})
_FRONTIER_REVIEW_ROLES = frozenset({"adv-rev", "adv-rerev", "adv-rev-wave"})
_REVIEW_ROLES = frozenset({"test-rev", "adv-rev", "adv-rerev", "adv-rev-wave"})


def resolve_routing_tier(role: str, risk: str | None = None) -> tuple[str, str]:
    """Map `(role, risk)` to `(routing_tier, normalized_risk)`."""
    norm_role = (role or "adv-rev").strip().lower()
    raw_risk = (risk or "").strip().lower()
    norm_risk = raw_risk or "standard"
    if norm_risk not in MODEL_RISK_LEVELS:
        raise ValueError(f"risk must be one of {', '.join(MODEL_RISK_LEVELS)} (got {risk!r}).")
    if norm_role in _MECHANICAL_ROLES:
        return "mechanical", norm_risk
    if norm_role in _FRONTIER_REVIEW_ROLES:
        return "frontier", norm_risk
    if norm_role == "test-rev":
        return ("frontier" if norm_risk == "high" else "standard"), norm_risk
    if norm_role == "dev":
        return ("standard" if norm_risk == "low" else "frontier"), norm_risk
    return "frontier", norm_risk


def _normalize_model_tiers_arg(
    model_tiers: dict[str, Any] | None,
) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {tier: [] for tier in _profiles.MODEL_TIER_NAMES}
    if not isinstance(model_tiers, dict):
        return out
    for tier in _profiles.MODEL_TIER_NAMES:
        val = model_tiers.get(tier)
        if isinstance(val, str) and val.strip():
            out[tier] = [val.strip()]
        elif isinstance(val, (list, tuple)):
            seen: set[str] = set()
            items: list[str] = []
            for entry in val:
                if isinstance(entry, str) and entry.strip():
                    norm = entry.strip()
                    if norm.lower() not in seen:
                        seen.add(norm.lower())
                        items.append(norm)
            out[tier] = items
    return out


def select_reviewer_model(
    models: list[dict[str, Any]],
    *,
    dev_model: str = "",
    role: str = "adv-rev",
    risk: str | None = None,
    model_tiers: dict[str, list[str]] | None = None,
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
    quota_fallback_models: list[str] | tuple[str, ...] | None = None,
    quota_threshold_pct: int | None = None,
    primary_model: str = "",
) -> dict[str, Any]:
    """Select optimal model honoring 3-tier routing, cross-family policy, and quota failover."""
    threshold = int(quota_threshold_pct) if quota_threshold_pct is not None else int(min_quota_pct)
    routing_tier, normalized_risk = resolve_routing_tier(role, risk)
    explicit_risk = bool((risk or "").strip())
    tiers_norm = _normalize_model_tiers_arg(model_tiers)
    tier_entries = list(tiers_norm.get(routing_tier) or [])
    fb_entries = [
        str(e).strip()
        for e in (quota_fallback_models or [])
        if isinstance(e, str) and str(e).strip()
    ]
    dev_clean = (dev_model or "").strip().lower()
    dev_vendor = "Other"
    if dev_clean:
        for m in models:
            cid = str(m.get("catalog_id") or "").strip().lower()
            lbl = str(m.get("label") or "").strip().lower()
            if dev_clean in {cid, lbl}:
                cand_vendor = str(m.get("vendor_family") or "")
                if cand_vendor in {"Claude", "Gemini", "OpenAI"}:
                    dev_vendor = cand_vendor
                    break
    if dev_vendor == "Other":
        dev_vendor, _, _ = _classify_vendor_and_tier(dev_model)
    if dev_vendor == "Other":
        dev_vendor = "Unknown"

    # Models of an unrecognized vendor are only candidates when no Claude, Gemini, or
    # OpenAI model is available at all.
    vendor_models = [m for m in models if m.get("vendor_family") in {"Claude", "Gemini", "OpenAI"}]
    candidates = vendor_models if vendor_models else list(models)
    frontier = [m for m in candidates if m.get("tier") == "frontier"]
    flash_models = [m for m in candidates if m.get("tier") == "flash"]
    mechanical_models = [m for m in candidates if m.get("tier") in {"lite", "flash"}]

    if routing_tier == "mechanical":
        pool = mechanical_models if mechanical_models else candidates
        preferred_match_tiers: set[str] = {"lite", "flash"}
    elif routing_tier == "standard":
        if tier_entries:
            pool = [m for m in candidates if m.get("tier") in {"flash", "frontier"}] or candidates
            preferred_match_tiers = {"flash", "frontier"}
        elif role == "dev":
            pool = flash_models if flash_models else (frontier if frontier else candidates)
            preferred_match_tiers = {"flash"}
        elif explicit_risk and normalized_risk == "low":
            pool = [m for m in candidates if m.get("tier") in {"flash", "frontier"}] or candidates
            preferred_match_tiers = {"flash", "frontier"}
        else:
            pool = frontier if frontier else candidates
            preferred_match_tiers = {"frontier"}
    else:
        pool = frontier if frontier else candidates
        preferred_match_tiers = {"frontier"}

    effective_fb_entries = list(tier_entries)
    seen_eff = {e.lower() for e in effective_fb_entries}
    if preferred_match_tiers == {"frontier"}:
        for entry in fb_entries:
            if entry.lower() not in seen_eff:
                seen_eff.add(entry.lower())
                effective_fb_entries.append(entry)

    any_known_pct = any(_known_model_pct(m) is not None for m in pool)

    def rank_key(item_with_idx: tuple[int, dict[str, Any]]) -> tuple[int, int, float, int, int]:
        idx, m = item_with_idx
        pct_val = _known_model_pct(m)
        if pct_val is not None:
            eff_pct = float(pct_val)
        elif any_known_pct:
            # Unknown quota ranks below any model with quota left, and above an empty one.
            eff_pct = 0.5
        else:
            eff_pct = 50.0
        tier_pref = 0
        if routing_tier == "mechanical":
            tier_pref = 0 if m.get("tier") == "lite" else (1 if m.get("tier") == "flash" else 2)
        elif routing_tier == "standard" and (
            tier_entries or role == "dev" or (explicit_risk and normalized_risk == "low")
        ):
            tier_pref = 0 if m.get("tier") == "flash" else 1
        healthy_rank = 0 if eff_pct >= threshold else 1
        return (healthy_rank, tier_pref, -eff_pct, int(m.get("cost_rank", 0)), idx)

    is_review_role = role in _REVIEW_ROLES
    override_active = not cross_family_review
    quota_fallback = False
    bucket_fallback_active = False
    reason = ""
    chosen: dict[str, Any] | None = None

    if not pool:
        if routing_tier == "mechanical":
            fallback_id = tier_entries[0] if tier_entries else "flash_lite"
            fb_vendor, fb_tier_lbl, _ = _classify_vendor_and_tier(fallback_id)
            rec_vendor = fb_vendor if fb_vendor != "Other" else "Gemini"
            rec_tier = fb_tier_lbl if tier_entries else "lite"
        elif routing_tier == "standard" and (
            tier_entries or role == "dev" or (explicit_risk and normalized_risk == "low")
        ):
            picked_entry = ""
            for cand in tier_entries:
                c_vendor, _, _ = _classify_vendor_and_tier(cand)
                if (
                    cross_family_review
                    and is_review_role
                    and dev_vendor != "Unknown"
                    and c_vendor == dev_vendor
                ):
                    continue
                picked_entry = cand
                break
            if picked_entry:
                fallback_id = picked_entry
                fb_vendor, fb_tier_lbl, _ = _classify_vendor_and_tier(picked_entry)
                rec_vendor = fb_vendor if fb_vendor != "Other" else dev_vendor
                rec_tier = fb_tier_lbl
            else:
                fallback_id = "flash"
                rec_vendor = "Gemini"
                rec_tier = "flash"
        else:
            fallback_id = "pro" if dev_vendor == "Claude" and cross_family_review else "inherit"
            rec_vendor = "Gemini" if fallback_id == "pro" else dev_vendor
            rec_tier = "frontier"
        return {
            "role": role,
            "risk_level": normalized_risk,
            "routing_tier": routing_tier,
            "model_tiers": tiers_norm,
            "cross_family_review": cross_family_review,
            "override_active": override_active,
            "quota_fallback": True,
            "bucket_fallback_active": False,
            "quota_threshold_pct": threshold,
            "quota_fallback_models": fb_entries,
            "healthy_fallback_buckets": [],
            "depleted_buckets": [],
            "dev_model": dev_model,
            "dev_family": dev_vendor,
            "min_cross_family_quota_pct": min_quota_pct,
            "recommended": {
                "catalog_id": fallback_id,
                "label": fallback_id,
                "vendor_family": rec_vendor,
                "tier": rec_tier,
                "pct": None,
            },
            "reason": "Language Server model catalog unavailable; falling back to subagent tier.",
            "cross_family_status": compute_cross_family_status(
                models, cross_family_review=cross_family_review, min_quota_pct=threshold
            ),
            "models": models,
        }

    low_pools = {
        str(m.get("quota_pool") or "").strip().lower()
        for m in models
        if str(m.get("quota_pool") or "").strip()
        and _known_model_pct(m) is not None
        and _known_model_pct(m) < threshold
    }
    low_families = {
        str(m.get("vendor_family"))
        for m in pool
        if _known_model_pct(m) is not None and _known_model_pct(m) < threshold
    }

    def is_healthy(m: dict[str, Any]) -> bool:
        pool_key = str(m.get("quota_pool") or "").strip().lower()
        if pool_key and pool_key in low_pools:
            return False
        pct_val = _known_model_pct(m)
        if pct_val is None:
            return str(m.get("vendor_family")) not in low_families
        return pct_val >= threshold

    healthy_fb_entries: list[tuple[int, str, dict[str, Any]]] = []
    depleted_fb_entries: list[tuple[int, str, dict[str, Any]]] = []
    seen_healthy_ids: set[str] = set()
    seen_depleted_ids: set[str] = set()
    first_fb_model: dict[str, Any] | None = None
    for fb_idx, entry in enumerate(effective_fb_entries):
        matched = _match_model_entry(entry, models, rank_key, preferred_tiers=preferred_match_tiers)
        if not matched:
            continue
        if first_fb_model is None:
            first_fb_model = matched[0]
        healthy_matches = [m for m in matched if is_healthy(m)]
        if healthy_matches:
            pick = healthy_matches[0]
            cid = str(pick.get("catalog_id") or "")
            if cid and cid not in seen_healthy_ids:
                seen_healthy_ids.add(cid)
                healthy_fb_entries.append((fb_idx, entry, pick))
        else:
            pick = matched[0]
            cid = str(pick.get("catalog_id") or "")
            if cid and cid not in seen_depleted_ids:
                seen_depleted_ids.add(cid)
                depleted_fb_entries.append((fb_idx, entry, pick))

    primary_ref = (primary_model or "").strip() or (dev_model.strip() if role == "dev" else "")
    primary_matches = (
        _match_model_entry(primary_ref, models, rank_key, preferred_tiers=preferred_match_tiers)
        if primary_ref
        else []
    )
    primary_obj = primary_matches[0] if primary_matches else None
    if primary_obj is not None and not is_healthy(primary_obj):
        p_cid = str(primary_obj.get("catalog_id") or "")
        if p_cid and p_cid not in seen_depleted_ids:
            seen_depleted_ids.add(p_cid)
            depleted_fb_entries.insert(0, (-1, primary_ref, primary_obj))

    if cross_family_review and is_review_role and dev_vendor != "Unknown":
        opposite = [
            (i, m)
            for i, m in enumerate(pool)
            if m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
        ]
        healthy_opposite = [(i, m) for i, m in opposite if is_healthy(m)]
        if healthy_opposite:
            healthy_opp_ids = {str(m.get("catalog_id") or "") for _, m in healthy_opposite}
            fb_opp = [
                (fb_idx, m)
                for fb_idx, _, m in healthy_fb_entries
                if str(m.get("catalog_id") or "") in healthy_opp_ids
            ]
            if fb_opp:
                chosen_fb_idx, chosen = fb_opp[0]
                opp_depleted_earlier = any(
                    dep_idx < chosen_fb_idx
                    and m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
                    for dep_idx, _, m in depleted_fb_entries
                )
                if opp_depleted_earlier:
                    bucket_fallback_active = True
                    quota_fallback = True
                    reason = (
                        f"Higher-priority opposite-family bucket below {threshold}% threshold; "
                        f"auto-falling back to healthy opposite-family bucket "
                        f"{chosen['catalog_id']} ({chosen.get('pct')}%) against "
                        f"{dev_vendor} developer."
                    )
                else:
                    reason = (
                        f"Selected healthy opposite-family bucket ({chosen['catalog_id']}, "
                        f"{chosen.get('pct')}% >= {threshold}%) against {dev_vendor} developer."
                    )
            else:
                healthy_opposite.sort(key=rank_key)
                chosen = healthy_opposite[0][1]
                opp_depleted_any = any(
                    m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
                    for _, _, m in depleted_fb_entries
                )
                if opp_depleted_any:
                    bucket_fallback_active = True
                    quota_fallback = True
                    reason = (
                        f"Configured opposite-family bucket(s) below {threshold}% threshold; "
                        f"auto-falling back to healthy opposite-family model "
                        f"{chosen['catalog_id']} ({chosen.get('pct')}%) against "
                        f"{dev_vendor} developer."
                    )
                else:
                    reason = (
                        f"Selected opposite vendor family ({chosen['vendor_family']}) "
                        f"against {dev_vendor} developer."
                    )
        else:
            quota_fallback = True
            if healthy_fb_entries:
                chosen = healthy_fb_entries[0][2]
                bucket_fallback_active = True
                reason = (
                    f"Opposite vendor family quota below {threshold}% threshold; "
                    f"auto-falling back to healthy bucket {chosen['catalog_id']} "
                    f"({chosen.get('pct')}%)."
                )
            else:
                healthy_pool = [(i, m) for i, m in enumerate(pool) if is_healthy(m)]
                ranked_all = sorted(healthy_pool or list(enumerate(pool)), key=rank_key)
                chosen = ranked_all[0][1]
                if fb_entries:
                    bucket_fallback_active = True
                if opposite:
                    reason = (
                        f"Opposite vendor family quota below {threshold}% floor; "
                        f"auto-falling back to {chosen['catalog_id']} ({chosen.get('pct')}%)."
                    )
                else:
                    reason = (
                        f"No enabled non-{dev_vendor} frontier model in catalog; "
                        f"falling back to {chosen['catalog_id']}."
                    )
    elif primary_obj is not None:
        if is_healthy(primary_obj):
            chosen = primary_obj
            reason = (
                f"Primary model bucket {chosen['catalog_id']} is healthy "
                f"({chosen.get('pct')}% >= {threshold}% threshold)."
            )
        else:
            quota_fallback = True
            bucket_fallback_active = True
            p_cid = str(primary_obj.get("catalog_id") or "")
            alt_fb = [
                m for _, _, m in healthy_fb_entries if str(m.get("catalog_id") or "") != p_cid
            ]
            if alt_fb:
                chosen = alt_fb[0]
                reason = (
                    f"Primary bucket {p_cid} ({primary_obj.get('pct')}%) dropped below "
                    f"{threshold}% threshold; auto-falling back to healthy bucket "
                    f"{chosen['catalog_id']} ({chosen.get('pct')}%)."
                )
            else:
                healthy_pool = [(i, m) for i, m in enumerate(pool) if is_healthy(m)]
                ranked = sorted(healthy_pool or list(enumerate(pool)), key=rank_key)
                chosen = ranked[0][1]
                reason = (
                    f"Primary bucket {p_cid} ({primary_obj.get('pct')}%) and configured fallbacks "
                    f"dropped below {threshold}% threshold; falling back to highest remaining "
                    f"quota {chosen['catalog_id']} ({chosen.get('pct')}%)."
                )
    elif effective_fb_entries:
        if healthy_fb_entries:
            chosen = healthy_fb_entries[0][2]
            if first_fb_model is not None and not is_healthy(first_fb_model):
                quota_fallback = True
                bucket_fallback_active = True
                reason = (
                    f"Primary configured bucket {first_fb_model['catalog_id']} "
                    f"({first_fb_model.get('pct')}%) dropped below {threshold}% threshold; "
                    f"auto-falling back to healthy bucket {chosen['catalog_id']} "
                    f"({chosen.get('pct')}%)."
                )
            else:
                reason = (
                    f"Selected healthy {routing_tier}-tier model {chosen['catalog_id']} "
                    f"({chosen.get('pct')}% >= {threshold}% threshold)."
                )
        else:
            healthy_pool = [(i, m) for i, m in enumerate(pool) if is_healthy(m)]
            ranked_all = sorted(healthy_pool or list(enumerate(pool)), key=rank_key)
            chosen = ranked_all[0][1]
            if depleted_fb_entries:
                quota_fallback = True
                bucket_fallback_active = True
            reason = (
                f"All configured fallback buckets below {threshold}% threshold; "
                f"falling back to highest remaining quota {chosen['catalog_id']} "
                f"({chosen.get('pct')}%)."
            )
    else:
        ranked_all = sorted(enumerate(pool), key=rank_key)
        chosen = ranked_all[0][1]
        if override_active:
            reason = (
                f"Operator quota override active (cross_family_review=false); "
                f"selected highest-quota {routing_tier} model {chosen['catalog_id']}."
            )
        else:
            reason = f"Selected {routing_tier} model {chosen['catalog_id']}."

    return {
        "role": role,
        "risk_level": normalized_risk,
        "routing_tier": routing_tier,
        "model_tiers": tiers_norm,
        "cross_family_review": cross_family_review,
        "override_active": override_active,
        "quota_fallback": quota_fallback,
        "bucket_fallback_active": bucket_fallback_active,
        "quota_threshold_pct": threshold,
        "quota_fallback_models": fb_entries,
        "healthy_fallback_buckets": [_bucket_summary(e, m) for _, e, m in healthy_fb_entries],
        "depleted_buckets": [_bucket_summary(e, m) for _, e, m in depleted_fb_entries],
        "dev_model": dev_model,
        "dev_family": dev_vendor,
        "min_cross_family_quota_pct": min_quota_pct,
        "recommended": chosen,
        "reason": reason,
        "cross_family_status": compute_cross_family_status(
            models, cross_family_review=cross_family_review, min_quota_pct=threshold
        ),
        "models": models,
    }


def _resolve_dev_model_for_issue(
    repo_root: Path, explicit_dev_model: str, issue: int | None
) -> str:
    if explicit_dev_model.strip():
        return explicit_dev_model.strip()
    if issue is not None and issue > 0:
        members = _read_runtime_members(repo_root)
        dev_entry = members.get(f"dev-{issue}") or {}
        if isinstance(dev_entry, dict) and str(dev_entry.get("model") or "").strip():
            return str(dev_entry["model"]).strip()
    return (os.environ.get("COORDINATOR_DEV_MODEL") or "").strip()


def _resolve_agentapi_bin() -> str | None:
    """Find the `agentapi` CLI the same way on every host.

    Search order: PATH, the app data directory, up to six ancestors of the sidecar's
    executable data directory, then every `~/.gemini/*/bin/agentapi`. The host's
    ANTIGRAVITY_AGENTAPI_EXE is never run directly: on some hosts it points at a server
    binary, not at the CLI.
    """
    found = shutil.which("agentapi")
    if found:
        return found
    candidates: list[Path] = []
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if app_data:
        candidates.append(Path(app_data) / "bin" / "agentapi")
    exec_data = (os.environ.get("ANTIGRAVITY_EXECUTABLE_DATA_DIR") or "").strip()
    if exec_data:
        cur = Path(exec_data)
        for _ in range(6):
            if cur.parent == cur:
                break
            cur = cur.parent
            candidates.append(cur / "bin" / "agentapi")
    gemini_root = Path.home() / ".gemini"
    try:
        host_dirs = sorted(p for p in gemini_root.iterdir() if p.is_dir())
    except OSError:
        host_dirs = []
    candidates.extend(host_dir / "bin" / "agentapi" for host_dir in host_dirs)
    candidates.append(gemini_root / "antigravity" / "bin" / "agentapi")
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def _exec_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd_args,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def _extract_trailing_json(raw_stdout: str) -> dict[str, Any]:
    text = (raw_stdout or "").strip()
    if not text:
        return {}
    for match in re.finditer(r"\{", text):
        idx = match.start()
        if idx > 0 and text[idx - 1] not in {"\n", "\r", " ", "\t"}:
            continue
        try:
            parsed = json.loads(text[idx:])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue
    return {}


def cmd_models(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    fb_models, q_threshold, q_errors = _profiles.resolve_quota_fallback_settings(cfg)
    model_tiers, tier_errors = _profiles.resolve_model_tiers_settings(cfg)
    all_errors = q_errors + tier_errors
    if all_errors:
        err_msg = "; ".join(all_errors)
        if args.json:
            print(json.dumps({"ok": False, "error": err_msg}, indent=2))
        else:
            print(f"models: {err_msg}", file=sys.stderr)
        return 2
    cross_cfg = bool(cfg.get("cross_family_review", True))
    if getattr(args, "no_cross_family", False):
        cross_cfg = False
    elif getattr(args, "force_cross_family", False):
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(
        repo_root,
        str(args.dev_model or ""),
        args.issue,
    )
    models = cli_attr("discover_available_models", discover_available_models)()
    decision = cli_attr("select_reviewer_model", select_reviewer_model)(
        models,
        dev_model=dev_model,
        role=str(args.role or "adv-rev"),
        risk=getattr(args, "risk", None),
        model_tiers=model_tiers,
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
        quota_fallback_models=fb_models,
        quota_threshold_pct=q_threshold,
        primary_model=str(getattr(args, "primary_model", "") or ""),
    )
    decision["agentapi_available"] = bool(
        cli_attr("_resolve_agentapi_bin", _resolve_agentapi_bin)()
    )
    if args.json:
        print(json.dumps(decision, indent=2))
    else:
        rec = decision["recommended"]
        print(
            f"Recommended ({args.role}): {rec['catalog_id']} "
            f"[{rec['vendor_family']}, quota={rec.get('pct')}%] — {decision['reason']}"
        )
        if decision.get("bucket_fallback_active"):
            print(
                f"Quota bucket failover (<{decision['quota_threshold_pct']}%): "
                f"routing to {rec['catalog_id']} ({rec.get('pct')}%)."
            )
        status = decision["cross_family_status"]
        if status["state"] == "reserve":
            print(
                f"Cross-model reserve: {', '.join(status['families_below_floor'])} below "
                f"{status['min_cross_family_quota_pct']}% — reviews fall back until quota resets."
            )
        for m in models:
            windows = ", ".join(
                f"{w.get('label')}={w.get('pct')}%" for w in (m.get("quota_windows") or [])
            )
            print(
                f"  - {m['catalog_id']:<28} {m['vendor_family']:<8} "
                f"{m['tier']:<9} quota={m.get('pct')}%" + (f" ({windows})" if windows else "")
            )
    return 0


def cmd_register_worker(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    entry = _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=str(args.name).strip(),
        model=str(args.model or "inherit").strip(),
        role=str(args.role or "worker").strip(),
        conversation_id=str(args.conversation_id or "").strip(),
        state=str(args.state or "working").strip(),
    )
    payload = {"name": str(args.name).strip(), **entry}
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Registered worker {payload['name']} (model={payload['model']})")
    return 0


def cmd_spawn_reviewer(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = cli_attr("_runtime_context", _runtime_context)(args)
    issue_num = int(args.issue)
    if issue_num <= 0:
        raise SystemExit("spawn-reviewer requires --issue > 0")
    role = str(args.role).strip()
    worker_name = str(args.name or f"{role}-{issue_num}").strip()

    prompt_body = str(args.prompt or "").strip()
    if args.prompt_file:
        prompt_body = Path(args.prompt_file).expanduser().read_text(encoding="utf-8").strip()
    if not prompt_body:
        raise SystemExit("spawn-reviewer requires --prompt or --prompt-file")

    fb_models, q_threshold, q_errors = _profiles.resolve_quota_fallback_settings(cfg)
    model_tiers, tier_errors = _profiles.resolve_model_tiers_settings(cfg)
    all_errors = q_errors + tier_errors
    if all_errors:
        raise SystemExit("; ".join(all_errors))
    configured_cross_family = bool(cfg.get("cross_family_review", True))
    no_cross_family = bool(getattr(args, "no_cross_family", False))
    force_cross_family = bool(getattr(args, "force_cross_family", False))
    cross_cfg = configured_cross_family
    if no_cross_family:
        cross_cfg = False
    elif force_cross_family:
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(repo_root, str(args.dev_model or ""), issue_num)

    models = cli_attr("discover_available_models", discover_available_models)()
    decision = cli_attr("select_reviewer_model", select_reviewer_model)(
        models,
        dev_model=dev_model,
        role=role,
        risk=getattr(args, "risk", None),
        model_tiers=model_tiers,
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
        quota_fallback_models=fb_models,
        quota_threshold_pct=q_threshold,
    )
    explicit_model = str(args.model or "").strip()
    model_override = bool(explicit_model)
    selected_model = explicit_model or str(decision["recommended"]["catalog_id"]).strip()
    selected_model_family = resolve_selected_model_family(selected_model, models)
    effective_cross_family, cross_family_override = resolve_effective_cross_family_review(
        configured_cross_family_review=configured_cross_family,
        no_cross_family=no_cross_family,
        force_cross_family=force_cross_family,
        dev_family=str(decision.get("dev_family") or ""),
        selected_model_family=selected_model_family,
    )

    graph_info = _profiles.detect_semantic_graph(repo_root, cfg)
    graph_path = graph_info["semantic_graph_detected_path"]
    graph_orientation = graph_info["semantic_graph_orientation"]
    spannercg_info = _profiles.detect_spannercg(repo_root, cfg)
    spannercg_orientation = spannercg_info["spannercg_orientation"]
    spannercg_fields = {
        "spannercg_present": spannercg_info["spannercg_present"],
        "spannercg_repo_id": spannercg_info["spannercg_repo_id"],
        "spannercg_orientation": spannercg_orientation,
    }
    if spannercg_info["spannercg_present"] and spannercg_orientation:
        # SpannerCG takes the place of the static section; its text names the static graph
        # as the fallback. Only a brief that already holds this whole orientation is left
        # as it is: naming one of the tools in passing is not an orientation.
        if spannercg_orientation not in prompt_body:
            prompt_body = (
                f"{_profiles.SPANNERCG_ORIENTATION_HEADING}\n{spannercg_orientation}"
                f"\n\n{prompt_body}"
            )
    elif (
        graph_info["semantic_graph_present"]
        and graph_path
        and graph_orientation
        and graph_path not in prompt_body
    ):
        prompt_body = f"## Turn-1 Semantic Graph Orientation\n{graph_orientation}\n\n{prompt_body}"

    coord_conv = (
        str(args.coordinator_conv or "").strip()
        or (os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or "").strip()
    )
    cli_path = (SCRIPT_DIR / "coord_cli.py").resolve()
    pr_num = (
        int(args.pr)
        if not isinstance(args.pr, bool) and isinstance(args.pr, int) and args.pr > 0
        else None
    )
    pr_flag = f" --pr {pr_num}" if pr_num else ""
    if role == "test-rev":
        verdict_events = "TESTS_APPROVED or TESTS_CHANGES_NEEDED"
    else:
        verdict_events = "ADV_REVIEW_CLEAN or ADV_CHANGES_NEEDED"

    callback_lines = [
        "",
        "---",
        f"## Mandatory Reviewer Completion Callback ({worker_name})",
        f"Repository directory: `{repo_root}`",
        (
            "When your review is complete (and after posting your structured GitHub PR "
            "comment if reviewing a PR):"
        ),
        (
            f"1. Record your typed gate transition on the local board:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"transition --issue {issue_num}{pr_flag} --agent {worker_name} "
            f'--event <{verdict_events}> --reason "<1-line summary>" --post`'
        ),
        (
            f"2. Mark `{worker_name}` idle in `members.json`:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"register-worker --name {worker_name} --model {shlex.quote(selected_model)} "
            f"--role {role} --state waiting`"
        ),
    ]
    if coord_conv:
        callback_lines.append(
            f"3. Wake the Coordinator session immediately with your verdict:\n"
            f"   `agentapi send-message {shlex.quote(coord_conv)} "
            f'"[#{issue_num}] @{worker_name} completed ({selected_model}): <VERDICT + summary>"`'
        )
    full_prompt = prompt_body + "\n" + "\n".join(callback_lines) + "\n"

    agentapi_bin = cli_attr("_resolve_agentapi_bin", _resolve_agentapi_bin)()
    if not agentapi_bin or selected_model in {"inherit"}:
        fallback_payload = {
            "dispatched": False,
            "fallback": "invoke_subagent",
            "worker_name": worker_name,
            "selected_model": selected_model,
            "recommended_subagent_model": (
                "pro"
                if decision["recommended"].get("vendor_family") == "Gemini"
                and decision.get("dev_family") == "Claude"
                else "inherit"
            ),
            "semantic_graph_path": graph_path,
            "semantic_graph_orientation": graph_orientation,
            **spannercg_fields,
            "decision": decision,
        }
        if args.json:
            print(json.dumps(fallback_payload, indent=2))
        else:
            print(
                f"agentapi unavailable; fall back to invoke_subagent "
                f"(Model={fallback_payload['recommended_subagent_model']!r})."
            )
        return 0

    proc = cli_attr("_exec_agentapi", _exec_agentapi)(
        [
            agentapi_bin,
            "new-conversation",
            f"--model={selected_model}",
            f"--title={worker_name} (#{issue_num})",
            full_prompt,
        ]
    )
    parsed = _extract_trailing_json(proc.stdout)
    if proc.returncode != 0 or parsed.get("error"):
        err_msg = str(parsed.get("error") or proc.stderr.strip() or proc.stdout.strip())
        raise SystemExit(f"agentapi new-conversation failed: {err_msg}")

    resp_obj = parsed.get("response") if isinstance(parsed.get("response"), dict) else {}
    new_conv = resp_obj.get("newConversation") or resp_obj.get("new_conversation") or {}
    conv_id = str(new_conv.get("conversationId") or new_conv.get("conversation_id") or "").strip()

    _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=worker_name,
        model=selected_model,
        role=role,
        conversation_id=conv_id,
        state="working",
    )
    board_path = _board_file_path(repo_root, None)
    board_reason = (
        f"explicit --model override ({selected_model})" if model_override else decision["reason"]
    )
    _append_board_entry(
        board_path,
        author="coordinator",
        message=(
            f"[#{issue_num}] Spawned @{worker_name} on `{selected_model}` "
            f"({selected_model_family}) — {board_reason}"
        ),
        issue_num=issue_num,
        kind="brief",
        channel="main",
    )
    cli_attr("record_spawn_capacity_snapshot", record_spawn_capacity_snapshot)(
        repo_root,
        cfg,
        models=models,
        issue_num=issue_num,
        pr_num=pr_num,
        worker_name=worker_name,
        role=role,
        selected_model=selected_model,
        conversation_id=conv_id,
        selected_model_family=selected_model_family,
        configured_cross_family_review=configured_cross_family,
        effective_cross_family_review=effective_cross_family,
        cross_family_override=cross_family_override,
        model_override=model_override,
        quota_fallback=bool(decision["quota_fallback"]),
    )

    out = {
        "dispatched": True,
        "worker_name": worker_name,
        "issue": issue_num,
        "role": role,
        "selected_model": selected_model,
        "vendor_family": selected_model_family,
        "selected_model_family": selected_model_family,
        "conversation_id": conv_id,
        "cross_family_review": decision["cross_family_review"],
        "configured_cross_family_review": configured_cross_family,
        "effective_cross_family_review": effective_cross_family,
        "override_active": decision["override_active"],
        "quota_fallback": decision["quota_fallback"],
        "semantic_graph_path": graph_path,
        "semantic_graph_orientation": graph_orientation,
        **spannercg_fields,
        "reason": decision["reason"],
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        print(f"Spawned {worker_name} on {selected_model} (conversation_id={conv_id or 'unknown'})")
    return 0
