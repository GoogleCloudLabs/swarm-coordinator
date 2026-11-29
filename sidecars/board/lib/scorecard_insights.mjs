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

// Scorecard insights: area provenance, pitfalls budget/promotion, Gate 2 churn,
// repeat-bounce pattern classification, and the ranked Operator Action Brief.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EFFECT_CHECK_MIN_MERGED_PRS, parseBoardTimeMs } from './runtime.mjs';
import {
  chooseAreaFromLabels,
  compareLexicographically,
  explicitAreaLabels,
  inferAreaSlug,
  isExplicitAreaLabel,
  recordAreaLabels,
} from './gates.mjs';
import {
  ESCAPE_SWEEP_COMMAND,
  humanEscapeClass,
  normalizeAreaScope,
  quantileOfSorted,
  resolveScorecardActionItemKey,
} from './scorecard_metrics.mjs';

// ---------------------------------------------------------------------------
// Scorecard insights: area inference, pitfalls file budget, Gate 2 churn, evidence,
// and the ranked Operator Action Brief
// ---------------------------------------------------------------------------

const GATE2_ORIGIN_BUCKETS = ['MOCK_DRIFT', 'MISSING_AC', 'WEAK_ASSERTION', 'ASYMMETRY', 'RACE_CLOCK'];
const GATE2_ORIGIN_LABELS = {
  MOCK_DRIFT: 'Mocks out of step with the real interface',
  MISSING_AC: 'Acceptance criterion with no test',
  WEAK_ASSERTION: 'Assertion too loose to fail',
  ASYMMETRY: 'One side of a paired case untested',
  RACE_CLOCK: 'Timing or clock dependent test',
};
// Gate 2 findings a fast script can catch without reading the ticket.
const GATE2_LINTABLE_ORIGINS = new Set(['MOCK_DRIFT', 'RACE_CLOCK', 'ASYMMETRY']);
// The Gate 2 card is raised when fewer than this share of tickets left test review with
// no change requested, across at least this many tickets.
const GATE2_CARD_CLEAN_PCT = 60;
const GATE2_CARD_MIN_TICKETS = 4;
// The kinds of finding a fast script can check, each with the words that identify it.
// Nothing else is called script-checkable: a cause such as INFRA, or a word such as
// "config" in a finding, does not make it so.
export const SCRIPT_CHECKABLE_FINDINGS = [
  {
    kind: 'lockfile',
    label: 'Lockfile not updated',
    words: /\block ?files?\b|\b(?:package-lock|yarn\.lock|pnpm-lock|uv\.lock|poetry\.lock|cargo\.lock|go\.sum)\b/i,
  },
  {
    kind: 'unused_code',
    label: 'Unused import, variable or dead code',
    words: /\bunused (?:import|variable|argument|parameter|function|code)s?\b|\bdead code\b/i,
  },
  {
    kind: 'lint_format',
    label: 'Lint or format error',
    words: /\blint(?:er|ing)?\b|\bformatt?(?:er|ing)\b|\b(?:ruff|eslint|prettier|flake8|gofmt|rustfmt)\b/i,
  },
  {
    kind: 'type_check',
    label: 'Type check error',
    words: /\btype[- ]?check(?:er|ing|s)?\b|\btype errors?\b|\b(?:mypy|pyright|tsc)\b/i,
  },
  {
    kind: 'schema_drift',
    label: 'Schema or generated file out of step with its source',
    words: /\bschema (?:drift(?:ed|s|ing)?|mismatch|parity)\b|\b(?:golden|snapshot|generated) files? (?:(?:is|was|are|were) )?(?:not (?:updated|regenerated)|out of date|stale)\b|\bout of (?:sync|step) with\b/i,
  },
  {
    kind: 'env_example',
    label: 'Setting missing from the example environment file',
    words: /\.env\.example\b/i,
  },
];

// The kind of script-checkable finding a text names, or '' when it names none.
export function scriptCheckableKind(text) {
  const src = typeof text === 'string' ? text : '';
  if (!src.trim()) return '';
  return SCRIPT_CHECKABLE_FINDINGS.find((entry) => entry.words.test(src))?.kind || '';
}

// A pull request joins a repeat-pattern card through its files when it shares at least
// this share of the changed files of whichever of the two changed fewer, or through its
// finding when the two findings share at least this many distinctive words and at least
// this share of the distinctive words of the shorter finding.
export const PATTERN_SHARED_FILE_SHARE = 0.5;
export const PATTERN_SHARED_WORDS = 2;
export const PATTERN_SHARED_WORD_SHARE = 1 / 3;

export const PITFALL_MAX_BULLETS = 35;
export const PITFALL_MAX_BYTES = 12 * 1024;
export const PITFALL_TARGET_BYTES = 10 * 1024;
const PITFALL_AREA_TAG_RE = /(?:\[\s*)?\barea:([a-z0-9][a-z0-9_-]*)\b(?:\s*\])?/gi;
const PITFALL_GLOBAL_HEADING_RE = /global|cross[- ]cutting|repo[- ]wide|general|all areas/i;

const BRIEF_TIERS = {
  deterministic_check: { tier: 1, label: '⚡ Promote to Fast Deterministic Check (<5s)' },
  wave_config: { tier: 2, label: '🧭 Adjust Wave / Gate Config' },
  pitfall_rule: { tier: 3, label: '📌 Keep / Add Compact [area:*] Pitfall or Gate 2 Rule' },
  do_not: { tier: 4, label: '🛑 Do NOT Promote / Do NOT Add to Default verify-gate' },
};

export function describeAreaProvenance({ area = '', areaSource = '', otherAreaLabels = [], areas = [] } = {}) {
  const others = explicitAreaLabels(otherAreaLabels).sort(compareLexicographically);
  const memberAreas = [
    ...new Set((Array.isArray(areas) ? areas : []).map((a) => String(a || '').trim()).filter(Boolean)),
  ].sort(compareLexicographically);
  if (areaSource === 'issue_label') return 'area from issue label';
  if (areaSource === 'changed_files') return 'area from issue labels, chosen by changed files';
  if (areaSource === 'shared_files') {
    return memberAreas.length
      ? `area from shared files across member areas (${memberAreas.join(', ')})`
      : 'area from member labels, chosen by shared files';
  }
  if (areaSource === 'cross_area_global') {
    return memberAreas.length
      ? `area:global (shared files did not decide across member areas: ${memberAreas.join(', ')})`
      : 'area:global (shared files did not decide)';
  }
  if (areaSource === 'tie_lexicographic') {
    return others.length
      ? `area from issue labels (files did not decide; other labels: ${others.join(', ')})`
      : 'area from issue labels (files did not decide)';
  }
  if (areaSource === 'inferred' || String(area).startsWith('inferred:')) {
    return 'area guessed from changed files';
  }
  if (areaSource === 'repo_wide' || area === 'repo-wide' || area === 'unscoped') {
    return 'no area label or matching changed files (repo-wide)';
  }
  if (isExplicitAreaLabel(area)) return 'area from issue label';
  return '';
}

// The area a ticket is grouped under: its area:* label(s), else a guess from its files
// (written "inferred:<slug>"). An epic label or an epic number is not an area.
export function resolveRecordArea(record, fallback = 'unscoped') {
  const labels = recordAreaLabels(record);
  if (labels.length > 0) {
    return chooseAreaFromLabels(labels, record?.changedFiles || []).area;
  }
  const slug = inferAreaSlug(record?.changedFiles || [], record?.title || '');
  return slug ? `inferred:${slug}` : fallback;
}

// Size and tag health of review-pitfalls.md. Every bullet is prompt text that workers read,
// so the file has a budget; bullets also need an [area:<slug>] tag so `pitfalls --area` can
// leave out rules that do not apply to a ticket.
export function auditPitfallsText(text) {
  const src = String(text || '');
  let bulletCount = 0;
  let untaggedBullets = 0;
  const byArea = new Map();
  let headingTags = [];
  const tagsIn = (line) =>
    [...line.matchAll(PITFALL_AREA_TAG_RE)].map((m) => m[1].toLowerCase().replace(/[\s_]+/g, '-'));
  for (const line of src.split('\n')) {
    if (line.startsWith('## ')) {
      headingTags = tagsIn(line);
      if (headingTags.length === 0 && PITFALL_GLOBAL_HEADING_RE.test(line.slice(3))) {
        headingTags = ['global'];
      }
      continue;
    }
    if (!/^ ?[-*]\s+\S/.test(line)) continue;
    bulletCount += 1;
    const inline = tagsIn(line);
    const tags = inline.length ? inline : headingTags;
    if (tags.length === 0) {
      untaggedBullets += 1;
      byArea.set('untagged', (byArea.get('untagged') || 0) + 1);
    }
    for (const tag of tags) byArea.set(tag, (byArea.get(tag) || 0) + 1);
  }
  const byteSize = Buffer.byteLength(src, 'utf-8');
  const bloated = bulletCount > PITFALL_MAX_BULLETS || byteSize > PITFALL_MAX_BYTES;
  return {
    bulletCount,
    byteSize,
    approxTokens: Math.floor(byteSize / 4),
    byAreaCounts: Object.fromEntries(
      [...byArea.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    ),
    untaggedBullets,
    status: bloated ? 'bloated' : 'healthy',
    maxBullets: PITFALL_MAX_BULLETS,
    maxBytes: PITFALL_MAX_BYTES,
    targetBytes: PITFALL_TARGET_BYTES,
  };
}

export function snippet(text, max = 160) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// Words that label a review record (which round, which cause, which kind of pass) and say
// nothing about what was found.
const REVIEW_LABEL_WORDS = new Set([
  'round', 'rounds', 'review', 'reviews', 'rereview', 'delta', 'local', 'verdict', 'also',
  'changes', 'requested', 'needed', 'blocker', 'blockers', 'bounce', 'bounced', 'spec',
  'plan', 'infra', 'none', 'null', 'unknown', 'todo',
]);
const COMMON_WORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'does', 'into', 'when', 'then', 'than', 'they',
  'them', 'were', 'will', 'been', 'being', 'which', 'what', 'where', 'while', 'there',
  'their', 'these', 'those', 'should', 'would', 'could', 'must', 'only', 'more', 'some',
  'each', 'every', 'other', 'over', 'under', 'about', 'after', 'before', 'because', 'still',
  'even', 'such', 'both', 'same', 'very', 'just', 'like', 'onto', 'upon', 'without', 'instead',
]);
// Words nearly every review finding uses. They say too little to name a finding or to
// link two findings to each other.
const GENERIC_REVIEW_WORDS = new Set([
  'test', 'tests', 'tested', 'testing', 'untested', 'code', 'change', 'changed', 'file',
  'files', 'case', 'cases', 'check', 'checks', 'checked', 'missing', 'failing', 'fails',
  'failed', 'failure', 'error', 'errors', 'issue', 'issues', 'incomplete', 'wrong', 'broken',
  'needs', 'need', 'make', 'makes', 'added', 'adds', 'path', 'paths', 'line', 'lines',
  'function', 'method', 'value', 'values', 'covered', 'coverage', 'cover', 'thread',
  'threads', 'comment', 'comments', 'finding', 'findings', 'defect', 'defects', 'valid',
]);

// The plain words of a text, in lower case: four letters or more, with record labels
// (round numbers, event and cause names such as BOT_BLOCKER, pull request and commit
// references) and the most common English words left out.
function contentWords(text) {
  const cleaned = String(text || '')
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, ' ')
    .replace(/[#@][A-Za-z0-9]+/g, ' ')
    .toLowerCase();
  const out = [];
  for (const word of cleaned.split(/[^\p{L}]+/u)) {
    if (!word || REVIEW_LABEL_WORDS.has(word) || COMMON_WORDS.has(word)) continue;
    const loChars = word.match(/\p{General_Category=Other_Letter}/gu);
    if (loChars && loChars.length >= 2) {
      for (let i = 0; i + 1 < loChars.length; i += 2) {
        out.push(loChars[i] + loChars[i + 1]);
      }
      continue;
    }
    if (word.length < 4) continue;
    out.push(word);
  }
  return out;
}

// The words that can link two findings: the content words that are not used by nearly
// every finding.
export function distinctiveWords(text) {
  return new Set(contentWords(text).filter((word) => !GENERIC_REVIEW_WORDS.has(word)));
}

// What a change request found, from its recorded reason: the reason with a leading label
// such as "Round 1:" or "PR #12 Round 2 CHANGES_REQUESTED:" taken off. A reason that is
// only a label ("Round 1", "BOT_BLOCKER", an empty text), or that holds fewer than two
// distinctive words ("5 review threads", "Missing tests"), names no finding and gives ''.
export function findingText(reason) {
  if (typeof reason !== 'string') return '';
  let body = reason.replace(/\s+/g, ' ').trim();
  const colon = body.indexOf(':');
  if (colon >= 0) {
    const label = body.slice(0, colon).replace(/\([^)]*\)/g, ' ');
    if (distinctiveWords(label).size === 0) body = body.slice(colon + 1).trim();
  }
  body = body.replace(/^(?:round|r)\s*\d+(?:\s*\/\s*\d+)?\s*[-–—.,;]\s+/i, '');
  return distinctiveWords(body).size >= 2 ? body : '';
}

// The kind of test problem a test change request names: its `test_category`, or, on older
// rows, a test category kept in `origin`. A cause such as CODE_BUG is not a test category.
function gate2CategoryOf(tr) {
  for (const raw of [tr?.test_category, tr?.origin]) {
    const name = String(raw || '').trim().toUpperCase();
    if (GATE2_ORIGIN_BUCKETS.includes(name)) return name;
  }
  return '';
}

// Gate 2 (test review) clean rate and what the change requests on record found.
// `sample` holds the tickets that reached the gate and left it, `clean` those that left
// with no change requested. Only change requests of tickets in the sample are read.
export function summarizeGate2Churn({ sample, clean, rowByIssue, transitions, areaOf }) {
  const evaluated = sample.size;
  const churnedIssues = [...sample].filter((n) => !clean.has(n)).sort((a, b) => a - b);
  const churnedSet = new Set(churnedIssues);
  const cleanPct = evaluated ? Math.round(((evaluated - churnedIssues.length) / evaluated) * 100) : null;
  const categoryCounts = {};
  const reasons = [];
  const seen = new Set();
  let changeRequests = 0;
  let rowsWithoutFinding = 0;
  for (const tr of [...transitions].reverse()) {
    if (String(tr.event || '').toUpperCase() !== 'TESTS_CHANGES_NEEDED') continue;
    if (!churnedSet.has(Number(tr.issue))) continue;
    changeRequests += 1;
    const category = gate2CategoryOf(tr);
    if (category) categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    const text = snippet(findingText(tr.reason));
    if (!text) {
      rowsWithoutFinding += 1;
      continue;
    }
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    reasons.push({ issue: Number(tr.issue), origin: category, text });
  }
  const areaCounts = {};
  for (const issue of churnedIssues) {
    const r = rowByIssue.get(issue);
    if (!r) continue;
    const a = areaOf(r);
    areaCounts[a] = (areaCounts[a] || 0) + 1;
  }
  const byCount = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
  const topArea = Object.entries(areaCounts).sort(byCount)[0]?.[0] || '';
  const sortedCategories = Object.entries(categoryCounts).sort(byCount);
  const topOrigin = sortedCategories[0]?.[0] || '';
  const detected = evaluated >= GATE2_CARD_MIN_TICKETS && cleanPct < GATE2_CARD_CLEAN_PCT;
  const areaTag = topArea.replace(/^inferred:/, 'area:') || 'area:<x>';
  // A named mechanical category is enough for a fast check. A checklist bullet needs a
  // finding to name. With neither there is nothing to turn into a rule.
  const recommendationKind = GATE2_LINTABLE_ORIGINS.has(topOrigin)
    ? 'hygiene_check'
    : reasons.length > 0
    ? 'checklist'
    : 'none';
  let recommendation = '';
  if (detected && recommendationKind === 'hygiene_check') {
    recommendation = `Add a fast test-file hygiene check (a script that runs in seconds) for "${
      GATE2_ORIGIN_LABELS[topOrigin] || topOrigin
    }" and run it before test review.`;
  } else if (detected && recommendationKind === 'checklist') {
    recommendation = `Add one short [${areaTag}] Gate 2 checklist bullet that names the missed case, so red tests cover it on the first round.`;
  }
  return {
    detected,
    evaluated,
    churned: churnedIssues.length,
    gate2CleanPct: cleanPct,
    issues: churnedIssues,
    changeRequests,
    rowsWithoutFinding,
    topArea,
    topOrigin,
    topOriginLabel: GATE2_ORIGIN_LABELS[topOrigin] || '',
    origins: sortedCategories.map(([origin, count]) => ({
      origin,
      count,
      label: GATE2_ORIGIN_LABELS[origin] || origin,
    })),
    reasons: reasons.slice(0, 4),
    recommendationKind,
    recommendation,
  };
}

// One verdict per Scorecard item, so the operator can see what to do with each one
// without reading the whole panel.
export const REC_VERDICTS = {
  do: { order: 0, label: '✅ Do it' },
  blocked: { order: 1, label: '🧹 Compact first' },
  analyze: { order: 2, label: '🔎 Needs analysis' },
  watch: { order: 3, label: '👀 Watch, no action yet' },
  dont: { order: 4, label: "🛑 Don't act" },
  done: { order: 5, label: '✓ Done' },
};

export function makeRec(verdict, why, actionKey = '', buttonLabel = '', extra = {}) {
  const v = REC_VERDICTS[verdict] ? verdict : 'analyze';
  return { verdict: v, label: REC_VERDICTS[v].label, why, actionKey, buttonLabel, ...extra };
}

export function sortByRec(items) {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort(
      (a, b) =>
        (REC_VERDICTS[a.item.rec?.verdict]?.order ?? 9) -
          (REC_VERDICTS[b.item.rec?.verdict]?.order ?? 9) || a.idx - b.idx
    )
    .map((x) => x.item);
}

export function summarizeRecs(...lists) {
  const out = Object.fromEntries(Object.keys(REC_VERDICTS).map((k) => [k, 0]));
  for (const list of lists) {
    for (const item of list || []) {
      const v = item?.rec?.verdict;
      if (v && v in out) out[v] += 1;
    }
  }
  return out;
}

export const ANALYSIS_REQUESTED_WHY = 'Analysis was requested from the Coordinator. Wait for its report before acting.';
export const isLooseArea = (area) => !area || area === 'repo-wide' || area === 'unscoped';

const EFFECT_CHECK_SKIPPED_ACTIONS = new Set(['analyze_item', 'compact_pitfalls']);

export function buildActionStateView(act, effect = null) {
  if (!act || typeof act !== 'object') return null;
  return {
    id: String(act.id || ''),
    action: String(act.action || ''),
    key: String(act.key || ''),
    area: String(act.area || ''),
    state: String(act.state || 'requested'),
    requestedAt: String(act.requestedAt || ''),
    acknowledgedAt: String(act.acknowledgedAt || ''),
    completedAt: String(act.completedAt || ''),
    declinedAt: String(act.declinedAt || ''),
    link: String(act.link || ''),
    reason: String(act.reason || ''),
    effect: effect || null,
  };
}

export function evaluateScorecardActionEffects({
  actionsMap = {},
  fullList = [],
  transitionList = [],
  gateReceipts = [],
  repoEscapes = [],
  repoCiFailures = [],
  resolveRecordArea,
  reviewFactsByIssue,
  reviewOfFacts,
  reviewOf,
  rowByIssueAll,
  reviewsFromRecords = false,
  minMergedPrs = EFFECT_CHECK_MIN_MERGED_PRS,
  // True while the escape rate is not known (see computeScorecard): no escape rate of an
  // area is then measured either.
  escapeRateUnknown = false,
}) {
  const effectsById = new Map();
  const actionEffects = [];
  const actionMeasures = {};
  if (!actionsMap || typeof actionsMap !== 'object') {
    return { effectsById, actionEffects, actionMeasures };
  }

  // Only a fix with a measure named when it was requested is checked. A request for
  // analysis or for compacting the lessons file changes no measure.
  const measured = Object.values(actionsMap).filter(
    (a) =>
      a &&
      typeof a === 'object' &&
      !EFFECT_CHECK_SKIPPED_ACTIONS.has(String(a.action || '')) &&
      a.baseline &&
      typeof a.baseline === 'object' &&
      a.baseline.metric
  );
  const doneEntries = measured.filter((a) => a.state === 'done');
  const pendingEntries = measured.filter(
    (a) => a.state === 'requested' || a.state === 'acknowledged'
  );
  if (measured.length === 0) {
    return { effectsById, actionEffects, actionMeasures };
  }

  const rowByIssue = new Map(fullList.map((r) => [Number(r.issue), r]));
  const prUnits = new Map(); // prNum -> { pr, issues: Set, areas: Set, mergedAtMs: number }
  const ensurePrUnit = (prNum) => {
    let u = prUnits.get(prNum);
    if (!u) {
      u = { pr: prNum, issues: new Set(), areas: new Set(), mergedAtMs: 0 };
      prUnits.set(prNum, u);
    }
    return u;
  };

  for (const r of fullList) {
    if (!(r.merged || r.gate === 6)) continue;
    const prNum = Number(r.linkedPr?.number || r.prNumber || r.pr || 0);
    if (!(prNum > 0)) continue;
    const u = ensurePrUnit(prNum);
    const iss = Number(r.issue || 0);
    if (iss > 0) u.issues.add(iss);
    const ar = normalizeAreaScope(resolveRecordArea(r));
    if (ar) u.areas.add(ar);
    const ms = parseBoardTimeMs(r.mergedAt || '');
    if (ms > u.mergedAtMs) u.mergedAtMs = ms;
  }

  for (const tr of transitionList) {
    if (String(tr.event || '').toUpperCase() !== 'MERGED') continue;
    const prNum = Number(tr.pr || 0);
    if (!(prNum > 0)) continue;
    const u = ensurePrUnit(prNum);
    const iss = Number(tr.issue || 0);
    if (iss > 0) {
      u.issues.add(iss);
      const row = rowByIssue.get(iss);
      if (row) {
        const ar = normalizeAreaScope(resolveRecordArea(row));
        if (ar) u.areas.add(ar);
      }
    }
    const trArea = normalizeAreaScope(tr.area);
    if (trArea) u.areas.add(trArea);
    const ms = parseBoardTimeMs(tr.ts || tr.time || '');
    if (ms > u.mergedAtMs) u.mergedAtMs = ms;
  }

  const escapedPrSet = new Set(
    repoEscapes
      .filter((e) => humanEscapeClass(e) === 'escape' && Number(e.pr) > 0)
      .map((e) => Number(e.pr))
  );
  const ciFailedPrSet = new Set(
    repoCiFailures
      .filter((c) => String(c.category || '') !== 'TRANSIENT_INFRA' && Number(c.pr) > 0)
      .map((c) => Number(c.pr))
  );

  const measureSubset = (metric, units, prefix = '') => {
    const issueSet = new Set();
    for (const u of units) {
      for (const iss of u.issues) issueSet.add(iss);
    }
    if (metric === 'area_escape_rate_pct') {
      if (escapeRateUnknown || units.length === 0) return null;
      const hits = units.filter((u) => escapedPrSet.has(u.pr)).length;
      return Math.round((100 * hits) / units.length);
    }
    if (metric === 'area_ci_failure_rate_pct') {
      if (units.length === 0) return null;
      const hits = units.filter((u) => ciFailedPrSet.has(u.pr)).length;
      return Math.round((100 * hits) / units.length);
    }
    if (metric === 'verify_gate_median_minutes') {
      const cleanPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
      const matching = (gateReceipts || []).filter((gr) => {
        if (!issueSet.has(Number(gr.issue || 0))) return false;
        if (!(Number(gr.gateCmdSeconds || gr.durationSeconds || 0) > 0)) return false;
        if (!cleanPrefix) return true;
        const files = Array.isArray(gr.changedFiles) ? gr.changedFiles : [];
        return files.length > 0 && files.every((f) => f.startsWith(`${cleanPrefix}/`));
      });
      if (matching.length === 0) return null;
      const mins = matching
        .map((gr) => Number(gr.gateCmdSeconds || gr.durationSeconds || 0) / 60)
        .sort((a, b) => a - b);
      return Math.round(quantileOfSorted(mins, 0.5) * 10) / 10;
    }
    const rvs = [...issueSet]
      .map((iss) =>
        reviewsFromRecords
          ? reviewOfFacts(reviewFactsByIssue.get(iss), rowByIssueAll.get(iss) || rowByIssue.get(iss))
          : reviewOf(rowByIssue.get(iss) || {})
      )
      .filter((rv) => rv && rv.gate4Sample);
    if (rvs.length === 0) return null;
    if (metric === 'adv_rounds_median') {
      const rounds = rvs
        .map((rv) => Number(rv.advRounds || 0))
        .filter((n) => n > 0)
        .sort((a, b) => a - b);
      return rounds.length > 0 ? Math.round(quantileOfSorted(rounds, 0.5) * 10) / 10 : null;
    }
    const bouncedCount = rvs.filter((rv) => !rv.gate4Clean || rv.bounced).length;
    return Math.round((100 * bouncedCount) / rvs.length);
  };

  const defaultMetricForAction = (actName) => {
    if (actName === 'distill_latency_churn') {
      return { metric: 'adv_rounds_median', label: 'Gate 4 adversarial rounds', unit: ' rounds' };
    }
    if (actName === 'propose_scoped_gate') {
      return { metric: 'verify_gate_median_minutes', label: 'Local verify-gate median', unit: 'm' };
    }
    if (actName === 'distill_escape') {
      return { metric: 'area_escape_rate_pct', label: 'Human escape rate', unit: '%' };
    }
    if (actName === 'distill_ci_failure' || actName === 'file_ci_issue') {
      return { metric: 'area_ci_failure_rate_pct', label: 'CI failure rate', unit: '%' };
    }
    return { metric: 'area_bounce_rate_pct', label: 'Gate 4 bounce rate', unit: '%' };
  };

  const allUnitsSorted = [...prUnits.values()].sort((a, b) =>
    a.mergedAtMs !== b.mergedAtMs ? a.mergedAtMs - b.mergedAtMs : a.pr - b.pr
  );
  // The pull requests a measure is about: those of the area, and for a scoped gate only
  // those with a gate run whose files all sit under the prefix.
  const unitsFor = (targetArea, metric, prefix) => {
    let units = allUnitsSorted.filter((u) => !targetArea || u.areas.has(targetArea));
    const cleanPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
    if (metric === 'verify_gate_median_minutes' && cleanPrefix) {
      const issuesUnderPrefix = new Set();
      for (const gr of gateReceipts || []) {
        const files = Array.isArray(gr.changedFiles) ? gr.changedFiles : [];
        if (files.length > 0 && files.every((f) => f.startsWith(`${cleanPrefix}/`))) {
          issuesUnderPrefix.add(Number(gr.issue || 0));
        }
      }
      units = units.filter((u) => [...u.issues].some((iss) => issuesUnderPrefix.has(iss)));
    }
    return units;
  };

  // What each requested fix measures right now. `coord_cli.py operator-action` stores it
  // as the baseline when the fix is marked done.
  for (const act of pendingEntries) {
    const cfg = act.baseline;
    const targetArea = normalizeAreaScope(cfg.area || act.area || '');
    const value = measureSubset(
      String(cfg.metric),
      unitsFor(targetArea, String(cfg.metric), cfg.prefix),
      String(cfg.prefix || '')
    );
    actionMeasures[String(act.id || '')] = value;
  }

  for (const act of doneEntries) {
    const baseCfg = act.baseline;
    const defMeta = defaultMetricForAction(act.action);
    const metric = String(baseCfg.metric);
    const unit = String(baseCfg.unit || defMeta.unit);
    const label = String(baseCfg.label || defMeta.label);
    const targetArea = normalizeAreaScope(baseCfg.area || act.area || '');
    const prefix = String(baseCfg.prefix || '');
    const appliedIso = String(baseCfg.appliedAt || act.completedAt || act.updatedAt || '');
    const appliedMs = parseBoardTimeMs(appliedIso);
    const priorSet = new Set(
      (Array.isArray(baseCfg.mergedPrsAtApply) ? baseCfg.mergedPrsAtApply : [])
        .map((n) => Number(n))
        .filter((n) => n > 0)
    );

    const matchingUnits = unitsFor(targetArea, metric, prefix);
    const isPrior = (u) =>
      priorSet.has(u.pr) || (appliedMs > 0 && u.mergedAtMs > 0 && u.mergedAtMs <= appliedMs);
    const priorUnits = matchingUnits.filter(isPrior);
    const laterUnits = matchingUnits.filter((u) => !isPrior(u));

    const stored =
      typeof baseCfg.value === 'number' && Number.isFinite(baseCfg.value)
        ? Math.round(baseCfg.value * 10) / 10
        : null;
    // A record from before the value was stored: the same measure over the pull requests
    // that were merged when the fix was applied.
    const baselineValue = stored !== null ? stored : measureSubset(metric, priorUnits, prefix);

    const areaLabel = targetArea || (prefix ? `${prefix}/**` : 'repo-wide');
    const laterCount = laterUnits.length;
    const common = {
      id: String(act.id || ''),
      action: String(act.action || ''),
      key: String(act.key || ''),
      area: areaLabel,
      link: String(act.link || ''),
      metric,
      label,
      unit,
      baselineValue,
      afterValue: null,
      delta: null,
      moved: null,
      laterMergedPrs: laterCount,
      requiredMergedPrs: minMergedPrs,
    };
    const measuredAfter = laterCount >= minMergedPrs ? measureSubset(metric, laterUnits, prefix) : null;
    let effectObj;
    if (baselineValue === null || !Number.isFinite(baselineValue)) {
      effectObj = {
        ...common,
        status: 'no_baseline',
        summary: `No measure was on record for ${areaLabel} when this fix was applied, so its effect cannot be checked.`,
      };
    } else if (laterCount < minMergedPrs) {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `Waiting for ${minMergedPrs - laterCount} more merged PR(s) in ${areaLabel} (${laterCount}/${minMergedPrs} since fix).`,
      };
    } else if (measuredAfter === null && escapeRateUnknown && metric === 'area_escape_rate_pct') {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `The escape rate is not known yet, so the effect of this fix cannot be checked. Run "${ESCAPE_SWEEP_COMMAND}".`,
      };
    } else if (measuredAfter === null) {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `${laterCount} PR(s) merged in ${areaLabel} since the fix, but none of them has this measure on record yet.`,
      };
    } else if (baselineValue === 0 && measuredAfter === 0) {
      effectObj = {
        ...common,
        afterValue: 0,
        delta: 0,
        status: 'held_at_zero',
        summary: `Stayed at 0${unit} across ${laterCount} later merged PRs in ${areaLabel}. It was already 0${unit} when the fix was applied, so it could not go lower.`,
      };
    } else {
      const moved = measuredAfter < baselineValue;
      effectObj = {
        ...common,
        afterValue: measuredAfter,
        delta: Math.round((measuredAfter - baselineValue) * 10) / 10,
        moved,
        status: moved ? 'improved' : 'did_not_move',
        summary: moved
          ? `Moved: ${baselineValue}${unit} → ${measuredAfter}${unit} across ${laterCount} later merged PRs in ${areaLabel}.`
          : `Did not move: ${baselineValue}${unit} → ${measuredAfter}${unit} across ${laterCount} later merged PRs in ${areaLabel}.`,
      };
    }
    effectsById.set(String(act.id || ''), effectObj);
    actionEffects.push(effectObj);
  }

  const orderRank = { did_not_move: 0, improved: 1, held_at_zero: 2, waiting: 3, no_baseline: 4 };
  actionEffects.sort(
    (a, b) => (orderRank[a.status] ?? 9) - (orderRank[b.status] ?? 9) || a.id.localeCompare(b.id)
  );
  return { effectsById, actionEffects, actionMeasures };
}

export function buildOperatorBrief({
  pitfallCandidates,
  singlePrBlips,
  gate2Churn,
  pitfallHealth,
  areaLabelCoverage,
  latencyBottlenecks,
  latencyResolved,
  scopedGateBlindSpots,
  slowGate,
  undistilledEscapes,
  promotedSet = new Set(),
  operatorActions = {},
  effectsById = new Map(),
}) {
  const cards = [];
  const add = (tierKey, score, card) => {
    const tier = BRIEF_TIERS[tierKey];
    // A card with only text to act on is sent to the Coordinator as a directive.
    const operatorAction =
      card.operatorAction ||
      (tierKey !== 'do_not' && !card.noSend
        ? {
            action: 'apply_brief_card',
            cardId: card.id,
            title: card.title,
            evidence: card.evidence,
            text: card.action,
          }
        : null);
    const { noSend, ...rest } = card;
    const slotKey = operatorAction
      ? `${operatorAction.action}::${
          resolveScorecardActionItemKey(operatorAction.action, operatorAction) || card.id
        }`
      : '';
    const actRec =
      (slotKey && operatorActions?.[slotKey]) ||
      operatorActions?.[`apply_brief_card::${card.id}`] ||
      null;
    const actionState = actRec ? buildActionStateView(actRec, effectsById.get(actRec.id) || null) : null;
    const isActedOrPending = actionState
      ? actionState.state === 'requested' ||
        actionState.state === 'acknowledged' ||
        actionState.state === 'done'
      : promotedSet.has(`brief:${card.id}`);
    cards.push({
      tierKey,
      tier: tier.tier,
      tierLabel: tier.label,
      score,
      panel: '',
      buttonLabel: operatorAction ? '📨 Send to Coordinator' : '',
      requested: isActedOrPending,
      actionState,
      ...rest,
      operatorAction,
    });
  };
  const bloated = pitfallHealth?.status === 'bloated';

  // One card per scoped gate, however many tests it skips.
  const spotsByPattern = new Map();
  for (const spot of scopedGateBlindSpots || []) {
    const key = String(spot.pattern || '');
    if (!spotsByPattern.has(key)) spotsByPattern.set(key, []);
    spotsByPattern.get(key).push(spot);
  }
  for (const [pattern, spots] of [...spotsByPattern.entries()].slice(0, 2)) {
    const first = spots[0];
    const files = spots.map((sp) => sp.test_file);
    const shown = files.slice(0, 3).join(', ');
    const more = files.length > 3 ? ` (+${files.length - 3} more)` : '';
    add('deterministic_check', 95, {
      id: `blind_spot:${pattern}`,
      title:
        spots.length === 1
          ? `Scoped gate "${pattern}" skips a test that reads ${first.prefix}/`
          : `Scoped gate "${pattern}" skips ${spots.length} tests that read ${first.prefix}/`,
      evidence:
        spots.length === 1
          ? `${first.test_file} reads ${first.prefix}/ (${first.reference}), but the scoped command "${snippet(first.command, 70)}" does not run it.`
          : `${shown}${more} read ${first.prefix}/, but the scoped command "${snippet(first.command, 70)}" runs none of them.`,
      action:
        spots.length === 1
          ? first.fix
          : `Extend scoped_gates["${pattern}"] so it also runs: ${shown}${more}.`,
      impact: 'A change under that path can no longer pass the local gate while breaking these tests; the fix adds seconds, not minutes.',
      risk: 'Dropping the scoped gate would also close the gap, but every small change would pay for the full suite again.',
      testFiles: files,
    });
  }

  for (const c of pitfallCandidates || []) {
    const evidenceText = (c.evidence || []).map((e) => `${e.ref}: ${e.text}`).join(' | ');
    // Items that still need analysis, or are blocked, are listed in their panel only.
    if (c.rec && c.rec.verdict !== 'do') continue;
    const lintable = c.rec ? c.rec.actionKey === 'graduate_pitfall' : Boolean(c.lintable);
    const saw = `${c.prCount} separate PRs in ${c.area} bounced for ${c.originLabel || c.origin}${
      evidenceText ? `: ${evidenceText}` : '.'
    }`;
    if (lintable) {
      add('deterministic_check', 80 + c.prCount, {
        id: `check:${c.key}`,
        title: `Turn the repeated ${c.area} ${c.origin} finding into a fast check`,
        evidence: saw,
        action: 'Write a script or lint rule that fails in under 5 seconds on this mistake, and add it to verify-gate (use "Graduate to Deterministic Check").',
        impact: 'The mistake is caught on every commit before review, at no cost in worker prompt size.',
        risk: 'A prose rule would depend on every worker reading and applying it, and it makes every prompt longer.',
        candidateKey: c.key,
        issues: c.issues,
        prs: c.prs,
        panel: 'pitfalls',
        buttonLabel: '🛡 Graduate to Check',
        operatorAction: {
          action: 'graduate_pitfall',
          key: c.key,
          area: c.area,
          origin: c.origin,
          issues: c.issues,
        },
      });
    } else if (!bloated) {
      add('pitfall_rule', 55 + c.prCount, {
        id: `rule:${c.key}`,
        title: `Add one compact ${c.area} rule for the repeated ${c.origin} finding`,
        evidence: saw,
        action: `Promote one short [${String(c.area).replace(/^inferred:/, 'area:')}] bullet that names the missed case.`,
        impact: `Workers on ${c.area} tickets see it at Gate 1; other tickets do not pay for it.`,
        risk: 'This pattern needs judgment, so a script cannot check it. Keep the bullet to one line so the file stays in budget.',
        candidateKey: c.key,
        issues: c.issues,
        prs: c.prs,
        panel: 'pitfalls',
        buttonLabel: '📌 Append Pitfall Rule',
        operatorAction: {
          action: 'promote_pitfall',
          key: c.key,
          area: c.area,
          origin: c.origin,
          ruleText: c.suggestedRule,
          issues: c.issues,
        },
      });
    }
  }

  if (gate2Churn?.detected) {
    const kind = gate2Churn.recommendationKind;
    const cleanCount = gate2Churn.evaluated - gate2Churn.churned;
    const reasonTxt = (gate2Churn.reasons || []).map((r) => `#${r.issue}: ${r.text}`).join(' | ');
    const needed = `${gate2Churn.churned} of ${gate2Churn.evaluated} tickets needed test changes${
      gate2Churn.topOriginLabel ? ` (most common: ${gate2Churn.topOriginLabel})` : ''
    }`;
    const noFinding =
      gate2Churn.changeRequests > 0
        ? `None of the ${gate2Churn.changeRequests} change request${
            gate2Churn.changeRequests === 1 ? '' : 's'
          } on record names a finding`
        : 'No change request on record names a finding';
    add(kind === 'hygiene_check' ? 'deterministic_check' : kind === 'checklist' ? 'pitfall_rule' : 'wave_config', 70, {
      id: 'gate2_churn',
      title: `Only ${gate2Churn.gate2CleanPct}% of tickets left Gate 2 test review with no change requested (${cleanCount} of ${gate2Churn.evaluated})`,
      evidence: `${needed}. ${reasonTxt || `${noFinding}.`}`,
      action:
        kind === 'none'
          ? 'There is nothing on record to turn into a rule yet. Have the test reviewer record one sentence naming the finding, and its test category, with every change request.'
          : gate2Churn.recommendation,
      impact:
        kind === 'none'
          ? 'With the findings on record, the next look at this figure can say what to fix.'
          : 'Each avoided Gate 2 round saves a full test-review turn before any code is written.',
      risk:
        kind === 'hygiene_check'
          ? 'A checklist bullet would help less: this kind of mistake is mechanical and a script catches it every time.'
          : kind === 'checklist'
          ? 'A script cannot judge whether a test covers the right case; a long checklist would be skimmed, so keep it to one bullet.'
          : 'A rule written without a recorded finding would be a guess.',
      issues: gate2Churn.issues,
    });
  }

  for (const b of latencyBottlenecks || []) {
    if (b.rec && b.rec.verdict !== 'do') continue;
    if (b.kind === 'SCOPED_VERIFY_GATE') {
      add('wave_config', 60, {
        id: b.key,
        title: b.title,
        evidence: `${b.ticketCount} ticket(s) that only touched ${b.prefix}/ spent a median of ${b.medianMinutes}m in the local gate (p90 ${b.p90Minutes}m, n=${b.sampleCount}).`,
        action: `Add a scoped_gates entry for "${b.prefix}/**" that runs only the checks those files need, and keep "max_parallel_gates": "auto".`,
        impact: 'Small changes under that path finish the local gate in a fraction of the time.',
        risk: 'Check "coord_cli.py audit-ci-parity" afterwards: a scoped gate must still run any test elsewhere that reads those files.',
        issues: b.issues,
        panel: 'latency',
        buttonLabel: '⚡ Propose Scoped Gate',
        operatorAction: {
          action: 'propose_scoped_gate',
          key: b.key,
          prefix: b.prefix,
          medianMinutes: b.medianMinutes,
          p90Minutes: b.p90Minutes,
          sampleCount: b.sampleCount,
          issues: b.issues,
        },
      });
    }
  }

  if (areaLabelCoverage?.needsLabels) {
    add('wave_config', 50, {
      id: 'area_labels',
      title: `${areaLabelCoverage.unlabeledPct}% of tracked tickets have no area:* label`,
      evidence: `${areaLabelCoverage.unlabeled} of ${areaLabelCoverage.total} tickets are grouped by a guess from their files.`,
      action: 'Run "coord_cli.py label-areas --json" to see proposed labels, then "--apply" to add them.',
      impact: 'Pitfall rules, bundles, and this Scorecard group by real subsystems, and workers get only the rules for their area.',
      risk: 'Guessed areas are good enough to read trends, but too rough to scope rules that workers must follow.',
    });
  }

  if (undistilledEscapes > 0 && !bloated) {
    add('pitfall_rule', 58, {
      id: 'undistilled_escapes',
      title: `${undistilledEscapes} human review catch(es) not yet turned into a guard`,
      evidence: 'A person found a problem after the adversarial review passed, and the lesson is not recorded yet.',
      action: 'Open "Captured Human Review Escapes" and distill each one into a test, a fast check, or one [area:*] bullet.',
      impact: 'The same miss is caught before a person has to find it again.',
      risk: 'Leaving these as chat history means the next reviewer model repeats the miss.',
      panel: 'humanEscapes',
      noSend: true,
    });
  }

  if (bloated) {
    add('do_not', 90, {
      id: 'pitfalls_bloated',
      title: 'Do NOT add more prose to review-pitfalls.md until it is compacted',
      evidence: `The file has ${pitfallHealth.bulletCount} bullets and ${Math.round(pitfallHealth.byteSize / 1024)} KiB (budget: ${pitfallHealth.maxBullets} bullets, ${Math.round(pitfallHealth.maxBytes / 1024)} KiB; about ${pitfallHealth.approxTokens} tokens in every worker prompt).${
        pitfallHealth.untaggedBullets ? ` ${pitfallHealth.untaggedBullets} bullets have no [area:*] tag.` : ''
      }`,
      action: 'Use "Compact & Graduate Pitfalls": move anything a script can check into tests or checks, delete one-off PR stories that tests already cover, and tag what remains.',
      impact: `Back under ${pitfallHealth.maxBullets} bullets and ${Math.round(pitfallHealth.targetBytes / 1024)} KiB, real rules stop being buried and every prompt gets shorter.`,
      risk: 'Each extra bullet is read on every ticket; past the budget, workers skim and the rules that matter are missed.',
      actionKey: 'compact_pitfalls',
      buttonLabel: '🧹 Compact & Graduate Pitfalls',
      operatorAction: { action: 'compact_pitfalls' },
    });
  }

  for (const blip of (singlePrBlips || []).slice(0, 1)) {
    add('do_not', 45, {
      id: `blip:${blip.key}`,
      title: `Do NOT promote the ${blip.area} ${blip.origin} bounce: it is one PR`,
      evidence: `PR #${blip.prs[0]} closes ${blip.issues.length} tickets (${blip.issues.map((i) => `#${i}`).join(', ')}) and bounced once.`,
      action: 'Leave it. Promote only when a second, separate PR bounces for the same reason.',
      impact: 'Keeps one-off events out of the pitfalls file and out of every later prompt.',
      risk: 'Counting tickets, not PRs, would make a single bundle look like a repeating pattern.',
      issues: blip.issues,
      prs: blip.prs,
      panel: 'pitfalls',
    });
  }

  for (const r of (latencyResolved || []).slice(0, 1)) {
    add('do_not', 40, {
      id: `stale:${r.key}`,
      title: `Do NOT act on the ${r.prefix}/ gate latency: it is already fixed`,
      evidence: `Older tickets took a median of ${r.medianMinutes}m in the local gate (p90 ${r.p90Minutes}m, n=${r.sampleCount}); the last ${r.recentRuns} passing runs under the scoped gate have a median of ${r.recentMedianMinutes}m.`,
      action: 'No change needed. The older figure ages out of the "Last 20 Tickets" window.',
      impact: 'Avoids re-tuning a gate that is already fast.',
      risk: 'Acting on an old figure would spend time on a problem that no longer exists.',
      panel: 'latency',
    });
  }

  if (slowGate) {
    add('do_not', 35, {
      id: 'slow_default_gate',
      title: 'Do NOT add slow suites to the default verify-gate',
      evidence: `The per-commit gate command already takes a median of ${slowGate.medianSeconds}s (p90 ${slowGate.p90Seconds}s, n=${slowGate.runs}) over its last passing runs.`,
      action: 'Keep suites that take over 60 seconds (full browser or simulator end-to-end runs, for example) out of gate_command. Run them through path_gates for the files that need them, or once before the PR is marked ready.',
      impact: 'Every commit keeps a short feedback loop, and the slow suite still runs where it can fail.',
      risk: 'A slow default gate is paid on every commit by every worker, and it queues behind the gate slots.',
    });
  }

  cards.sort((a, b) => a.tier - b.tier || b.score - a.score);
  const doNots = cards.filter((c) => c.tierKey === 'do_not');
  const dos = cards.filter((c) => c.tierKey !== 'do_not');
  // Up to five cards: the strongest actions first, with room kept for up to two "do not"s.
  const reserved = Math.min(2, doNots.length);
  const pickedDos = dos.slice(0, 5 - reserved);
  const picked = [...pickedDos, ...doNots.slice(0, 5 - pickedDos.length)];
  return picked.map(({ score, ...card }, idx) => ({ rank: idx + 1, ...card }));
}

// Heading for an area section in review-pitfalls.md. The [area:<slug>] tag is what
// `coord_cli.py pitfalls --area <slug>` matches on.
export function pitfallSectionHeading(area) {
  const raw = String(area || '').trim();
  const slug = raw
    .toLowerCase()
    .replace(/^(?:area|inferred):/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || slug === 'repo-wide' || slug === 'unscoped' || slug === 'global') {
    return { slug: 'global', heading: '## [area:global] Repo-wide' };
  }
  const name = slug.replace(/-/g, ' ').replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  return { slug, heading: `## [area:${slug}] ${name}` };
}

// Read-only pre-flight check for a proposed pitfall promotion. The board never edits or
// creates review-pitfalls.md directly; the Coordinator writes validated single-line
// bullets through `coord_cli.py pitfalls --add`.
export function promotePitfallRule({
  repoRoot,
  pitfallsPath = '',
  area = 'repo-wide',
  origin = 'CODE_BUG',
  ruleText,
  issues = [],
  force = false,
}) {
  if (!repoRoot || !ruleText) {
    return { ok: false, error: 'Missing repoRoot or ruleText' };
  }
  const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
  const filePath =
    pitfallsPath || envPitfalls || join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');

  const { slug, heading: sectionHeader } = pitfallSectionHeading(area);
  const issueNote = issues.length ? ` (from ${issues.map((i) => `#${i}`).join(', ')})` : '';
  const cleanRule = String(ruleText).trim().replace(/^-\s*/, '');
  const bullet = `- **[${origin}]** ${cleanRule}${cleanRule.includes('#') ? '' : issueNote}`;

  const content = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
  const health = auditPitfallsText(content);
  if (health.status === 'bloated' && !force) {
    return {
      ok: false,
      blocked: true,
      reason: 'pitfalls_bloated',
      pitfallHealth: health,
      path: filePath,
      error: `review-pitfalls.md is over budget (${health.bulletCount} bullets, ${Math.round(
        health.byteSize / 1024
      )} KiB; budget ${health.maxBullets} bullets, ${Math.round(
        health.maxBytes / 1024
      )} KiB). Use "Compact & Graduate Pitfalls" before adding another rule.`,
    };
  }

  if (content && content.includes(cleanRule)) {
    return {
      ok: true,
      passive: true,
      alreadyPresent: true,
      path: filePath,
      areaSlug: slug,
      areaTag: `[area:${slug}]`,
      sectionHeader,
      suggestedBullet: bullet,
      pitfallHealth: health,
    };
  }

  return {
    ok: true,
    passive: true,
    alreadyPresent: false,
    path: filePath,
    areaSlug: slug,
    areaTag: `[area:${slug}]`,
    sectionHeader,
    suggestedBullet: bullet,
    pitfallHealth: health,
  };
}
