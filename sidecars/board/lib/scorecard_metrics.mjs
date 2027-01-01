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

// Scorecard metrics: runtime log parsers, step times, review facts, token summaries,
// and gate-order checks.

import { join } from 'node:path';

import { dataWarnings, noteDataWarning, parseBoardTimeMs } from './runtime.mjs';
import { coarseModelFamily } from './models.mjs';
import { readCached } from './discovery.mjs';
import { hasIssueEvidence, isRealTicketTitle, parseWorkerNameNumbers } from './gates.mjs';
import { parseWaveWorkerName } from './worker_roles.mjs';

// True for a history row that exists only because a worker's copy number was once read
// as an issue number: the ticket is not merged, has no pull request, and every worker on
// record for it is named for another issue first and holds this number as a later part.
// `hasOwnEvidence` says whether the issue has a record of its own, such as a transition.
// A row this rule cannot judge (no worker on record, a worker with no numbers, a merge, a
// pull request) is never called one.
export function isCopyNumberOnlyRow(row, hasOwnEvidence = null) {
  if (!row || typeof row !== 'object') return false;
  const issue = Number(row.issue);
  if (!(issue > 0)) return false;
  if (row.merged || Number(row.gate) === 6 || Number(row.prNumber) > 0) return false;
  const names = Object.keys(row.workerMaxSteps && typeof row.workerMaxSteps === 'object' ? row.workerMaxSteps : {});
  if (names.length === 0) return false;
  for (const name of names) {
    const parsed = parseWorkerNameNumbers(name);
    if (!parsed) return false;
    if (parsed.numbers[0] === issue || !parsed.numbers.slice(1).includes(issue)) return false;
  }
  return !hasIssueEvidence(hasOwnEvidence, issue);
}

// True for a board-recorded (`seenOnBoard: true`) ledger row that exists only because
// non-issue `#N` numbers in another ticket's brief were read as bundle issues:
// non-workstream issue id, not merged/Gate 6, no owning PR, placeholder title, every
// recorded worker parses to numbers excluding `issue`, and no independent evidence.
export function isPhantomBriefRow(
  row,
  hasOwnEvidence = null,
  { knownPrOwners = null, workstreamIdBase = 9_000_000 } = {}
) {
  if (!row || typeof row !== 'object') return false;
  if (!row.seenOnBoard) return false;
  const issue = Number(row.issue);
  if (!(issue > 0 && issue < workstreamIdBase)) return false;
  if (row.merged || Number(row.gate) === 6) return false;
  const prNum = Number(row.prNumber || 0);
  if (prNum > 0) {
    const owners = knownPrOwners instanceof Map ? knownPrOwners.get(prNum) : null;
    if (!owners || owners.size === 0 || owners.has(issue)) return false;
  }
  if (isRealTicketTitle(row.title, issue)) return false;
  const rawNames = [
    ...Object.keys(row.workerMaxSteps && typeof row.workerMaxSteps === 'object' ? row.workerMaxSteps : {}),
    ...Object.keys(row.workerQuota429 && typeof row.workerQuota429 === 'object' ? row.workerQuota429 : {}),
    ...(row.workerTokenUsage && typeof row.workerTokenUsage === 'object'
      ? Object.values(row.workerTokenUsage).map((e) => e?.name)
      : []),
  ];
  const names = [...new Set(rawNames.map((n) => String(n || '').trim()).filter(Boolean))];
  if (names.length === 0) return false;
  for (const name of names) {
    const parsed = parseWorkerNameNumbers(name);
    if (!parsed || parsed.numbers.includes(issue)) return false;
  }
  return !hasIssueEvidence(hasOwnEvidence, issue);
}

// An event row with no usable time cannot be placed on its ticket's timeline, so it is
// left out of the time figures and a step around it may be measured wrongly. The time
// cannot be recovered, but it is said: the board state and the CLI Scorecard answer carry
// this warning for as long as the file holds such rows.
export function noteRowsWithoutTime(file, count) {
  const key = `${file}#no_time`;
  if (count > 0) {
    noteDataWarning(
      file,
      'no_time',
      `${count} transition ${
        count === 1 ? 'row has' : 'rows have'
      } no usable time and ${
        count === 1 ? 'is' : 'are'
      } left out of the time figures, so a step next to ${
        count === 1 ? 'it' : 'them'
      } may be measured wrongly: ${file}`,
      { key }
    );
  } else {
    dataWarnings.delete(key);
  }
}

const transitionsParsedCache = new Map();
export function parseTransitionRecords(repoDir) {
  if (!repoDir) return [];
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'transitions.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) {
    noteRowsWithoutTime(p, 0);
    return [];
  }
  const key = `${r.mtime}:${r.size}`;
  const hit = transitionsParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) {
    noteRowsWithoutTime(p, hit.noTime);
    return hit.out;
  }
  const out = [];
  let noTime = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && Number(rec.issue) > 0 && typeof rec.event === 'string') {
        out.push(rec);
        if (!(parseBoardTimeMs(rec.ts) > 0)) noTime += 1;
      }
    } catch {
      // ignore malformed line
    }
  }
  transitionsParsedCache.set(p, { key, raw, out, noTime });
  noteRowsWithoutTime(p, noTime);
  return out;
}

const archiveParsedCache = new Map();
export function parseArchiveRecords(repoDir) {
  if (!repoDir) return { transitions: [], boardMsgs: [] };
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'archive.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) {
    noteRowsWithoutTime(p, 0);
    return { transitions: [], boardMsgs: [] };
  }
  const key = `${r.mtime}:${r.size}`;
  const hit = archiveParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) {
    noteRowsWithoutTime(p, hit.noTime);
    return hit.out;
  }
  const transitions = [];
  const boardMsgs = [];
  let noTime = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (!rec || typeof rec !== 'object') continue;
      const kind = String(rec.archive_kind || '');
      if (
        kind === 'transition' ||
        (!kind && Number(rec.issue) > 0 && typeof rec.event === 'string' && typeof rec.text !== 'string')
      ) {
        if (Number(rec.issue) > 0 && typeof rec.event === 'string') {
          // A row with no time of its own keeps the archive time for readers that only
          // need an order, and is marked: that time is not when the event happened.
          const ownTime = parseBoardTimeMs(rec.ts) > 0;
          if (!ownTime) noTime += 1;
          transitions.push({
            ...rec,
            ts: ownTime ? rec.ts : rec.archived_at || '',
            ...(ownTime ? {} : { tsMissing: true }),
          });
        }
      } else if (
        kind === 'board' ||
        (!kind && typeof rec.seq === 'number' && typeof rec.text === 'string')
      ) {
        if (typeof rec.seq === 'number') {
          boardMsgs.push({
            ...rec,
            time: rec.time || rec.archived_at || '',
          });
        }
      }
    } catch {
      // ignore malformed line
    }
  }
  const out = { transitions, boardMsgs };
  archiveParsedCache.set(p, { key, raw, out, noTime });
  noteRowsWithoutTime(p, noTime);
  return out;
}

export function normalizeGateReceiptRow(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const issue = Number(rec.issue || 0);
  const headOid = String(rec.head_oid || rec.headOid || '').trim();
  const ts = String(rec.ts || '');
  const rawFiles = Array.isArray(rec.changed_files)
    ? rec.changed_files
    : Array.isArray(rec.changedFiles)
    ? rec.changedFiles
    : [];
  return {
    ts,
    tsMs: parseBoardTimeMs(ts),
    issue: Number.isFinite(issue) && issue > 0 ? issue : 0,
    headOid,
    passed: Boolean(rec.passed),
    durationSeconds: Math.max(0, Number(rec.duration_seconds ?? rec.durationSeconds ?? 0) || 0),
    gateCmdSeconds: Math.max(0, Number(rec.gate_cmd_seconds ?? rec.gateCmdSeconds ?? 0) || 0),
    pathGatesSeconds: Math.max(
      0,
      Number(rec.path_gates_seconds ?? rec.pathGatesSeconds ?? 0) || 0
    ),
    changedFiles: rawFiles.map((f) => String(f || '').trim()).filter(Boolean),
  };
}

const gateReceiptsParsedCache = new Map();
export function parseGateReceipts(repoDir) {
  if (!repoDir) return [];
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'gate_receipts.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) return [];
  const key = `${r.mtime}:${r.size}`;
  const hit = gateReceiptsParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) return hit.out;
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const norm = normalizeGateReceiptRow(JSON.parse(trimmed));
      if (norm && (norm.issue > 0 || norm.headOid)) {
        out.push(norm);
      }
    } catch {
      // ignore malformed line
    }
  }
  gateReceiptsParsedCache.set(p, { key, raw, out });
  return out;
}

const MULTI_APP_ROOT_CONTAINERS = new Set([
  'dashboard',
  'web',
  'apps',
  'packages',
  'sidecars',
  'services',
  'clients',
]);

export function inferSingleSubsystemPrefix(changedFiles = []) {
  const cleaned = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) =>
      String(typeof f === 'object' && f !== null ? f.relPath || f.path || '' : f || '')
        .replace(/\\/g, '/')
        .replace(/^\.?\//, '')
        .trim()
    )
    .filter((f) => f && !f.startsWith('.agents/'));
  if (cleaned.length === 0) return '';

  const prefixes = new Set();
  for (const p of cleaned) {
    const parts = p.split('/').filter(Boolean);
    if (parts.length <= 1) return '';
    if (parts.length >= 3 && MULTI_APP_ROOT_CONTAINERS.has(parts[0])) {
      prefixes.add(`${parts[0]}/${parts[1]}`);
    } else {
      prefixes.add(parts[0]);
    }
  }
  if (prefixes.size === 1) {
    const [only] = [...prefixes];
    if (only === 'src' || only === 'tests') return '';
    return only;
  }
  const nonTests = [...prefixes].filter((px) => px !== 'tests' && px !== 'test');
  if (
    nonTests.length === 1 &&
    nonTests[0] !== 'src' &&
    !cleaned.some((f) => f.endsWith('.py') || f.startsWith('src/'))
  ) {
    return nonTests[0];
  }
  return '';
}

export function readHumanEscapes(repoRoot, repoSlug = '') {
  if (!repoRoot) return [];
  const p = join(repoRoot, '.agents', 'coordinator', 'runtime', 'human_escapes.jsonl');
  const raw = readCached(p).text;
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || !Number(obj.pr)) continue;
      if (repoSlug && obj.repo_slug && obj.repo_slug !== repoSlug) continue;
      out.push({
        ...obj,
        devFamily: coarseModelFamily(obj.dev_model || obj.devFamily || ''),
        advFamily: coarseModelFamily(obj.adv_model || obj.advFamily || ''),
      });
    } catch {
      // ignore malformed line
    }
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.updated_at || a.ts || '') || 0;
    const tb = Date.parse(b.updated_at || b.ts || '') || 0;
    if (tb !== ta) return tb - ta;
    return Number(b.pr || 0) - Number(a.pr || 0);
  });
  return out;
}

// The command that reads every merged pull request on record for escapes.
export const ESCAPE_SWEEP_COMMAND = 'coord_cli.py escapes --reclassify --all-merged';

// Whether the merged pull requests on record were ever swept for escapes. A finished
// sweep leaves `escape_sweep.json` in the runtime folder, also when it found nothing. A
// project swept by 0.5.0, which wrote no such file, is known by a record that sweep added.
// Without either, a project has no escape records because nobody looked, and its rate is
// not zero but unknown.
//
// `init` writes the file for a project with no merged pull requests on record. That file
// says "nothing to sweep", so it stands only for merges that came after it: when a merge
// on record is older than the file (history from before 0.5.0 that was carried over
// later, say), the project still has to be swept. `transitions` and `records` are what the
// Scorecard is built from; a MERGED transition decides, and with none the merged rows do.
export function escapesWereSwept(repoRoot, repoSlug = '', humanEscapes = [], { transitions = [], records = [] } = {}) {
  // A record that 0.5.0's sweep added has no `sweep_classifier`. From 0.5.1 a sweep's
  // records carry it and do not count here: such a sweep is known by the file it writes
  // when it has read every pull request, and one that stopped half way wrote none.
  const sweptBefore = (Array.isArray(humanEscapes) ? humanEscapes : []).some(
    (e) =>
      e &&
      e.found_by === 'sweep' &&
      e.sweep_classifier === undefined &&
      (!repoSlug || !e.repo_slug || e.repo_slug === repoSlug)
  );
  if (sweptBefore) return true;
  if (!repoRoot) return false;
  const raw = readCached(join(repoRoot, '.agents', 'coordinator', 'runtime', 'escape_sweep.json')).text;
  if (!raw) return false;
  try {
    const note = JSON.parse(raw);
    const sweptAtMs = note && typeof note === 'object' ? Date.parse(note.swept_at) : NaN;
    if (!(sweptAtMs > 0)) return false;
    if (repoSlug && note.repo_slug && note.repo_slug !== repoSlug) return false;
    if (note.written_by !== 'init') return true;
    const merges = (Array.isArray(transitions) ? transitions : []).filter(
      (tr) => tr && String(tr.event || '').trim().toUpperCase() === 'MERGED'
    );
    if (merges.length > 0) {
      // A merge with no readable time cannot be shown to have come after the file.
      return merges.every((tr) => parseBoardTimeMs(tr.ts || tr.time || '') >= sweptAtMs);
    }
    return (Array.isArray(records) ? records : [])
      .filter((r) => r && (!repoSlug || r.repoSlug === repoSlug) && (r.merged || Number(r.gate) === 6))
      .every(
        (r) =>
          Number(r.mergedAtMs || (Number(r.gate) === 6 ? r.gateEnteredAtMs : 0) || r.updatedAtMs || 0) >= sweptAtMs
      );
  } catch {
    return false;
  }
}

export function readCiFailures(repoRoot, repoSlug = '') {
  if (!repoRoot) return [];
  const p = join(repoRoot, '.agents', 'coordinator', 'runtime', 'ci_failures.jsonl');
  const raw = readCached(p).text;
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || !Number(obj.pr)) continue;
      if (repoSlug && obj.repo_slug && obj.repo_slug !== repoSlug) continue;
      out.push(obj);
    } catch {
      // ignore malformed line
    }
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.recorded_at || '') || 0;
    const tb = Date.parse(b.recorded_at || '') || 0;
    if (tb !== ta) return tb - ta;
    return Number(b.pr || 0) - Number(a.pr || 0);
  });
  return out;
}

function normalizeJointWorkerRole(roleOrName) {
  const raw = String(roleOrName || '').trim().toLowerCase();
  const kind = parseWaveWorkerName(raw)?.kind || raw;
  if (kind === 'joint-fix') return 'developer';
  if (kind === 'joint-rev') return 'code_reviewer';
  return '';
}

export function normalizeWorkerRole(rawRoleOrKind) {
  const s = String(rawRoleOrKind || '').trim().toLowerCase();
  if (s === 'dev' || s === 'developer' || s.startsWith('dev-')) return 'developer';
  if (s === 'test-rev' || s === 'test_reviewer' || s === 'testreviewer' || s.startsWith('test-rev-')) {
    return 'test_reviewer';
  }
  if (
    s === 'adv-rev' ||
    s === 'adv-rerev' ||
    s === 'code_reviewer' ||
    s === 'codereviewer' ||
    s.startsWith('adv-rev-') ||
    s.startsWith('adv-rerev-')
  ) {
    return 'code_reviewer';
  }
  return normalizeJointWorkerRole(s);
}

export function normalizeTokenCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (snake, camel) => {
    const v = raw[snake] !== undefined ? raw[snake] : raw[camel];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const inTok = pick('input_tokens', 'inputTokens');
  const outTok = pick('output_tokens', 'outputTokens');
  const cacheTok = pick('cache_read_tokens', 'cacheReadTokens');
  if (inTok === null && outTok === null && cacheTok === null) return null;
  return {
    input_tokens: inTok ?? 0,
    output_tokens: outTok ?? 0,
    cache_read_tokens: cacheTok ?? 0,
  };
}

export function mergeWorkerTokenEntry(prevEntry, nextEntry) {
  const nextCounts = normalizeTokenCounts(nextEntry);
  if (!nextCounts) return prevEntry || null;
  const prevCounts = normalizeTokenCounts(prevEntry);
  return {
    ...(nextEntry.role ? { role: nextEntry.role } : prevEntry?.role ? { role: prevEntry.role } : {}),
    name: String(nextEntry.name || prevEntry?.name || ''),
    conversationId: String(nextEntry.conversationId || prevEntry?.conversationId || ''),
    input_tokens: Math.max(prevCounts?.input_tokens || 0, nextCounts.input_tokens),
    output_tokens: Math.max(prevCounts?.output_tokens || 0, nextCounts.output_tokens),
    cache_read_tokens: Math.max(prevCounts?.cache_read_tokens || 0, nextCounts.cache_read_tokens),
  };
}

export function mergeDaemonTokensBucket(targetMap, incomingMap) {
  if (!incomingMap || typeof incomingMap !== 'object' || Array.isArray(incomingMap)) return false;
  let changed = false;
  for (const [convKey, rawEntry] of Object.entries(incomingMap)) {
    if (!convKey || !rawEntry || typeof rawEntry !== 'object') continue;
    const prev = targetMap[convKey] || null;
    const merged = mergeWorkerTokenEntry(prev, {
      name: String(rawEntry.name || convKey),
      conversationId: String(rawEntry.conversationId || convKey),
      ...rawEntry,
    });
    if (!merged) continue;
    if (
      !prev ||
      merged.input_tokens !== prev.input_tokens ||
      merged.output_tokens !== prev.output_tokens ||
      merged.cache_read_tokens !== prev.cache_read_tokens
    ) {
      targetMap[convKey] = merged;
      changed = true;
    }
  }
  return changed;
}

export function mergeDaemonTokensForSlug(storeMap, slug, incoming) {
  if (!slug || !incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return false;
  if (!storeMap[slug]) storeMap[slug] = { coordinator: {}, prMgr: {} };
  const bucket = storeMap[slug];
  let changed = false;
  if (mergeDaemonTokensBucket(bucket.coordinator, incoming.coordinator)) changed = true;
  if (mergeDaemonTokensBucket(bucket.prMgr, incoming.prMgr)) changed = true;
  if (
    Object.keys(bucket.coordinator).length === 0 &&
    Object.keys(bucket.prMgr).length === 0
  ) {
    delete storeMap[slug];
  }
  return changed;
}

export function normalizeAreaScope(area) {
  const raw = String(area || '').trim().toLowerCase();
  if (!raw || raw === 'repo-wide' || raw === 'unscoped' || raw === 'global' || raw === 'area:global') {
    return '';
  }
  const slug = raw
    .replace(/^(?:area|inferred):/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `area:${slug}` : '';
}

export function resolveScorecardActionItemKey(action, body) {
  if (action === 'apply_brief_card') return String(body?.cardId || body?.key || '').trim();
  if (action === 'compact_pitfalls') return String(body?.key || 'review-pitfalls.md').trim();
  if (action === 'distill_escape') {
    const pr = Number(body?.pr || body?.prNumber || 0);
    return String(body?.key || (pr > 0 ? `escape:${pr}` : '')).trim();
  }
  if (action === 'distill_ci_failure' || action === 'file_ci_issue') {
    return String(body?.key || body?.id || body?.pr || '').trim();
  }
  return String(body?.key || '').trim();
}

// ---------------------------------------------------------------------------
// Step times, built from the times written in the runtime records
// ---------------------------------------------------------------------------

export const roundTo1 = (n) => Math.round(n * 10) / 10;

// The value at fraction q (0 to 1) of a sorted list, with linear interpolation between ranks.
export function quantileOfSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const rank = (sorted.length - 1) * q;
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

// Median, p90 and sample size of a list of numbers. The two figures are rounded to one
// decimal place. An empty list gives zeros. A value that is not a finite number is left out.
export function medianP90(values) {
  const sorted = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  return {
    median: roundTo1(quantileOfSorted(sorted, 0.5)),
    p90: roundTo1(quantileOfSorted(sorted, 0.9)),
    n: sorted.length,
  };
}

export const DEFAULT_ACTIVITY_WINDOW_MINUTES = 60;
// The longest a local gate run is taken to last, when the project sets no limit of its own.
export const DEFAULT_GATE_TIMEOUT_SECONDS = 900;

// A setting that must be a finite number above zero, given as a number or as text that is
// one. Anything else gives the fallback.
export function positiveNumberOr(value, fallback) {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Every step of a ticket's life that the records can time, in pipeline order. A "human"
// step is time spent waiting for a person; it is never counted as worker time. `bucket`
// is the kind of work a worker step's time counts as.
export const STEP_DEFS = [
  { key: 'write_tests', label: 'Write the failing tests', gate: 2, kind: 'worker', bucket: 'dev' },
  { key: 'test_verdict', label: 'Test review verdict', gate: 2, kind: 'worker', bucket: 'reviewer' },
  { key: 'test_fix', label: 'Fix tests after test review', gate: 2, kind: 'worker', bucket: 'dev' },
  { key: 'build', label: 'Build to draft PR', gate: 3, kind: 'worker', bucket: 'dev' },
  { key: 'first_adv_verdict', label: 'Draft PR to first adversarial verdict', gate: 4, kind: 'worker', bucket: 'reviewer' },
  { key: 'review_fix', label: 'Fix after adversarial review', gate: 4, kind: 'worker', bucket: 'dev' },
  { key: 're_review', label: 'Re-review after a fix', gate: 4, kind: 'worker', bucket: 'reviewer' },
  { key: 'clean_to_ready', label: 'Clean review to ready for a person', gate: 4, kind: 'worker', bucket: 'ci_settle' },
  { key: 'bounce_fix', label: 'Fix after a bounce', gate: 4, kind: 'worker', bucket: 'dev' },
  { key: 'human_review', label: 'Waiting for a person', gate: 5, kind: 'human', bucket: '' },
  { key: 'loop_ruling', label: 'Coordinator ruling at the round limit', gate: null, kind: 'worker', bucket: 'reviewer' },
];

// Working time by kind of work. Time a local gate was running is its own bucket and is
// taken out of the step it ran in, so the buckets of a ticket add up to its working time.
export const WORK_BUCKETS = [
  { key: 'dev', label: 'Dev Coding & Tests' },
  { key: 'verify_gate', label: 'Local verify-gate' },
  { key: 'reviewer', label: 'Test & Adv Review' },
  { key: 'ci_settle', label: 'Remote CI & Settle' },
];

// The step that each event starts. An event that is not listed here starts no step.
const STEP_STARTED_BY_EVENT = {
  PLAN_APPROVED: 'write_tests',
  RED_TESTS_READY: 'test_verdict',
  TESTS_CHANGES_NEEDED: 'test_fix',
  TESTS_APPROVED: 'build',
  DRAFT_PR_OPEN: 'first_adv_verdict',
  ADV_CHANGES_NEEDED: 'review_fix',
  REREVIEW_NEEDED: 're_review',
  BOUNCE_FIXED: 're_review',
  ADV_REVIEW_CLEAN: 'clean_to_ready',
  BOUNCE: 'bounce_fix',
  TAKEOVER: 'human_review',
  LOCAL_PRE_PR_READY: 'human_review',
  LOOP_CAP_REACHED: 'loop_ruling',
  // Fast track skips the test gate: the build starts at once.
  FAST_TRACK_APPROVED: 'build',
};
// These events do not end the step that is running. They count as a sign of activity.
const STEP_CARRY_ON_EVENTS = new Set(['LOOP_RESOLVED', 'REVIEW_CONFLICT']);

// Splits one worker step into working time and paused or offline time. The signs of
// activity are the two ends of the step and every mark inside it. A gap between two
// neighbouring signs is working time when it is no longer than the window, or when a gate
// was running for all of it. A longer gap is paused or offline time, whole. `gateMs` is
// the part of the working time during which a gate was running.
function splitWorkerStep(startMs, endMs, marks, runs, windowMs) {
  const signs = new Set([startMs, endMs]);
  for (const ms of marks) {
    if (ms > startMs && ms < endMs) signs.add(ms);
  }
  for (const [runStart, runEnd] of runs) {
    if (runStart > startMs && runStart < endMs) signs.add(runStart);
    if (runEnd > startMs && runEnd < endMs) signs.add(runEnd);
  }
  const sorted = [...signs].sort((a, b) => a - b);
  let activeMs = 0;
  let pausedMs = 0;
  let gateMs = 0;
  for (let i = 1; i < sorted.length; i++) {
    const from = sorted[i - 1];
    const to = sorted[i];
    const gap = to - from;
    const gateWasRunning = runs.some(([runStart, runEnd]) => runStart <= from && runEnd >= to);
    if (gateWasRunning) gateMs += gap;
    if (gap <= windowMs || gateWasRunning) activeMs += gap;
    else pausedMs += gap;
  }
  return { activeMs, pausedMs, gateMs };
}

// Times every finished step of every ticket from the runtime records alone:
// - `transitions`: event records with `ts`, `seq`, `issue` and `event`;
// - `gateReceipts`: local gate runs with `ts` (the end), `issue` and `duration_seconds`;
// - `boardMsgs`: board messages that name an `issue` and carry a `time`.
// Per ticket, events are put in time order (then `seq`). The stretch from one event to
// the next is one step, named by the event it starts from, and it counts only when both
// ends are events. Steps do not overlap, so no minute is counted twice.
// `skippedEvents` counts the event rows that had no usable time and were left out.
export function computeStepTimes({
  transitions = [],
  gateReceipts = [],
  boardMsgs = [],
  windowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES,
  gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS,
} = {}) {
  const activityWindowMinutes = positiveNumberOr(windowMinutes, DEFAULT_ACTIVITY_WINDOW_MINUTES);
  const windowMs = activityWindowMinutes * 60_000;
  // A receipt is a sign of activity only up to the gate time limit: one that claims a run
  // of days must not turn days into working time.
  const maxRunSeconds = positiveNumberOr(gateTimeoutSeconds, DEFAULT_GATE_TIMEOUT_SECONDS);

  const eventsByIssue = new Map();
  let skippedEvents = 0;
  (Array.isArray(transitions) ? transitions : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const issue = Number(tr.issue);
    if (!(issue > 0)) return;
    // `tsMissing` marks an archived row that had no time of its own.
    const ms = tr.tsMissing ? 0 : parseBoardTimeMs(tr.ts);
    if (!(ms > 0)) {
      skippedEvents += 1;
      return;
    }
    if (!eventsByIssue.has(issue)) eventsByIssue.set(issue, []);
    eventsByIssue
      .get(issue)
      .push({ ms, seq: Number(tr.seq) || 0, idx, event: tr.event.trim().toUpperCase() });
  });

  const runsByIssue = new Map();
  for (const rec of Array.isArray(gateReceipts) ? gateReceipts : []) {
    if (!rec) continue;
    const issue = Number(rec.issue);
    const endMs = Number(rec.tsMs) > 0 ? Number(rec.tsMs) : parseBoardTimeMs(rec.ts);
    if (!(issue > 0) || !(endMs > 0) || !eventsByIssue.has(issue)) continue;
    const seconds = Math.min(
      maxRunSeconds,
      Math.max(0, Number(rec.durationSeconds ?? rec.duration_seconds ?? 0) || 0)
    );
    if (!runsByIssue.has(issue)) runsByIssue.set(issue, []);
    runsByIssue.get(issue).push([endMs - seconds * 1000, endMs]);
  }
  const marksByIssue = new Map();
  for (const msg of Array.isArray(boardMsgs) ? boardMsgs : []) {
    if (!msg) continue;
    const issue = Number(msg.issue);
    if (!(issue > 0) || !eventsByIssue.has(issue)) continue;
    const ms = parseBoardTimeMs(msg.time || msg.ts);
    if (!(ms > 0)) continue;
    if (!marksByIssue.has(issue)) marksByIssue.set(issue, []);
    marksByIssue.get(issue).push(ms);
  }

  const stepDefByKey = new Map(STEP_DEFS.map((d) => [d.key, d]));
  const stepTotals = new Map(
    STEP_DEFS.map((d) => [d.key, { stepCount: 0, samplesMin: [], pausedMs: 0, pausedCount: 0 }])
  );
  const tickets = [];

  for (const [issue, allEvents] of eventsByIssue.entries()) {
    // A plan approval in the same second as a fast-track approval is the same decision:
    // the build starts there, whichever of the two rows comes first.
    const fastTrackSeconds = new Set(
      allEvents
        .filter((ev) => ev.event === 'FAST_TRACK_APPROVED')
        .map((ev) => Math.floor(ev.ms / 1000))
    );
    const events = allEvents.filter(
      (ev) => !(ev.event === 'PLAN_APPROVED' && fastTrackSeconds.has(Math.floor(ev.ms / 1000)))
    );
    events.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);
    const runs = runsByIssue.get(issue) || [];
    const marks = marksByIssue.get(issue) || [];
    const ticket = {
      issue,
      merged: false,
      firstEventMs: events[0].ms,
      lastEventMs: events[events.length - 1].ms,
      workerStepCount: 0,
      humanStepCount: 0,
      workingMs: 0,
      pausedMs: 0,
      humanMs: 0,
      gateMs: {},
      bucketMs: Object.fromEntries(WORK_BUCKETS.map((b) => [b.key, 0])),
    };

    // Adds one finished stretch to the figures of the step it belongs to.
    const record = (key, startMs, endMs, stepMarks) => {
      const def = stepDefByKey.get(key);
      const totals = stepTotals.get(key);
      const lengthMs = endMs - startMs;
      totals.stepCount += 1;
      if (def.kind === 'human') {
        ticket.humanStepCount += 1;
        ticket.humanMs += lengthMs;
        if (lengthMs > 0) totals.samplesMin.push(lengthMs / 60_000);
        return;
      }
      const { activeMs, pausedMs, gateMs } = splitWorkerStep(
        startMs,
        endMs,
        [...marks, ...stepMarks],
        runs,
        windowMs
      );
      ticket.workerStepCount += 1;
      ticket.workingMs += activeMs;
      ticket.pausedMs += pausedMs;
      ticket.bucketMs.verify_gate += gateMs;
      ticket.bucketMs[def.bucket] += activeMs - gateMs;
      if (def.gate && activeMs > 0) {
        ticket.gateMs[def.gate] = (ticket.gateMs[def.gate] || 0) + activeMs;
      }
      if (activeMs > 0) totals.samplesMin.push(activeMs / 60_000);
      if (pausedMs > 0) {
        totals.pausedMs += pausedMs;
        totals.pausedCount += 1;
      }
    };

    let running = null; // { key, startMs, marks }
    let beforeRuling = null; // the step a round-limit ruling interrupted
    // After a clean review the ticket either goes on to more work or waits for a person,
    // and only the next real event says which: a merge means a person was awaited. A
    // stretch that a round-limit ruling cut short is held here until that is known.
    let heldClean = [];
    const settleHeldClean = (asHumanWait) => {
      for (const part of heldClean) {
        record(asHumanWait ? 'human_review' : 'clean_to_ready', part.startMs, part.endMs, part.marks);
      }
      heldClean = [];
    };
    const finish = (endMs, endEvent) => {
      if (!running) return;
      if (running.key !== 'clean_to_ready') {
        record(running.key, running.startMs, endMs, running.marks);
      } else if (endEvent === 'LOOP_CAP_REACHED') {
        heldClean.push({ startMs: running.startMs, endMs, marks: running.marks });
      } else {
        const asHumanWait = endEvent === 'MERGED';
        settleHeldClean(asHumanWait);
        record(asHumanWait ? 'human_review' : 'clean_to_ready', running.startMs, endMs, running.marks);
      }
      running = null;
    };
    const start = (key, startMs) => {
      running = { key, startMs, marks: [] };
    };

    for (const ev of events) {
      if (STEP_CARRY_ON_EVENTS.has(ev.event)) {
        if (ev.event === 'LOOP_RESOLVED' && running?.key === 'loop_ruling') {
          // The ruling is over. The step it interrupted carries on from here.
          finish(ev.ms, ev.event);
          if (beforeRuling) start(beforeRuling, ev.ms);
          beforeRuling = null;
        } else if (running) {
          running.marks.push(ev.ms);
        }
        continue;
      }
      if (ev.event === 'LOOP_CAP_REACHED') {
        if (running && running.key !== 'loop_ruling') beforeRuling = running.key;
        else if (!running) beforeRuling = null;
        finish(ev.ms, ev.event);
        start('loop_ruling', ev.ms);
        continue;
      }
      if (ev.event === 'ADV_REVIEW_CLEAN' && (running?.key === 'clean_to_ready' || heldClean.length)) {
        // A clean review recorded again changes nothing: the same stretch carries on.
        if (running?.key === 'clean_to_ready') {
          running.marks.push(ev.ms);
        } else {
          finish(ev.ms, ev.event);
          beforeRuling = null;
          start('clean_to_ready', ev.ms);
        }
        continue;
      }
      finish(ev.ms, ev.event);
      settleHeldClean(ev.event === 'MERGED');
      beforeRuling = null;
      if (ev.event === 'MERGED') ticket.merged = true;
      const key = STEP_STARTED_BY_EVENT[ev.event];
      if (key) start(key, ev.ms);
    }
    // The records end before anything says a person was awaited: worker time.
    settleHeldClean(false);
    // A step still open after the last event is not finished, so it is not counted.

    const gateMinutes = {};
    for (const [gate, ms] of Object.entries(ticket.gateMs)) gateMinutes[gate] = roundTo1(ms / 60_000);
    const bucketMinutes = {};
    for (const [bucket, ms] of Object.entries(ticket.bucketMs)) {
      bucketMinutes[bucket] = roundTo1(ms / 60_000);
    }
    tickets.push({
      issue,
      merged: ticket.merged,
      firstEventMs: ticket.firstEventMs,
      lastEventMs: ticket.lastEventMs,
      workerStepCount: ticket.workerStepCount,
      humanStepCount: ticket.humanStepCount,
      workingMinutes: roundTo1(ticket.workingMs / 60_000),
      pausedOrOfflineMinutes: roundTo1(ticket.pausedMs / 60_000),
      humanWaitMinutes: roundTo1(ticket.humanMs / 60_000),
      gateMinutes,
      bucketMinutes,
    });
  }
  tickets.sort((a, b) => a.issue - b.issue);

  const steps = STEP_DEFS.map((def) => {
    const totals = stepTotals.get(def.key);
    const stats = medianP90(totals.samplesMin);
    return {
      key: def.key,
      label: def.label,
      gate: def.gate,
      kind: def.kind,
      stepCount: totals.stepCount,
      sampleCount: stats.n,
      medianMinutes: stats.median,
      p90Minutes: stats.p90,
      pausedOrOfflineMinutes: roundTo1(totals.pausedMs / 60_000),
      pausedCount: totals.pausedCount,
    };
  });

  return { activityWindowMinutes, steps, tickets, skippedEvents };
}

// ---------------------------------------------------------------------------
// Review rounds and gate clean rates, from the transition records
// ---------------------------------------------------------------------------

const GATE2_EVENTS = new Set(['PLAN_APPROVED', 'RED_TESTS_READY', 'TESTS_CHANGES_NEEDED', 'TESTS_APPROVED']);
// An event that can only happen after the test gate.
const AFTER_GATE2_EVENTS = new Set([
  'DRAFT_PR_OPEN',
  'ADV_CHANGES_NEEDED',
  'ADV_REVIEW_CLEAN',
  'REREVIEW_NEEDED',
  'LOCAL_PRE_PR_READY',
  'TAKEOVER',
  'BOUNCE',
  'BOUNCE_FIXED',
  'MERGED',
]);
const GATE4_ENTRY_EVENTS = new Set(['DRAFT_PR_OPEN', 'ADV_CHANGES_NEEDED', 'ADV_REVIEW_CLEAN']);
const GATE4_EXIT_EVENTS = new Set(['TAKEOVER', 'LOCAL_PRE_PR_READY', 'MERGED']);
// Rulings and conflicts are not verdicts: they neither add a round nor separate two
// records of the same clean pass.
const ROUND_NEUTRAL_EVENTS = new Set(['LOOP_RESOLVED', 'REVIEW_CONFLICT', 'LOOP_CAP_REACHED']);

// A whole round number carried by a change request in its own `round` field, or 0. A
// number written inside the reason text is not read.
function roundNumberOf(row) {
  const n = row?.round;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
}

// Per ticket, what the transition records say about its reviews.
// - A review round is one verdict on record: a request for changes or a clean pass. A
//   clean pass recorded twice in a row counts once. When a change request carries its own
//   round number and that number is higher than the count so far, the number is used.
// - A ticket is in a gate's clean rate only when it reached the gate and left it. It left
//   the test gate clean when no test change was requested, and the adversarial gate clean
//   when no change was requested before its first hand-over or merge.
// - `fastTrack` marks a ticket that skipped the test gate, so callers can leave it out.
export function computeReviewFacts({ transitions = [] } = {}) {
  const eventsByIssue = new Map();
  (Array.isArray(transitions) ? transitions : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const issue = Number(tr.issue);
    if (!(issue > 0)) return;
    if (!eventsByIssue.has(issue)) eventsByIssue.set(issue, []);
    eventsByIssue.get(issue).push({
      ms: tr.tsMissing ? 0 : parseBoardTimeMs(tr.ts),
      seq: Number(tr.seq) || 0,
      idx,
      event: tr.event.trim().toUpperCase(),
      row: tr,
    });
  });
  const tickets = [];
  for (const [issue, events] of eventsByIssue.entries()) {
    events.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);
    const facts = {
      issue,
      fastTrack: false,
      testRounds: 0,
      advRounds: 0,
      gate2: { reached: false, left: false, clean: false },
      gate4: { reached: false, left: false, clean: false, bounced: false },
    };
    let lastWasTestApproval = false;
    let lastWasAdvClean = false;
    let testChangesBeforeLeaving = 0;
    let advChangesBeforeLeaving = 0;
    for (const ev of events) {
      const name = ev.event;
      if (name === 'FAST_TRACK_APPROVED') facts.fastTrack = true;

      // Gate 2: reached at its first event, left at the approval or at any later-gate event.
      if (GATE2_EVENTS.has(name)) {
        facts.gate2.reached = true;
        if (name === 'TESTS_CHANGES_NEEDED' && !facts.gate2.left) testChangesBeforeLeaving += 1;
        if (name === 'TESTS_APPROVED') facts.gate2.left = true;
      } else if (facts.gate2.reached && AFTER_GATE2_EVENTS.has(name)) {
        facts.gate2.left = true;
      }

      // Gate 4: reached at the pull request or the first verdict, left at the first
      // hand-over or merge after that.
      if (GATE4_ENTRY_EVENTS.has(name)) facts.gate4.reached = true;
      if (facts.gate4.reached) {
        if (name === 'ADV_CHANGES_NEEDED' && !facts.gate4.left) advChangesBeforeLeaving += 1;
        if (GATE4_EXIT_EVENTS.has(name)) facts.gate4.left = true;
        if (name === 'BOUNCE') facts.gate4.bounced = true;
      }

      // Rounds.
      if (ROUND_NEUTRAL_EVENTS.has(name)) continue;
      if (name === 'ADV_CHANGES_NEEDED') {
        facts.advRounds = Math.max(facts.advRounds + 1, roundNumberOf(ev.row));
      } else if (name === 'ADV_REVIEW_CLEAN' && !lastWasAdvClean) {
        facts.advRounds += 1;
      }
      if (name === 'TESTS_CHANGES_NEEDED') {
        facts.testRounds = Math.max(facts.testRounds + 1, roundNumberOf(ev.row));
      } else if (name === 'TESTS_APPROVED' && !lastWasTestApproval) {
        facts.testRounds += 1;
      }
      lastWasAdvClean = name === 'ADV_REVIEW_CLEAN';
      lastWasTestApproval = name === 'TESTS_APPROVED';
    }
    facts.gate2.clean = facts.gate2.left && testChangesBeforeLeaving === 0;
    facts.gate4.clean = facts.gate4.left && advChangesBeforeLeaving === 0;
    tickets.push(facts);
  }
  tickets.sort((a, b) => a.issue - b.issue);
  return { tickets };
}

// Counts for a group of tickets, from the per-ticket review figures: each clean rate with
// its sample size, and the review rounds as median, p90 and sample size. A rate with no
// sample is unknown (null), never 100% or 0%.
export function summarizeReviews(reviews) {
  const rate = (sample, hit, name) => {
    const n = sample.length;
    const count = sample.filter(hit).length;
    return { pct: n ? Math.round((count / n) * 100) : null, [name]: count, n };
  };
  const gate2 = reviews.filter((x) => x.gate2Sample);
  const gate4 = reviews.filter((x) => x.gate4Sample);
  return {
    gate2Clean: rate(gate2, (x) => x.gate2Clean, 'clean'),
    gate4Clean: rate(gate4, (x) => x.gate4Clean, 'clean'),
    bounced: rate(gate4, (x) => x.bounced, 'bounced'),
    advRounds: medianP90(reviews.map((x) => x.advRounds).filter((n) => n > 0)),
    testRounds: medianP90(reviews.map((x) => x.testRounds).filter((n) => n > 0)),
  };
}

export const NO_REVIEW_FIGURES = Object.freeze({
  gate2Sample: false,
  gate2Clean: false,
  gate4Sample: false,
  gate4Clean: false,
  bounced: false,
  advRounds: 0,
  testRounds: 0,
});

// How a captured human review was classified. Rows written before classification existed,
// and rows with a value this version does not know, are "unclassified".
export const HUMAN_ESCAPE_CLASS_RANK = { escape: 0, follow_up: 1, not_escape: 2, unclassified: 3 };
export function humanEscapeClass(row) {
  const cls = String(row?.classification || '');
  return cls === 'escape' || cls === 'follow_up' || cls === 'not_escape' ? cls : 'unclassified';
}

export function summarizeUnitTokens(rows = [], mergedKeysByIssue = new Map()) {
  const mergedRows = (Array.isArray(rows) ? rows : []).filter((r) => r && (r.merged || r.gate === 6));
  const rowBaseKey = (r) => {
    if (Number(r.prNumber) > 0) return `pr:${Number(r.prNumber)}`;
    const issue = Number(r.issue);
    const prKeys = [...(mergedKeysByIssue.get(issue) || [])].filter((k) => k.startsWith('pr:'));
    return prKeys.length === 1 ? prKeys[0] : '';
  };

  // Map worker conversations observed on rows with a known PR so a bundled sibling row
  // without prNumber joins the same PR unit instead of splitting or double-counting.
  const convToPr = new Map();
  const unresolvedConvCounts = new Map();
  const ROLE_PRIORITY = { developer: 0, test_reviewer: 1, code_reviewer: 2 };
  const rowWorkerEntries = (r) => {
    const wtu = r.workerTokenUsage && typeof r.workerTokenUsage === 'object' ? r.workerTokenUsage : null;
    if (!wtu) return [];
    const list = [];
    for (const [wKey, rawW] of Object.entries(wtu)) {
      const roleOrKind = rawW?.role || rawW?.kind;
      const name = rawW?.name || wKey;
      // A shared wave worker does not establish that two tickets were bundled.
      if (normalizeJointWorkerRole(name) || normalizeJointWorkerRole(roleOrKind)) continue;
      const role = normalizeWorkerRole(roleOrKind || name);
      const cid = String(rawW?.conversationId || '').trim();
      if (role && cid) list.push({ role, cid });
    }
    list.sort((a, b) => (ROLE_PRIORITY[a.role] ?? 9) - (ROLE_PRIORITY[b.role] ?? 9));
    return list;
  };

  for (const r of mergedRows) {
    const baseKey = rowBaseKey(r);
    const seenCids = new Set();
    for (const { cid } of rowWorkerEntries(r)) {
      if (seenCids.has(cid)) continue;
      seenCids.add(cid);
      if (baseKey) {
        const prev = convToPr.get(cid);
        if (!prev) convToPr.set(cid, baseKey);
        else if (prev !== baseKey) convToPr.set(cid, 'AMBIGUOUS');
      } else {
        unresolvedConvCounts.set(cid, (unresolvedConvCounts.get(cid) || 0) + 1);
      }
    }
  }

  const unitMap = new Map();
  for (const r of mergedRows) {
    const issue = Number(r.issue);
    let unitKey = rowBaseKey(r);
    if (!unitKey) {
      const entries = rowWorkerEntries(r);
      for (const { cid } of entries) {
        const mapped = convToPr.get(cid);
        if (mapped && mapped !== 'AMBIGUOUS') {
          unitKey = mapped;
          break;
        }
      }
      if (!unitKey) {
        for (const { cid } of entries) {
          if ((unresolvedConvCounts.get(cid) || 0) > 1) {
            unitKey = `conv:${cid}`;
            break;
          }
        }
      }
    }
    if (!unitKey) unitKey = `issue:${issue}`;
    if (!unitMap.has(unitKey)) unitMap.set(unitKey, []);
    unitMap.get(unitKey).push(r);
  }

  const recordedUnits = [];
  for (const unitRows of unitMap.values()) {
    const workersByKey = new Map();
    for (const row of unitRows) {
      const wtu = row.workerTokenUsage && typeof row.workerTokenUsage === 'object' ? row.workerTokenUsage : null;
      if (!wtu) continue;
      for (const [wKey, rawW] of Object.entries(wtu)) {
        const role = normalizeWorkerRole(rawW?.role || rawW?.kind || rawW?.name || wKey);
        const counts = normalizeTokenCounts(rawW);
        if (!role || !counts) continue;
        const dedupKey = String(rawW?.conversationId || wKey || rawW?.name || '');
        if (!dedupKey) continue;
        const merged = mergeWorkerTokenEntry(workersByKey.get(dedupKey) || null, {
          role,
          name: String(rawW?.name || wKey),
          conversationId: String(rawW?.conversationId || ''),
          ...counts,
        });
        if (merged) workersByKey.set(dedupKey, merged);
      }
    }
    if (workersByKey.size === 0) continue;

    const roles = {
      developer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
      test_reviewer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
      code_reviewer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
    };
    let input_tokens = 0;
    let output_tokens = 0;
    let cache_read_tokens = 0;
    for (const w of workersByKey.values()) {
      const bucket = roles[w.role];
      if (!bucket) continue;
      bucket.hasRecord = true;
      bucket.input_tokens += w.input_tokens;
      bucket.output_tokens += w.output_tokens;
      bucket.cache_read_tokens += w.cache_read_tokens;
      bucket.uncached_tokens += w.input_tokens + w.output_tokens;
      input_tokens += w.input_tokens;
      output_tokens += w.output_tokens;
      cache_read_tokens += w.cache_read_tokens;
    }
    recordedUnits.push({
      input_tokens,
      output_tokens,
      cache_read_tokens,
      uncached_tokens: input_tokens + output_tokens,
      roles,
    });
  }

  const roleSummary = (roleKey) => {
    const units = recordedUnits.filter((u) => u.roles[roleKey].hasRecord);
    let inSum = 0;
    let outSum = 0;
    let cacheSum = 0;
    for (const u of units) {
      inSum += u.roles[roleKey].input_tokens;
      outSum += u.roles[roleKey].output_tokens;
      cacheSum += u.roles[roleKey].cache_read_tokens;
    }
    return {
      unitCount: units.length,
      uncached: medianP90(units.map((u) => u.roles[roleKey].uncached_tokens)),
      cacheRead: medianP90(units.map((u) => u.roles[roleKey].cache_read_tokens)),
      input_tokens: inSum,
      output_tokens: outSum,
      cache_read_tokens: cacheSum,
      uncached_tokens: inSum + outSum,
    };
  };

  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  for (const u of recordedUnits) {
    totalIn += u.input_tokens;
    totalOut += u.output_tokens;
    totalCache += u.cache_read_tokens;
  }

  return {
    mergedUnitCount: unitMap.size,
    recordedUnitCount: recordedUnits.length,
    noRecordCount: unitMap.size - recordedUnits.length,
    uncached: medianP90(recordedUnits.map((u) => u.uncached_tokens)),
    cacheRead: medianP90(recordedUnits.map((u) => u.cache_read_tokens)),
    input: medianP90(recordedUnits.map((u) => u.input_tokens)),
    output: medianP90(recordedUnits.map((u) => u.output_tokens)),
    totals: {
      input_tokens: totalIn,
      output_tokens: totalOut,
      cache_read_tokens: totalCache,
      uncached_tokens: totalIn + totalOut,
    },
    byRole: {
      developer: roleSummary('developer'),
      testReviewer: roleSummary('test_reviewer'),
      codeReviewer: roleSummary('code_reviewer'),
    },
  };
}

export function summarizeDaemonTokenBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return null;
  let count = 0;
  let input_tokens = 0;
  let output_tokens = 0;
  let cache_read_tokens = 0;
  for (const entry of Object.values(bucket)) {
    const counts = normalizeTokenCounts(entry);
    if (!counts) continue;
    count += 1;
    input_tokens += counts.input_tokens;
    output_tokens += counts.output_tokens;
    cache_read_tokens += counts.cache_read_tokens;
  }
  if (count === 0) return null;
  return {
    known: true,
    input_tokens,
    output_tokens,
    cache_read_tokens,
    uncached_tokens: input_tokens + output_tokens,
  };
}

const GATE_ORDER_PLAN_EVENTS = new Set(['PLAN_APPROVED', 'FAST_TRACK_APPROVED']);
const GATE_ORDER_PR_READY_EVENTS = new Set(['DRAFT_PR_OPEN', 'LOCAL_PRE_PR_READY']);
export const GATE4_ADV_REVIEW_EVENTS = new Set([
  'ADV_REVIEW_CLEAN',
  'ADV_CHANGES_NEEDED',
  'REREVIEW_NEEDED',
]);

// Evaluate the 4 gate-order rules for merged units (single tickets or bundled PRs) in the
// chosen window. Bot pull requests (BOT_PR_*) are excluded from checks and denominators,
// and merged units with zero transition records are counted separately as "no record".
export function evaluateGateOrderForMergedUnits({
  list = [],
  transitionList = [],
  windowIssues = null,
  windowPrs = new Set(),
  mergedKeysByIssue = new Map(),
} = {}) {
  const seenKeys = new Set();
  const deduped = [];
  (Array.isArray(transitionList) ? transitionList : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const rawEvent = tr.event.trim();
    if (!rawEvent) return;
    const ev = rawEvent.toUpperCase();
    const issue = Number(tr.issue) || 0;
    const pr = Number(tr.pr) || 0;
    const seq = Number(tr.seq) || 0;
    const ts = String(tr.ts || '');
    const key =
      seq > 0
        ? `${issue}:${seq}:${ev}:${ts}:${pr}`
        : `idx:${idx}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    deduped.push({
      seq,
      ts,
      ms: tr.tsMissing ? 0 : parseBoardTimeMs(ts) || 0,
      idx,
      issue,
      pr,
      rawEvent,
      ev,
      forced: tr.forced === true,
    });
  });
  deduped.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);

  const rowByIssue = new Map();
  for (const r of list) {
    const iss = Number(r.issue);
    if (iss > 0) rowByIssue.set(iss, r);
  }
  const latestEventByIssue = new Map();
  for (const tr of deduped) {
    if (tr.issue > 0) latestEventByIssue.set(tr.issue, tr.ev);
  }

  const unitMap = new Map();
  const ensureUnit = (unitKey, prNum = 0) => {
    if (!unitMap.has(unitKey)) {
      unitMap.set(unitKey, {
        unitKey,
        pr: prNum > 0 ? prNum : 0,
        issues: new Set(),
        fastTrack: false,
        eventsByKey: new Map(),
      });
    }
    const u = unitMap.get(unitKey);
    if (prNum > 0 && !(u.pr > 0)) u.pr = prNum;
    return u;
  };

  const mergedRows = list.filter((r) => r.merged || r.gate === 6);
  for (const r of mergedRows) {
    const issue = Number(r.issue);
    const rowPr = Number(r.prNumber) > 0 ? Number(r.prNumber) : 0;
    let unitKey = rowPr > 0 ? `pr:${rowPr}` : '';
    let prNum = rowPr;
    if (!unitKey && issue > 0) {
      const prKeys = [...(mergedKeysByIssue.get(issue) || [])].filter((k) => k.startsWith('pr:'));
      if (prKeys.length === 1) {
        unitKey = prKeys[0];
        prNum = Number(unitKey.slice(3)) || 0;
      } else {
        unitKey = `issue:${issue}`;
      }
    }
    if (!unitKey) continue;
    const u = ensureUnit(unitKey, prNum);
    if (issue > 0) u.issues.add(issue);
    if (r.fastTrack) u.fastTrack = true;
  }

  for (const tr of deduped) {
    if (tr.ev !== 'MERGED') continue;
    const issue = tr.issue;
    const pr = tr.pr;
    if (!(issue > 0) && !(pr > 0)) continue;
    if (windowIssues && !windowIssues.has(issue) && !(pr > 0 && windowPrs.has(pr))) continue;
    const row = issue > 0 ? rowByIssue.get(issue) : null;
    if (row && !(row.merged || row.gate === 6) && latestEventByIssue.get(issue) === 'REOPENED') {
      continue;
    }
    const unitKey = pr > 0 ? `pr:${pr}` : `issue:${issue}`;
    const u = ensureUnit(unitKey, pr);
    if (issue > 0) u.issues.add(issue);
  }

  // Link every PR to its issues, and split each issue's transitions into REOPENED cycles so
  // pre-PR events (pr: null) attach cleanly to the PR unit of their cycle.
  const prToIssues = new Map();
  for (const u of unitMap.values()) {
    if (u.pr > 0) {
      if (!prToIssues.has(u.pr)) prToIssues.set(u.pr, new Set());
      for (const iss of u.issues) prToIssues.get(u.pr).add(iss);
    }
  }
  const eventsByIssue = new Map();
  for (const tr of deduped) {
    if (tr.pr > 0 && tr.issue > 0) {
      if (!prToIssues.has(tr.pr)) prToIssues.set(tr.pr, new Set());
      prToIssues.get(tr.pr).add(tr.issue);
    }
    if (tr.issue > 0) {
      if (!eventsByIssue.has(tr.issue)) eventsByIssue.set(tr.issue, []);
      eventsByIssue.get(tr.issue).push(tr);
    }
  }

  const addUnitEvent = (u, tr) => {
    const k = `${tr.idx}:${tr.seq}:${tr.ev}:${tr.issue}:${tr.pr}`;
    if (!u.eventsByKey.has(k)) u.eventsByKey.set(k, tr);
    if (tr.issue > 0) u.issues.add(tr.issue);
  };

  for (const tr of deduped) {
    if (tr.pr > 0) {
      const u = unitMap.get(`pr:${tr.pr}`);
      if (u) addUnitEvent(u, tr);
    }
  }

  for (const [issue, issEvents] of eventsByIssue.entries()) {
    const issUnit = unitMap.get(`issue:${issue}`) || null;
    if (issUnit) {
      for (const tr of issEvents) addUnitEvent(issUnit, tr);
    }
    // Find merged PR units linked to this issue (from transitions or merged ledger rows).
    const linkedPrs = new Set();
    for (const [prNum, issSet] of prToIssues.entries()) {
      if (issSet.has(issue) && unitMap.has(`pr:${prNum}`)) linkedPrs.add(prNum);
    }
    if (linkedPrs.size === 0) continue;

    // Split issue transitions on REOPENED so pr-less events in a cycle attach to that cycle's PR.
    const cycles = [];
    let cur = [];
    for (const tr of issEvents) {
      cur.push(tr);
      if (tr.ev === 'REOPENED') {
        cycles.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) cycles.push(cur);

    let sawPriorPrCycle = false;
    for (let cycIdx = 0; cycIdx < cycles.length; cycIdx += 1) {
      const cyc = cycles[cycIdx];
      const cycPrs = [...new Set(cyc.map((t) => t.pr).filter((p) => p > 0))];
      let targetPrs = cycPrs.filter((p) => unitMap.has(`pr:${p}`));
      if (targetPrs.length === 0 && cycIdx === 0 && cycPrs.length === 0 && !sawPriorPrCycle && linkedPrs.size === 1) {
        targetPrs = [...linkedPrs];
      }
      if (cycPrs.length > 0) sawPriorPrCycle = true;
      if (targetPrs.length === 0) continue;
      for (const tr of cyc) {
        if (tr.pr > 0) continue;
        // Attach pre-PR (pr: null) or REOPENED events to the cycle's PR(s).
        for (const prNum of targetPrs) {
          const u = unitMap.get(`pr:${prNum}`);
          if (u) addUnitEvent(u, tr);
        }
      }
    }
  }

  let checkedUnits = 0;
  let violationUnits = 0;
  let noRecordUnits = 0;
  let botPrExcluded = 0;
  const violationsRaw = [];

  for (const u of unitMap.values()) {
    const events = [...u.eventsByKey.values()].sort(
      (a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx
    );
    if (events.length === 0) {
      noRecordUnits += 1;
      continue;
    }
    if (events.some((e) => e.ev.startsWith('BOT_PR_'))) {
      botPrExcluded += 1;
      continue;
    }
    checkedUnits += 1;

    const cycles = [];
    let cur = [];
    for (const e of events) {
      if (e.ev === 'REOPENED') {
        cycles.push({ events: cur, reopenedAfter: true });
        cur = [];
      } else {
        cur.push(e);
      }
    }
    if (cur.length > 0 || cycles.length === 0) {
      // A trailing cycle after REOPENED with no MERGED event yet is still in progress.
      if (cycles.length === 0 || cur.some((e) => e.ev === 'MERGED')) {
        cycles.push({ events: cur, reopenedAfter: false });
      }
    }

    const failedRuleMap = new Map();
    const noteFailure = (rule, code, label, detail) => {
      if (!failedRuleMap.has(rule)) {
        failedRuleMap.set(rule, { rule, code, label, detail });
      }
    };

    for (const cyc of cycles) {
      const evs = cyc.events;
      if (evs.length === 0) continue;

      // Rule 1: PLAN_APPROVED or FAST_TRACK_APPROVED comes first.
      const firstPlanIdx = evs.findIndex((e) => GATE_ORDER_PLAN_EVENTS.has(e.ev));
      if (firstPlanIdx === -1) {
        noteFailure(
          1,
          'PLAN_FIRST',
          'Rule 1: Plan approved first',
          'Missing PLAN_APPROVED or FAST_TRACK_APPROVED'
        );
      } else if (firstPlanIdx > 0) {
        noteFailure(
          1,
          'PLAN_FIRST',
          'Rule 1: Plan approved first',
          `${evs[0].rawEvent} recorded before ${evs[firstPlanIdx].rawEvent}`
        );
      }

      // Rule 2: TESTS_APPROVED comes ahead of DRAFT_PR_OPEN and LOCAL_PRE_PR_READY (unless fast-tracked).
      const isFastTrack = u.fastTrack || evs.some((e) => e.ev === 'FAST_TRACK_APPROVED');
      if (!isFastTrack) {
        const firstTestsIdx = evs.findIndex((e) => e.ev === 'TESTS_APPROVED');
        const firstPrReadyIdx = evs.findIndex((e) => GATE_ORDER_PR_READY_EVENTS.has(e.ev));
        if (firstTestsIdx === -1) {
          noteFailure(
            2,
            'TESTS_BEFORE_PR',
            'Rule 2: Tests approved before PR',
            firstPrReadyIdx >= 0
              ? `Missing TESTS_APPROVED before ${evs[firstPrReadyIdx].rawEvent}`
              : 'Missing TESTS_APPROVED'
          );
        } else if (firstPrReadyIdx !== -1 && firstPrReadyIdx < firstTestsIdx) {
          noteFailure(
            2,
            'TESTS_BEFORE_PR',
            'Rule 2: Tests approved before PR',
            `${evs[firstPrReadyIdx].rawEvent} recorded before TESTS_APPROVED`
          );
        }
      }

      // Rule 3: ADV_REVIEW_CLEAN comes ahead of TAKEOVER, unless TAKEOVER was forced (forced: true).
      let sawAdvClean = false;
      let sawForcedTakeover = false;
      let badTakeover = null;
      for (const e of evs) {
        if (e.ev === 'ADV_REVIEW_CLEAN') sawAdvClean = true;
        else if (e.ev === 'TAKEOVER') {
          if (e.forced) sawForcedTakeover = true;
          else if (!sawAdvClean && !badTakeover) badTakeover = e;
        }
      }
      if (badTakeover) {
        noteFailure(
          3,
          'ADV_BEFORE_TAKEOVER',
          'Rule 3: Adversarial clean before takeover',
          'Non-forced TAKEOVER recorded without prior ADV_REVIEW_CLEAN'
        );
      } else if (!sawAdvClean && !sawForcedTakeover) {
        noteFailure(
          3,
          'ADV_BEFORE_TAKEOVER',
          'Rule 3: Adversarial clean before takeover',
          'Missing ADV_REVIEW_CLEAN (no forced TAKEOVER)'
        );
      }

      // Rule 4: MERGED comes last, unless REOPENED follows it.
      const firstMergedIdx = evs.findIndex((e) => e.ev === 'MERGED');
      if (firstMergedIdx === -1) {
        noteFailure(4, 'MERGED_LAST', 'Rule 4: MERGED comes last', 'Missing MERGED event');
      } else {
        const afterMerged = evs.slice(firstMergedIdx + 1).find((e) => e.ev !== 'MERGED');
        if (afterMerged) {
          noteFailure(
            4,
            'MERGED_LAST',
            'Rule 4: MERGED comes last',
            `${afterMerged.rawEvent} recorded after MERGED without REOPENED`
          );
        }
      }
    }

    if (failedRuleMap.size > 0) {
      violationUnits += 1;
      const issues = [...u.issues].filter((n) => n > 0).sort((a, b) => a - b);
      const lastEv = events[events.length - 1];
      violationsRaw.push({
        unitKey: u.unitKey,
        pr: u.pr || 0,
        issues,
        primaryIssue: issues[0] || 0,
        failedRules: [...failedRuleMap.values()].sort((a, b) => a.rule - b.rule),
        events: events.map((e) => ({
          ts: e.ts,
          issue: e.issue,
          pr: e.pr || null,
          event: e.rawEvent,
          ...(e.forced ? { forced: true } : {}),
        })),
        eventNames: events.map((e) => e.rawEvent),
        _lastMs: lastEv?.ms || 0,
        _lastSeq: lastEv?.seq || 0,
      });
    }
  }

  violationsRaw.sort(
    (a, b) =>
      b._lastMs - a._lastMs ||
      b._lastSeq - a._lastSeq ||
      a.primaryIssue - b.primaryIssue ||
      a.pr - b.pr
  );
  const gateOrderViolations = violationsRaw.map(({ _lastMs, _lastSeq, ...item }) => item);

  return {
    gateOrder: {
      checkedUnits,
      violationUnits,
      cleanUnits: checkedUnits - violationUnits,
      noRecordUnits,
      botPrExcluded,
      totalMergedUnits: checkedUnits + noRecordUnits,
    },
    gateOrderViolations,
  };
}
