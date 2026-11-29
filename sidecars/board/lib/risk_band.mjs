// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Risk band log reader, latest-vs-initial resolver, and Scorecard per-band calibration.

import { join } from 'node:path';

import { readCached } from './discovery.mjs';
import { parseBoardTimeMs } from './runtime.mjs';

export const RISK_BANDS = ['Low', 'Medium', 'High', 'Unknown'];

export function normalizeRiskBandName(rawBand) {
  const clean = String(rawBand || '').trim().toLowerCase();
  if (clean === 'low') return 'Low';
  if (clean === 'medium') return 'Medium';
  if (clean === 'high') return 'High';
  return 'Unknown';
}

export function normalizeRiskBandRecord(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const pr = Number(raw.pr || 0) || 0;
  const issue = Number(raw.issue || 0) || 0;
  if (!(pr > 0) && !(issue > 0)) return null;
  const reasonsRaw = Array.isArray(raw.reasons) ? raw.reasons : [];
  const missingRaw = Array.isArray(raw.missing_inputs ?? raw.missingInputs)
    ? raw.missing_inputs ?? raw.missingInputs
    : [];
  const ts = String(raw.ts || '');
  const rawInit = raw.is_initial_ready ?? raw.isInitialReady;
  return {
    pr,
    issue,
    repoSlug: String(raw.repo_slug ?? raw.repoSlug ?? ''),
    headOid: String(raw.head_oid ?? raw.headOid ?? ''),
    band: normalizeRiskBandName(raw.band),
    reasons: reasonsRaw.map((r) => String(r || '').trim()).filter(Boolean),
    missingInputs: missingRaw.map((m) => String(m || '').trim()).filter(Boolean),
    ts,
    tsMs: parseBoardTimeMs(ts) || 0,
    isInitialReady: rawInit === true,
    _idx: index,
  };
}

export function readRiskBands(repoRoot, repoSlug = '') {
  if (!repoRoot) return [];
  const filePath = join(repoRoot, '.agents', 'coordinator', 'runtime', 'risk_bands.jsonl');
  const raw = readCached(filePath).text;
  if (!raw) return [];
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const norm = normalizeRiskBandRecord(parsed, i);
      if (!norm) continue;
      if (repoSlug && norm.repoSlug && norm.repoSlug !== repoSlug) continue;
      out.push(norm);
    } catch {
      // Ignore malformed lines cleanly.
    }
  }
  return out;
}

export function latestRiskBandForTicket(
  riskBands = [],
  { prNumber = 0, issue = 0, repoSlug = '' } = {}
) {
  const list = Array.isArray(riskBands) ? riskBands : [];
  const prNum = Number(prNumber || 0) || 0;
  const issNum = Number(issue || 0) || 0;
  if (!(prNum > 0) && !(issNum > 0)) return null;

  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i]?._idx !== undefined ? list[i] : normalizeRiskBandRecord(list[i], i);
    if (!rec) continue;
    if (repoSlug && rec.repoSlug && rec.repoSlug !== repoSlug) continue;
    normalized.push(rec);
  }

  let candidates =
    prNum > 0 ? normalized.filter((r) => r.pr === prNum) : [];
  if (candidates.length === 0 && issNum > 0) {
    candidates = normalized.filter((r) => r.issue === issNum);
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.tsMs - b.tsMs || a._idx - b._idx);
  const latest = candidates[candidates.length - 1];
  return {
    pr: latest.pr,
    issue: latest.issue,
    headOid: latest.headOid,
    band: latest.band,
    reasons: latest.reasons,
    missingInputs: latest.missingInputs,
    ts: latest.ts,
    isInitialReady: latest.isInitialReady,
  };
}

export function resolveInitialRiskBandByUnit(riskBands = [], repoSlug = '') {
  const list = Array.isArray(riskBands) ? riskBands : [];
  const byUnit = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i]?._idx !== undefined ? list[i] : normalizeRiskBandRecord(list[i], i);
    if (!rec || !rec.isInitialReady) continue;
    if (repoSlug && rec.repoSlug && rec.repoSlug !== repoSlug) continue;
    const unit = rec.pr > 0 ? `pr:${rec.pr}` : rec.issue > 0 ? `issue:${rec.issue}` : '';
    if (!unit) continue;
    const existing = byUnit.get(unit);
    if (!existing || rec.tsMs < existing.tsMs || (rec.tsMs === existing.tsMs && rec._idx < existing._idx)) {
      byUnit.set(unit, rec);
    }
  }
  return byUnit;
}

export function summarizeRiskBandCalibration({
  riskBands = [],
  repoSlug = '',
  mergedPrKeys = new Set(),
  escapedMergedKeys = new Set(),
  escapeRateUnknown = false,
} = {}) {
  const initialByUnit = resolveInitialRiskBandByUnit(riskBands, repoSlug);
  const buckets = {
    Low: { band: 'Low', mergedPrs: 0, escapes: 0, ratePct: null },
    Medium: { band: 'Medium', mergedPrs: 0, escapes: 0, ratePct: null },
    High: { band: 'High', mergedPrs: 0, escapes: 0, ratePct: null },
    Unknown: { band: 'Unknown', mergedPrs: 0, escapes: 0, ratePct: null },
    noRecord: { band: 'no record', label: 'no record', mergedPrs: 0, escapes: 0, ratePct: null },
  };

  for (const unit of mergedPrKeys) {
    const initial = initialByUnit.get(unit);
    const key = initial ? initial.band : 'noRecord';
    const target = buckets[key] || buckets.Unknown;
    target.mergedPrs += 1;
    if (escapedMergedKeys.has(unit)) {
      target.escapes += 1;
    }
  }

  for (const grp of Object.values(buckets)) {
    grp.ratePct =
      escapeRateUnknown || grp.mergedPrs === 0
        ? null
        : Math.round((100 * grp.escapes) / grp.mergedPrs);
  }

  const high = buckets.High;
  const low = buckets.Low;
  let calibration;
  if (escapeRateUnknown || high.mergedPrs === 0 || low.mergedPrs === 0) {
    calibration = {
      flagged: false,
      status: 'insufficient_data',
      highRatePct: high.ratePct,
      lowRatePct: low.ratePct,
      message: escapeRateUnknown
        ? 'Escape sweep incomplete; calibration check waits for classified escape records.'
        : 'Need at least 1 merged PR in both High and Low initial bands to check calibration.',
    };
  } else {
    const highRatio = high.escapes / high.mergedPrs;
    const lowRatio = low.escapes / low.mergedPrs;
    if (highRatio <= lowRatio) {
      calibration = {
        flagged: true,
        status: 'miscalibrated',
        highRatePct: high.ratePct,
        lowRatePct: low.ratePct,
        message: `High PRs (${high.ratePct}%, ${high.escapes} of ${high.mergedPrs}) did not escape more often than Low PRs (${low.ratePct}%, ${low.escapes} of ${low.mergedPrs}).`,
      };
    } else {
      calibration = {
        flagged: false,
        status: 'calibrated',
        highRatePct: high.ratePct,
        lowRatePct: low.ratePct,
        message: `High PRs escaped more often (${high.ratePct}%, ${high.escapes} of ${high.mergedPrs}) than Low PRs (${low.ratePct}%, ${low.escapes} of ${low.mergedPrs}).`,
      };
    }
  }

  return {
    bands: buckets,
    calibration,
  };
}
