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

// Scorecard aggregation across ledger rows, transitions, gate receipts, human escapes,
// CI failures, and review-pitfalls.md.

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
  EFFECT_CHECK_MIN_MERGED_PRS,
  ledgerPathForRepo,
  ledgerStores,
  loadOperatorState,
  parseBoardTimeMs,
  readJsonLinesSync,
  statOf,
} from './runtime.mjs';
import { coarseModelFamily, familyOfSavedRow } from './models.mjs';
import { parseBoardJsonlFile, readLocalRepoMetadataSync } from './discovery.mjs';
import {
  ORIGIN_BUCKETS,
  chooseAreaFromLabels,
  compareLexicographically,
  countAreaLabelFileMatches,
  inferAreaSlug,
  isExplicitAreaLabel,
  recordAreaLabels,
} from './gates.mjs';
import {
  DEFAULT_ACTIVITY_WINDOW_MINUTES,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  ESCAPE_SWEEP_COMMAND,
  GATE4_ADV_REVIEW_EVENTS,
  HUMAN_ESCAPE_CLASS_RANK,
  NO_REVIEW_FIGURES,
  computeReviewFacts,
  computeStepTimes,
  escapesWereSwept,
  evaluateGateOrderForMergedUnits,
  humanEscapeClass,
  inferSingleSubsystemPrefix,
  isCopyNumberOnlyRow,
  medianP90,
  mergeDaemonTokensForSlug,
  normalizeGateReceiptRow,
  normalizeTokenCounts,
  parseArchiveRecords,
  parseGateReceipts,
  parseTransitionRecords,
  quantileOfSorted,
  readCiFailures,
  readHumanEscapes,
  roundTo1,
  summarizeDaemonTokenBucket,
  summarizeReviews,
  summarizeUnitTokens,
  WORK_BUCKETS,
} from './scorecard_metrics.mjs';
import {
  ANALYSIS_REQUESTED_WHY,
  PATTERN_SHARED_FILE_SHARE,
  PATTERN_SHARED_WORD_SHARE,
  PATTERN_SHARED_WORDS,
  SCRIPT_CHECKABLE_FINDINGS,
  auditPitfallsText,
  buildActionStateView,
  buildOperatorBrief,
  describeAreaProvenance,
  distinctiveWords,
  evaluateScorecardActionEffects,
  findingText,
  isLooseArea,
  makeRec,
  resolveRecordArea,
  scriptCheckableKind,
  snippet,
  sortByRec,
  summarizeGate2Churn,
  summarizeRecs,
} from './scorecard_insights.mjs';

function readLedgerDaemonTokens(repoRoot, repoSlug = '') {
  const key = repoRoot && isAbsolute(String(repoRoot)) ? resolve(String(repoRoot)) : '';
  if (!key) return null;
  const existingStore = ledgerStores.get(key);
  if (existingStore && typeof existingStore.getDaemonTokens === 'function') {
    return existingStore.getDaemonTokens({ repoSlug });
  }
  const ledgerPath = ledgerPathForRepo(key);
  if (!ledgerPath) return null;
  const st = statOf(ledgerPath);
  if (st.size < 0) return null;
  let header = null;
  const heldSlugs = new Set();
  try {
    readJsonLinesSync(ledgerPath, (row, lineNo) => {
      if (lineNo === 1 && !row.key && Number(row.ledgerFormat) > 0) {
        header = row;
        return;
      }
      if (row?.repoSlug) heldSlugs.add(row.repoSlug);
    });
  } catch {
    return null;
  }
  if (!header || !header.daemonTokensBySlug || typeof header.daemonTokensBySlug !== 'object') {
    return null;
  }
  const fromGit = readLocalRepoMetadataSync(key).repoSlug || '';
  const ownSlug =
    fromGit && !fromGit.startsWith('local/')
      ? fromGit
      : heldSlugs.size === 1
      ? [...heldSlugs][0]
      : '';
  const daemonTokensBySlug = {};
  for (const [slug, daemonData] of Object.entries(header.daemonTokensBySlug)) {
    if (ownSlug && slug && slug !== ownSlug) continue;
    mergeDaemonTokensForSlug(daemonTokensBySlug, slug, daemonData);
  }
  if (repoSlug) {
    return daemonTokensBySlug[repoSlug] || null;
  }
  const keys = Object.keys(daemonTokensBySlug);
  return keys.length === 1 ? daemonTokensBySlug[keys[0]] : null;
}

const ORIGIN_LABELS = {
  SPEC: 'Spec Ambiguity',
  PLAN: 'Plan / Scope Drift',
  WEAK_TESTS: 'Weak or Missing Tests',
  CODE_BUG: 'Implementation Bug',
  INFRA: 'CI / Tooling / Infra',
};

const GATE_LABELS = {
  1: '1. Scope & Plan',
  2: '2. Red Tests & Audit',
  3: '3. Build & Local CI',
  4: '4. Adversarial & Bounce',
  5: '5. Bot Settle & Merge',
};

export function computeScorecard(
  records = [],
  {
    repoSlug = '',
    promotedKeys = [],
    operatorActions = {},
    effectCheckMinPrs = EFFECT_CHECK_MIN_MERGED_PRS,
    window = 'all',
    humanEscapes = [],
    // False when the merged pull requests on record were never swept for escapes (see
    // escapesWereSwept). The rate is then unknown, not zero.
    escapesSwept = true,
    ciFailures = [],
    // Accepted so older callers keep working. No figure uses it any more: time figures
    // come from the runtime records, not from the board's own clock.
    settleSeconds = 300,
    catalogModels = [],
    transitions = [],
    pitfallsText = null,
    scopedGates = null,
    gateReceipts = [],
    scopedGateBlindSpots = [],
    boardMsgs = [],
    activityWindowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES,
    gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS,
    daemonTokens = null,
  } = {}
) {
  // A history row that only a worker's copy number made is left out of every figure. The
  // board drops such rows from the file; this covers an answer read before it has.
  const issuesWithTransitions = new Set(
    (Array.isArray(transitions) ? transitions : []).map((tr) => Number(tr?.issue)).filter((n) => n > 0)
  );
  const fullList = (Array.isArray(records) ? records : [])
    .filter((r) => !repoSlug || r.repoSlug === repoSlug)
    .filter((r) => !isCopyNumberOnlyRow(r, issuesWithTransitions))
    .slice()
    .sort((a, b) => {
      const ta = Number(a.updatedAtMs || 0);
      const tb = Number(b.updatedAtMs || 0);
      if (ta !== tb) return ta - tb;
      return Number(a.issue || 0) - Number(b.issue || 0);
    });
  const normWindow = window === 'last20' ? 'last20' : 'all';
  const rawWindowList = normWindow === 'last20' ? fullList.slice(-20) : fullList;
  const repoEscapes = (Array.isArray(humanEscapes) ? humanEscapes : []).filter(
    (e) => e && (!repoSlug || !e.repo_slug || e.repo_slug === repoSlug)
  );
  const repoCiFailures = (Array.isArray(ciFailures) ? ciFailures : []).filter(
    (c) => c && (!repoSlug || !c.repo_slug || c.repo_slug === repoSlug)
  );
  const transitionList = (Array.isArray(transitions) ? transitions : []).filter(
    (tr) => tr && typeof tr.event === 'string'
  );
  // Captured reviews classified as a follow-up or as not an escape are counted and
  // nothing more. Escapes, and rows an older version wrote with no classification, are
  // the ones that are listed and that mark their ticket.
  const listedEscapes = repoEscapes.filter((e) => {
    const cls = humanEscapeClass(e);
    return cls === 'escape' || cls === 'unclassified';
  });
  // A captured human review escape counts for its ticket even when the live ticket never
  // carried the flag (for example a solo owner whose review arrives as a plain comment).
  const escapeIssues = new Set(listedEscapes.map((e) => Number(e.issue)).filter((n) => n > 0));
  const escapePrs = new Set(listedEscapes.map((e) => Number(e.pr)).filter((n) => n > 0));
  const list = rawWindowList.map((r) =>
    !r.humanEscape &&
    (escapeIssues.has(Number(r.issue)) ||
      (Number(r.prNumber) > 0 && escapePrs.has(Number(r.prNumber))))
      ? { ...r, humanEscape: true }
      : r
  );
  const totalTrackedAllTime = fullList.length;
  const promotedSet = new Set(promotedKeys || []);

  // Time figures come from the times written in the runtime records. In the last-20
  // window only the tickets in the window are measured.
  const windowIssues =
    normWindow === 'last20' ? new Set(list.map((r) => Number(r.issue))) : null;
  const stepTimeResult = computeStepTimes({
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
    gateReceipts,
    boardMsgs,
    windowMinutes: activityWindowMinutes,
    gateTimeoutSeconds,
  });
  const stepTickets = stepTimeResult.tickets;
  const stepTicketByIssue = new Map(stepTickets.map((t) => [t.issue, t]));

  const trackedTickets = list.length;
  const mergedTickets = list.filter((r) => r.merged || r.gate === 6).length;

  // Review rounds and clean rates come from the transition records. A project with no
  // transition records at all keeps its figures, read from what the board counted on
  // each history row.
  const reviewsFromRecords = transitionList.length > 0;
  const reviewFacts = computeReviewFacts({
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
  });
  const reviewFactsByIssue = new Map(reviewFacts.tickets.map((t) => [t.issue, t]));
  const rowByIssueAll = new Map(list.map((r) => [Number(r.issue), r]));
  const reviewOfFacts = (f, r) =>
    !f || f.fastTrack || r?.fastTrack
      ? NO_REVIEW_FIGURES
      : {
          gate2Sample: f.gate2.reached && f.gate2.left,
          gate2Clean: f.gate2.clean,
          gate4Sample: f.gate4.reached && f.gate4.left,
          gate4Clean: f.gate4.clean,
          bounced: f.gate4.bounced,
          advRounds: f.advRounds,
          testRounds: f.testRounds,
        };
  // One history row's review figures.
  const reviewOf = (r) => {
    if (reviewsFromRecords) return reviewOfFacts(reviewFactsByIssue.get(Number(r.issue)), r);
    if (r?.fastTrack) return NO_REVIEW_FIGURES;
    const pastGate2 = Number(r.gate || 1) >= 3 || Boolean(r.merged);
    const inGate4 = Number(r.gate || 1) >= 4 || Boolean(r.merged);
    return {
      gate2Sample: Number(r.gate || 1) >= 2 || Boolean(r.merged),
      gate2Clean: Number(r.testRounds || 0) === 0,
      gate4Sample: inGate4,
      gate4Clean:
        (r.advRounds || 0) <= 1 &&
        (r.bounceCycles || 0) === 0 &&
        !r.humanEscape &&
        (r.bounceOrigins || []).length === 0,
      bounced:
        (r.bounceCycles || 0) > 0 || (r.advRounds || 0) > 1 || (r.bounceOrigins || []).length > 0,
      advRounds: inGate4 ? Math.max(1, Number(r.advRounds || 1)) : 0,
      // The row counts requests for test changes; the approval is one more verdict.
      testRounds: pastGate2 ? Number(r.testRounds || 0) + 1 : 0,
    };
  };
  // The headline figures count every ticket on record in the window, with or without a
  // history row.
  const reviewHeadline = summarizeReviews(
    reviewsFromRecords
      ? reviewFacts.tickets.map((f) => reviewOfFacts(f, rowByIssueAll.get(f.issue)))
      : list.map(reviewOf)
  );
  const gate4Evaluated = list.filter((r) => r.gate >= 4 || r.merged);
  const cleanPassRatePct = reviewHeadline.gate4Clean.pct;
  const bounceRatePct = reviewHeadline.bounced.pct;

  // Human review escape rate: pull requests whose captured review is classified as an
  // escape, out of the merged pull requests in the window. In the last-20 window only
  // reviews of the window's tickets and pull requests are counted.
  const windowPrs = new Set(list.map((r) => Number(r.prNumber)).filter((n) => n > 0));
  const windowEscapes = windowIssues
    ? repoEscapes.filter(
        (e) => windowIssues.has(Number(e.issue)) || windowPrs.has(Number(e.pr))
      )
    : repoEscapes;
  // One count per pull request, however many rows it has. A row with no pull request
  // number is counted by its ticket.
  const escapeClassByUnit = new Map();
  const escapeRowByUnit = new Map();
  // Per unit, the escape-classified records: their causes and the tickets they name.
  const escapeCausesByUnit = new Map();
  const escapeIssuesByUnit = new Map();
  for (const e of windowEscapes) {
    const pr = Number(e.pr);
    const issue = Number(e.issue);
    if (!(pr > 0) && !(issue > 0)) continue;
    const unit = pr > 0 ? `pr:${pr}` : `issue:${issue}`;
    const cls = humanEscapeClass(e);
    if (cls === 'escape') {
      if (!escapeCausesByUnit.has(unit)) escapeCausesByUnit.set(unit, new Set());
      escapeCausesByUnit.get(unit).add(String(e.cause || '').trim().toLowerCase());
      if (!escapeIssuesByUnit.has(unit)) escapeIssuesByUnit.set(unit, new Set());
      if (issue > 0) escapeIssuesByUnit.get(unit).add(issue);
    }
    const known = escapeClassByUnit.get(unit);
    if (!known || HUMAN_ESCAPE_CLASS_RANK[cls] < HUMAN_ESCAPE_CLASS_RANK[known]) {
      escapeClassByUnit.set(unit, cls);
      escapeRowByUnit.set(unit, e);
    }
  }
  const countEscapeClass = (cls) => [...escapeClassByUnit.values()].filter((c) => c === cls).length;
  // The merged pull requests of the window, each counted once. `coord_cli.py escapes`
  // counts the same thing from the same records.
  const mergedRows = list.filter((r) => r.merged || r.gate === 6);
  const mergedPrKeys = new Set();
  const mergedKeysByIssue = new Map();
  const addMergedIssueKey = (issue, key) => {
    if (!(issue > 0) || !key) return;
    if (!mergedKeysByIssue.has(issue)) mergedKeysByIssue.set(issue, new Set());
    mergedKeysByIssue.get(issue).add(key);
  };
  // Decides whether an escape record sits on a merged pull request: the key of that
  // pull request, or '' when it is not merged in this window.
  let mergedKeyOfEscape;
  let mergedWithoutRecord = 0;
  if (transitionList.length > 0) {
    // The merge events on record: every distinct pull request named by a MERGED event of
    // a window ticket, so a ticket merged through several pull requests brings each of
    // them. A ticket whose MERGED events name no pull request counts as one. The all-time
    // window takes every MERGED event, whether or not its ticket has a history row. In
    // the last-20 window an event belongs when its ticket is in the window, or when it
    // names the pull request of a window row: a merge is sometimes recorded under another
    // ticket number than the row's.
    const mergedEventIssues = new Set();
    const issuesWithPr = new Set();
    for (const tr of transitionList) {
      if (String(tr.event).trim().toUpperCase() !== 'MERGED') continue;
      const issue = Number(tr.issue);
      const pr = Number(tr.pr);
      if (!(issue > 0)) continue;
      if (windowIssues && !windowIssues.has(issue) && !(pr > 0 && windowPrs.has(pr))) continue;
      mergedEventIssues.add(issue);
      if (pr > 0) {
        const key = `pr:${pr}`;
        mergedPrKeys.add(key);
        addMergedIssueKey(issue, key);
        issuesWithPr.add(issue);
      }
    }
    for (const issue of mergedEventIssues) {
      if (!issuesWithPr.has(issue)) {
        const key = `issue:${issue}`;
        mergedPrKeys.add(key);
        addMergedIssueKey(issue, key);
      }
    }
    // A merged history row with no merge event on record is not in the rate: neither its
    // ticket has a MERGED event nor does any MERGED event name its pull request.
    mergedWithoutRecord = mergedRows.filter(
      (r) =>
        !mergedEventIssues.has(Number(r.issue)) &&
        !(Number(r.prNumber) > 0 && mergedPrKeys.has(`pr:${Number(r.prNumber)}`))
    ).length;
    // An escape record counts when its pull request is in the set. One that names no
    // pull request counts when its ticket is in the set as merged with none on record.
    mergedKeyOfEscape = (row) => {
      const pr = Number(row.pr);
      const key = pr > 0 ? `pr:${pr}` : `issue:${Number(row.issue)}`;
      return mergedPrKeys.has(key) ? key : '';
    };
  } else {
    // A project with no transition records at all: count from the history rows, so the
    // rate is not lost. A merged row's pull request is the number on the row, or else the
    // ticket itself.
    const mergedKeyByIssue = new Map();
    for (const r of mergedRows) {
      const issue = Number(r.issue);
      const key = Number(r.prNumber) > 0 ? `pr:${Number(r.prNumber)}` : `issue:${issue}`;
      mergedPrKeys.add(key);
      mergedKeyByIssue.set(issue, key);
      addMergedIssueKey(issue, key);
    }
    // Matched by pull request number, or by ticket when the record names no pull request
    // or the merged row carries none.
    mergedKeyOfEscape = (row) => {
      const pr = Number(row.pr);
      if (pr > 0 && mergedPrKeys.has(`pr:${pr}`)) return `pr:${pr}`;
      const ticketKey = mergedKeyByIssue.get(Number(row.issue)) || '';
      return ticketKey && (!(pr > 0) || ticketKey.startsWith('issue:')) ? ticketKey : '';
    };
  }
  // Only an escape on a merged pull request is in the rate, and each merged pull request
  // is counted once, so the rate cannot pass 100%. The others are reported apart.
  const escapedMergedKeys = new Set();
  // Per escaped merged pull request: the causes its records give and the tickets they name.
  const causesByMergedKey = new Map();
  const escapedKeysByIssue = new Map();
  let escapesNotMerged = 0;
  for (const [unit, cls] of escapeClassByUnit.entries()) {
    if (cls !== 'escape') continue;
    const mergedKey = mergedKeyOfEscape(escapeRowByUnit.get(unit));
    if (!mergedKey) {
      escapesNotMerged += 1;
      continue;
    }
    escapedMergedKeys.add(mergedKey);
    if (!causesByMergedKey.has(mergedKey)) causesByMergedKey.set(mergedKey, new Set());
    for (const cause of escapeCausesByUnit.get(unit) || []) causesByMergedKey.get(mergedKey).add(cause);
    for (const issue of escapeIssuesByUnit.get(unit) || []) {
      if (!escapedKeysByIssue.has(issue)) escapedKeysByIssue.set(issue, new Set());
      escapedKeysByIssue.get(issue).add(mergedKey);
    }
  }
  const escapeCount = Math.min(escapedMergedKeys.size, mergedPrKeys.size);
  // Each escape by the cause the coordinator set on its record: a defect in the code, or
  // a gap in the process. A pull request with a code cause on any of its records is a
  // code escape. A record with no cause, or one this version does not know, is "unset".
  const escapesByCause = { code: 0, process: 0, unset: 0 };
  for (const key of escapedMergedKeys) {
    const causes = causesByMergedKey.get(key) || new Set();
    escapesByCause[causes.has('code') ? 'code' : causes.has('process') ? 'process' : 'unset'] += 1;
  }
  // While any escape record is unclassified the rate is not known: it is null, never a
  // zero that would read as "no escapes", and `rateReason` says why.
  // The same holds while the merged pull requests on record were never swept: no record
  // then means that nobody looked.
  const unclassifiedCount = countEscapeClass('unclassified');
  const sweepMissing = !escapesSwept && mergedPrKeys.size > 0;
  const escapeRateUnknown = unclassifiedCount > 0 || sweepMissing;
  const humanEscapeRatePct =
    escapeRateUnknown
      ? null
      : mergedPrKeys.size
      ? Math.round((100 * escapeCount) / mergedPrKeys.size)
      : 0;
  const humanEscapeCounts = {
    escapes: escapeCount,
    escapesNotMerged,
    followUps: countEscapeClass('follow_up'),
    notEscapes: countEscapeClass('not_escape'),
    unclassified: unclassifiedCount,
    mergedPrs: mergedPrKeys.size,
    mergedWithoutRecord,
    byCause: escapesByCause,
    ratePct: humanEscapeRatePct,
    rateReason: sweepMissing
      ? `The ${mergedPrKeys.size} merged pull request${
          mergedPrKeys.size === 1 ? ' on record has' : 's on record have'
        } not been swept for escapes, so there is no rate yet. Run "${ESCAPE_SWEEP_COMMAND}" once.`
      : unclassifiedCount > 0
        ? `${unclassifiedCount} escape record${
            unclassifiedCount === 1 ? ' has' : 's have'
          } not been re-checked, so there is no rate yet. Run "coord_cli.py escapes --reclassify".`
        : '',
  };
  // What the rate leaves out, in plain words. Empty when it leaves nothing out.
  const humanEscapeNote = [
    sweepMissing
      ? `The merged pull requests on record have not been swept for escapes, so the escape rate is not shown. Run "${ESCAPE_SWEEP_COMMAND}" once.`
      : '',
    humanEscapeCounts.unclassified > 0
      ? `${humanEscapeCounts.unclassified} captured review${
          humanEscapeCounts.unclassified === 1 ? ' was' : 's were'
        } written by an older version with no classification and ${
          humanEscapeCounts.unclassified === 1 ? 'is' : 'are'
        } not counted in the escape rate. Run "coord_cli.py escapes --reclassify" to classify ${
          humanEscapeCounts.unclassified === 1 ? 'it' : 'them'
        }.`
      : '',
    mergedWithoutRecord > 0
      ? `${mergedWithoutRecord} merged ticket${
          mergedWithoutRecord === 1 ? ' has' : 's have'
        } no merge event on record and ${mergedWithoutRecord === 1 ? 'is' : 'are'} not in the rate.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  // Ready checks (TAKEOVER transitions in the chosen window): forced vs checked.
  // Old records without `forced` (or with any non-boolean value) count as checked.
  // A pull request marked Ready more than once counts as forced if any TAKEOVER was forced.
  const minReadyRatePrs =
    Number(effectCheckMinPrs) > 0 ? Number(effectCheckMinPrs) : EFFECT_CHECK_MIN_MERGED_PRS;
  const prsByIssue = new Map();
  for (const tr of transitionList) {
    const iss = Number(tr.issue);
    const prNum = Number(tr.pr);
    if (!(iss > 0) || !(prNum > 0)) continue;
    if (!prsByIssue.has(iss)) prsByIssue.set(iss, new Set());
    prsByIssue.get(iss).add(prNum);
  }
  const rowPrByIssue = new Map();
  for (const r of list) {
    const iss = Number(r.issue);
    const prNum = Number(r.prNumber);
    if (iss > 0 && prNum > 0) rowPrByIssue.set(iss, prNum);
  }
  const seenTakeoverKeys = new Set();
  const forcedReadyPrKeys = new Set();
  const checkedReadyPrKeys = new Set();
  const forcedReadyEventsRaw = [];
  let unmatchedReadyCount = 0;
  for (let idx = 0; idx < transitionList.length; idx += 1) {
    const tr = transitionList[idx];
    if (String(tr.event).trim().toUpperCase() !== 'TAKEOVER') continue;
    const issue = Number(tr.issue);
    const rawPr = Number(tr.pr);
    if (!(issue > 0) && !(rawPr > 0)) continue;
    const trKey = `${issue > 0 ? issue : 0}:${tr.seq ?? ''}:TAKEOVER:${tr.ts || ''}:${
      rawPr > 0 ? rawPr : ''
    }`;
    if (seenTakeoverKeys.has(trKey)) continue;
    seenTakeoverKeys.add(trKey);

    let unit = '';
    let pr = rawPr > 0 ? rawPr : 0;
    if (pr > 0) {
      unit = `pr:${pr}`;
    } else if (issue > 0) {
      const mergedSet = mergedKeysByIssue.get(issue);
      if (mergedSet && mergedSet.size === 1) {
        unit = [...mergedSet][0];
        if (unit.startsWith('pr:')) pr = Number(unit.slice(3)) || 0;
      } else if (!mergedSet || mergedSet.size === 0) {
        const trPrs = prsByIssue.get(issue);
        const rowPr = rowPrByIssue.get(issue) || 0;
        if (trPrs && trPrs.size === 1) {
          pr = [...trPrs][0];
          unit = `pr:${pr}`;
        } else if ((!trPrs || trPrs.size === 0) && rowPr > 0) {
          pr = rowPr;
          unit = `pr:${pr}`;
        }
      }
    }

    if (
      windowIssues &&
      !windowIssues.has(issue) &&
      !(pr > 0 && windowPrs.has(pr))
    ) {
      continue;
    }
    if (tr.forced === true) {
      forcedReadyEventsRaw.push({
        pr: pr > 0 ? pr : 0,
        issue: issue > 0 ? issue : 0,
        ts: String(tr.ts || ''),
        reason: String(tr.reason || ''),
        agent: String(tr.agent || ''),
        headOid: String(tr.head_oid || ''),
        seq: Number(tr.seq || 0),
        _ms: parseBoardTimeMs(tr.ts || '') || 0,
        _idx: idx,
      });
    }
    if (!unit) {
      unmatchedReadyCount += 1;
      continue;
    }
    if (tr.forced === true) {
      forcedReadyPrKeys.add(unit);
    } else {
      checkedReadyPrKeys.add(unit);
    }
  }
  for (const unit of forcedReadyPrKeys) checkedReadyPrKeys.delete(unit);
  forcedReadyEventsRaw.sort((a, b) => b._ms - a._ms || b.seq - a.seq || b._idx - a._idx);
  const forcedReadyEvents = forcedReadyEventsRaw.map(({ _ms, _idx, ...ev }) => ev);
  const noReadyRecordKeys = new Set();
  for (const unit of mergedPrKeys) {
    if (!forcedReadyPrKeys.has(unit) && !checkedReadyPrKeys.has(unit)) {
      noReadyRecordKeys.add(unit);
    }
  }
  const summarizeReadyEscapes = (unitSet, { includeRate = true } = {}) => {
    let mergedCount = 0;
    let escapeHits = 0;
    for (const unit of unitSet) {
      if (!mergedPrKeys.has(unit)) continue;
      mergedCount += 1;
      if (escapedMergedKeys.has(unit)) escapeHits += 1;
    }
    if (!includeRate) {
      return { escapes: escapeHits, mergedPrs: mergedCount };
    }
    return {
      escapes: escapeHits,
      mergedPrs: mergedCount,
      ratePct:
        escapeRateUnknown || mergedCount < minReadyRatePrs
          ? null
          : Math.round((100 * escapeHits) / mergedCount),
    };
  };
  const forcedReady = {
    forcedPrs: forcedReadyPrKeys.size,
    checkedPrs: checkedReadyPrKeys.size,
    readyPrs: forcedReadyPrKeys.size + checkedReadyPrKeys.size,
    forcedEvents: forcedReadyEvents.length,
    unmatchedCount: unmatchedReadyCount,
    minMergedPrs: minReadyRatePrs,
    forcedEscapes: summarizeReadyEscapes(forcedReadyPrKeys),
    checkedEscapes: summarizeReadyEscapes(checkedReadyPrKeys),
    noReadyRecord: summarizeReadyEscapes(noReadyRecordKeys, { includeRate: false }),
  };

  const gateOrderResult = evaluateGateOrderForMergedUnits({
    list,
    transitionList,
    windowIssues,
    windowPrs,
    mergedKeysByIssue,
  });

  // Per-ticket totals, for merged tickets only. A ticket counts as merged when its
  // history row says so or when its records hold a MERGED event.
  const mergedRowIssues = new Set(
    list.filter((r) => r.merged || r.gate === 6).map((r) => Number(r.issue))
  );
  const mergedStepTickets = stepTickets.filter((t) => t.merged || mergedRowIssues.has(t.issue));
  const workedTickets = mergedStepTickets.filter((t) => t.workerStepCount > 0);
  const workingMinutes = medianP90(workedTickets.map((t) => t.workingMinutes));
  const pausedOrOfflineMinutes = medianP90(workedTickets.map((t) => t.pausedOrOfflineMinutes));
  const humanWaitMinutes = medianP90(
    mergedStepTickets.filter((t) => t.humanStepCount > 0).map((t) => t.humanWaitMinutes)
  );
  const workerSteps = medianP90(list.map((r) => Number(r.steps || 0)).filter((n) => n > 0));
  const totalQuota429s = list.reduce((acc, r) => acc + Number(r.quota429Count || 0), 0);

  // Escapes of a group of history rows (a model family, a pairing, an area), from the
  // classified escape records: an escape belongs to the group of the ticket or the pull
  // request it names. Follow-ups and reviews that were not escapes never count. The rate
  // is out of the group's merged pull requests, and is unknown (null) while any escape
  // record is unclassified. The flag on a history row is not read.
  const escapesOfRows = (items) => {
    const escaped = new Set();
    const mergedOfGroup = new Set();
    for (const r of items) {
      const issue = Number(r.issue);
      const prKey = Number(r.prNumber) > 0 ? `pr:${Number(r.prNumber)}` : '';
      const issueKey = `issue:${issue}`;
      const recordedKeys = mergedKeysByIssue.get(issue) || new Set();
      const rowKeys = new Set([prKey, issueKey, ...recordedKeys].filter(Boolean));
      for (const key of rowKeys) {
        if (escapedMergedKeys.has(key)) escaped.add(key);
      }
      for (const key of escapedKeysByIssue.get(issue) || []) escaped.add(key);
      if (!(r.merged || r.gate === 6 || recordedKeys.size > 0)) continue;
      for (const key of rowKeys) {
        if (mergedPrKeys.has(key)) mergedOfGroup.add(key);
      }
    }
    for (const key of escaped) mergedOfGroup.add(key);
    return {
      humanEscapeCount: escaped.size,
      humanEscapeMergedPrs: mergedOfGroup.size,
      humanEscapePct:
        escapeRateUnknown
          ? null
          : mergedOfGroup.size
          ? Math.round((100 * escaped.size) / mergedOfGroup.size)
          : 0,
    };
  };

  const windowTokenSummary = summarizeUnitTokens(list, mergedKeysByIssue);
  const anyTicketHasTokens = list.some(
    (r) =>
      r?.workerTokenUsage &&
      typeof r.workerTokenUsage === 'object' &&
      Object.values(r.workerTokenUsage).some((w) => normalizeTokenCounts(w) !== null)
  );
  const coordinatorTokens = summarizeDaemonTokenBucket(daemonTokens?.coordinator);
  const prMgrTokens = summarizeDaemonTokenBucket(daemonTokens?.prMgr);
  const tokensKpi = {
    known:
      windowTokenSummary.recordedUnitCount > 0 ||
      anyTicketHasTokens ||
      coordinatorTokens !== null ||
      prMgrTokens !== null,
    ...windowTokenSummary,
    coordinator: coordinatorTokens,
    prMgr: prMgrTokens,
  };

  // 1. By Developer Model Family
  const familyMap = new Map();
  for (const r of list) {
    const fam = familyOfSavedRow(r.devFamily, r.devModel, catalogModels);
    if (!familyMap.has(fam)) familyMap.set(fam, []);
    familyMap.get(fam).push(r);
  }
  const byModelFamily = [...familyMap.entries()]
    .map(([family, items]) => {
      const review = summarizeReviews(items.map(reviewOf));
      const famTokens = summarizeUnitTokens(items, mergedKeysByIssue);
      const tokensKnown = famTokens.recordedUnitCount > 0;
      return {
        family,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        gate2CleanPct: review.gate2Clean.pct,
        gate2N: review.gate2Clean.n,
        gate4CleanPct: review.gate4Clean.pct,
        gate4N: review.gate4Clean.n,
        advRounds: review.advRounds,
        ...escapesOfRows(items),
        tokensKnown,
        tokenUnitCount: famTokens.recordedUnitCount,
        tokenNoRecordCount: famTokens.noRecordCount,
        medianUncachedTokens: tokensKnown ? famTokens.uncached.median : null,
        medianCacheReadTokens: tokensKnown ? famTokens.cacheRead.median : null,
        medianInputTokens: tokensKnown ? famTokens.input.median : null,
        medianOutputTokens: tokensKnown ? famTokens.output.median : null,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 2. By Area Label
  const areaMap = new Map();
  for (const r of list) {
    const area = resolveRecordArea(r);
    if (!areaMap.has(area)) areaMap.set(area, []);
    areaMap.get(area).push(r);
  }
  const labeledCount = list.filter((r) => recordAreaLabels(r).length > 0).length;
  const unlabeledPct = list.length
    ? Math.round(((list.length - labeledCount) / list.length) * 100)
    : 0;
  const areaLabelCoverage = {
    total: list.length,
    labeled: labeledCount,
    unlabeled: list.length - labeledCount,
    unlabeledPct,
    needsLabels: list.length >= 4 && unlabeledPct > 50,
    helper: 'coord_cli.py label-areas --json',
  };
  const byArea = [...areaMap.entries()]
    .map(([area, items]) => {
      const review = summarizeReviews(items.map(reviewOf));
      const originCounts = {};
      for (const x of items) {
        for (const o of x.bounceOrigins || []) {
          originCounts[o] = (originCounts[o] || 0) + 1;
        }
      }
      const topOrigin =
        Object.entries(originCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
      return {
        area,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        cleanPassPct: review.gate4Clean.pct,
        bouncePct: review.bounced.pct,
        cleanN: review.gate4Clean.n,
        humanEscapeCount: escapesOfRows(items).humanEscapeCount,
        topOrigin,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 3. Time per gate: one sample per ticket, the working minutes of its steps in that
  // gate. Gate 5 is a person's review, so its figure is waiting time and is marked "human".
  // No event marks the start of planning, so Gate 1 has no measured time.
  const gateCycleTimes = [1, 2, 3, 4, 5].map((g) => {
    const samples =
      g === 5
        ? stepTickets.filter((t) => t.humanWaitMinutes > 0).map((t) => t.humanWaitMinutes)
        : stepTickets.map((t) => Number(t.gateMinutes[g] || 0)).filter((m) => m > 0);
    const stats = medianP90(samples);
    return {
      gate: g,
      label: GATE_LABELS[g],
      kind: g === 5 ? 'human' : 'worker',
      medianMinutes: stats.median,
      p90Minutes: stats.p90,
      sampleCount: stats.n,
    };
  });

  // 4. Causes of change requests, and repeat-pattern cards.
  const originTallies = Object.fromEntries(ORIGIN_BUCKETS.map((b) => [b, 0]));
  // One item per pull request and cause. A compound pull request that closes six tickets
  // and is sent back once is one item. A row with no pull request number takes the pull
  // request its ticket's records name; a ticket with no pull request on record cannot be
  // listed and is left out.
  const prOfIssueOnRecord = new Map();
  const prsByIssueOnRecord = new Map();
  const prOriginsByIssueOnRecord = new Map();
  for (const tr of transitionList) {
    const pr = Number(tr.pr);
    const issue = Number(tr.issue);
    if (pr > 0 && issue > 0) {
      prOfIssueOnRecord.set(issue, pr);
      if (!prsByIssueOnRecord.has(issue)) prsByIssueOnRecord.set(issue, new Set());
      prsByIssueOnRecord.get(issue).add(pr);
      const ev = String(tr.event || '').toUpperCase();
      const orig = String(tr.origin || '').toUpperCase();
      if (['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev) && ORIGIN_BUCKETS.includes(orig)) {
        if (!prOriginsByIssueOnRecord.has(issue)) prOriginsByIssueOnRecord.set(issue, new Map());
        const byPr = prOriginsByIssueOnRecord.get(issue);
        if (!byPr.has(pr)) byPr.set(pr, new Set());
        byPr.get(pr).add(orig);
      }
    }
  }
  const addPatternItem = (r, pr, origin, includeRowFiles) => {
    const itemKey = `${pr}::${origin}`;
    if (!patternItems.has(itemKey)) {
      patternItems.set(itemKey, { pr, origin, rows: [], issues: [], titles: [], files: new Set() });
    }
    const item = patternItems.get(itemKey);
    item.rows.push(r);
    if (!item.issues.includes(Number(r.issue))) {
      item.issues.push(Number(r.issue));
      item.titles.push(r.title || `Issue #${r.issue}`);
    }
    if (includeRowFiles) {
      for (const f of r.changedFiles || []) {
        const norm = String(f || '').trim().replace(/^(?:\.\/)+/, '');
        if (norm) item.files.add(norm);
      }
    }
  };
  const patternItems = new Map();
  for (const r of list) {
    const issue = Number(r.issue);
    const causes = (r.bounceOrigins || []).filter((orig) => ORIGIN_BUCKETS.includes(orig));
    for (const orig of causes) originTallies[orig] += 1;
    // A long-lived tracker issue can span several pull requests: attribute each cause to the
    // pull request whose change request recorded it, not to whichever pull request merged last.
    if ((prsByIssueOnRecord.get(issue)?.size || 0) > 1) {
      const byPr = prOriginsByIssueOnRecord.get(issue);
      if (byPr) {
        for (const [pr, origSet] of byPr.entries()) {
          for (const origin of origSet) {
            if (causes.includes(origin)) {
              addPatternItem(r, pr, origin, pr === Number(r.prNumber));
            }
          }
        }
      }
      continue;
    }
    const pr = Number(r.prNumber) > 0 ? Number(r.prNumber) : prOfIssueOnRecord.get(issue) || 0;
    if (!(pr > 0)) continue;
    for (const origin of causes) addPatternItem(r, pr, origin, true);
  }

  const totalOrigins = Object.values(originTallies).reduce((a, b) => a + b, 0);
  const bounceOrigins = ORIGIN_BUCKETS.map((orig) => ({
    origin: orig,
    label: ORIGIN_LABELS[orig],
    count: originTallies[orig],
    pct: totalOrigins > 0 ? Math.round((originTallies[orig] / totalOrigins) * 100) : 0,
  }));

  // The area of an item: its tickets' area:* label(s), using changed files when 2+ labels
  // exist, else a guess from its changed files.
  const areaOfItem = (item) => {
    const itemFiles = [...item.files];
    if (item.rows.length === 1) {
      const onlyRow = item.rows[0];
      const rowLabels = recordAreaLabels(onlyRow);
      if (rowLabels.length > 0) {
        const files = itemFiles.length > 0 ? itemFiles : onlyRow.changedFiles || [];
        return chooseAreaFromLabels(rowLabels, files);
      }
    } else if (item.rows.length > 1) {
      const ticketCounts = new Map();
      const allExplicit = new Map();
      const rowMultiSources = new Map();
      for (const r of item.rows) {
        const rowLabels = recordAreaLabels(r);
        if (rowLabels.length === 0) continue;
        const files = itemFiles.length > 0 ? itemFiles : r.changedFiles || [];
        const picked = chooseAreaFromLabels(rowLabels, files);
        ticketCounts.set(picked.area, (ticketCounts.get(picked.area) || 0) + 1);
        for (const lbl of rowLabels) {
          const key = lbl.toLowerCase();
          if (!allExplicit.has(key)) allExplicit.set(key, lbl);
        }
        if (rowLabels.length >= 2) {
          if (!rowMultiSources.has(picked.area)) rowMultiSources.set(picked.area, new Set());
          rowMultiSources.get(picked.area).add(picked.areaSource);
        }
      }
      if (allExplicit.size === 1) {
        const only = [...allExplicit.values()][0];
        return { area: only, areas: [only], areaSource: 'issue_label', otherAreaLabels: [] };
      }
      if (allExplicit.size >= 2) {
        const allLabels = [...allExplicit.values()];
        const candidates = allLabels.map((label) => ({
          label,
          tickets: ticketCounts.get(label) || 0,
          fileMatches: countAreaLabelFileMatches(label, itemFiles),
        }));
        candidates.sort(
          (a, b) =>
            b.tickets - a.tickets ||
            b.fileMatches - a.fileMatches ||
            compareLexicographically(a.label, b.label)
        );
        const winner = candidates[0];
        const otherAreaLabels = allLabels
          .filter((l) => l !== winner.label)
          .sort(compareLexicographically);
        const tiedByTickets = candidates.filter((c) => c.tickets === winner.tickets);
        let areaSource = 'tie_lexicographic';
        if (tiedByTickets.length >= 2) {
          const tiedByFiles = tiedByTickets.filter((c) => c.fileMatches === winner.fileMatches);
          areaSource =
            winner.fileMatches > 0 && tiedByFiles.length === 1
              ? 'changed_files'
              : 'tie_lexicographic';
        } else if (rowMultiSources.get(winner.label)?.has('changed_files') && !rowMultiSources.get(winner.label)?.has('tie_lexicographic')) {
          areaSource = 'changed_files';
        }
        return { area: winner.label, areas: allLabels, areaSource, otherAreaLabels };
      }
    }
    const slug = inferAreaSlug(itemFiles, item.rows[0]?.title || '');
    return slug
      ? { area: `inferred:${slug}`, areas: [], areaSource: 'inferred', otherAreaLabels: [] }
      : { area: 'repo-wide', areas: [], areaSource: 'repo_wide', otherAreaLabels: [] };
  };
  // What was found on an item's pull request, newest first: the findings of its change
  // requests on record, then what a person wrote in a captured review, then a CI failure.
  // A reason that is only a label ("Round 1", a cause name, an empty text) is no finding.
  const findingsOfItem = (item) => {
    const out = [];
    const seen = new Set();
    const push = (source, raw, order) => {
      const text = snippet(findingText(raw));
      if (!text || seen.has(text.toLowerCase())) return;
      seen.add(text.toLowerCase());
      out.push({ source, text, order, words: distinctiveWords(text) });
    };
    const mine = (pr, issue) =>
      Number(pr) > 0
        ? Number(pr) === item.pr
        : item.issues.includes(Number(issue)) && (prsByIssueOnRecord.get(Number(issue))?.size || 0) <= 1;
    for (let i = transitionList.length - 1; i >= 0; i -= 1) {
      const tr = transitionList[i];
      const ev = String(tr.event || '').toUpperCase();
      if (!['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev)) continue;
      if (!mine(tr.pr, tr.issue)) continue;
      const cause = String(tr.origin || '').toUpperCase();
      if (ORIGIN_BUCKETS.includes(cause) && cause !== item.origin) continue;
      push('transition', tr.reason, i);
    }
    for (const e of listedEscapes) {
      if (!mine(e.pr, e.issue)) continue;
      for (const c of Array.isArray(e.reviewer_comments) ? e.reviewer_comments : []) {
        push('human_review', c?.body, -1);
      }
    }
    for (const fail of repoCiFailures) {
      if (!mine(fail.pr, fail.issue)) continue;
      push('ci_failure', fail.summary || fail.signature || fail.check_name, -1);
    }
    return out;
  };
  const sharedWordsOf = (a, b) => [...a.words].filter((w) => b.words.has(w));

  // A pull request joins the card of the first pull request (lowest number) of the same
  // area and cause that it shares files or finding words with. One that shares neither
  // with any is left on its own: the same cause in the same area is not a pattern by
  // itself.
  const patternClusters = [];
  const sortedPatternItems = [...patternItems.values()]
    .map((item) => {
      const areaInfo = areaOfItem(item);
      return {
        ...item,
        area: areaInfo.area,
        areas: areaInfo.areas,
        areaSource: areaInfo.areaSource,
        otherAreaLabels: areaInfo.otherAreaLabels,
        findings: findingsOfItem(item),
      };
    })
    .sort((a, b) => a.pr - b.pr || a.origin.localeCompare(b.origin));
  for (const item of sortedPatternItems) {
    let placed = false;
    for (const cluster of patternClusters) {
      const first = cluster.members[0];
      if (first.item.origin !== item.origin) continue;
      const sharedFiles = [...item.files].filter((f) => first.item.files.has(f));
      const fewer = Math.min(item.files.size, first.item.files.size);
      const byFiles = fewer > 0 && sharedFiles.length / fewer >= PATTERN_SHARED_FILE_SHARE;
      // The finding of this pull request that is closest to the first one's finding.
      let finding = item.findings[0] || null;
      let sharedWords = [];
      if (first.finding) {
        for (const candidate of item.findings) {
          const words = sharedWordsOf(first.finding, candidate);
          if (words.length > sharedWords.length) {
            sharedWords = words;
            finding = candidate;
          }
        }
      }
      const shorter = first.finding && finding ? Math.min(first.finding.words.size, finding.words.size) : 0;
      const wordsMatch =
        sharedWords.length >= PATTERN_SHARED_WORDS &&
        shorter > 0 &&
        sharedWords.length / shorter >= PATTERN_SHARED_WORD_SHARE;
      const canJoinByWords = first.item.area === item.area && wordsMatch;
      if (!byFiles && !canJoinByWords) continue;
      cluster.members.push({
        item,
        finding,
        byFiles,
        byWords: wordsMatch,
        sharedFiles: byFiles ? sharedFiles : [],
        sharedWords: wordsMatch ? sharedWords : [],
        joinedBy: byFiles && canJoinByWords ? 'files and words' : byFiles ? 'files' : 'words',
      });
      placed = true;
      break;
    }
    if (!placed) {
      patternClusters.push({
        members: [
          {
            item,
            finding: item.findings[0] || null,
            byFiles: false,
            byWords: false,
            sharedFiles: [],
            sharedWords: [],
            joinedBy: 'first',
          },
        ],
      });
    }
  }

  const shapeCluster = (cluster) => {
    const members = cluster.members;
    const first = members[0].item;
    const prs = members.map((m) => m.item.pr);
    const issues = [...new Set(members.flatMap((m) => m.item.issues))].sort((a, b) => a - b);
    const refs = prs.map((n) => `PR #${n}`).join(', ');
    // The findings agree when every pull request has one and each shares words with the
    // first. Only then is a rule offered, quoted from the latest finding on record.
    const findingsAgree =
      members.length >= 2 && members.every((m, idx) => Boolean(m.finding) && (idx === 0 || m.byWords));
    const latest = members
      .filter((m) => m.finding)
      .reduce((best, m) => (!best || m.finding.order >= best.finding.order ? m : best), null);
    const kinds = new Set(members.map((m) => scriptCheckableKind(m.finding?.text || '')));
    const checkKind = findingsAgree && kinds.size === 1 ? [...kinds][0] : '';
    const fileCounts = new Map();
    for (const m of members) for (const f of m.sharedFiles) fileCounts.set(f, (fileCounts.get(f) || 0) + 1);
    const allSharedFiles = [...fileCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([f]) => f);
    const areas = [...new Set(members.map((m) => m.item.area))].sort(compareLexicographically);
    let groupArea = first.area;
    let areaSource = first.areaSource || '';
    let otherAreaLabels = [];
    if (areas.length <= 1) {
      const otherAreaSet = new Set();
      const areaSources = new Set();
      for (const m of members) {
        if (m.item.areaSource) areaSources.add(m.item.areaSource);
        for (const lbl of m.item.otherAreaLabels || []) {
          if (lbl && lbl !== first.area) otherAreaSet.add(lbl);
        }
      }
      otherAreaLabels = [...otherAreaSet].sort(compareLexicographically);
      if (!isExplicitAreaLabel(first.area)) {
        areaSource = first.area.startsWith('inferred:') ? 'inferred' : 'repo_wide';
      } else if (areaSources.has('tie_lexicographic')) {
        areaSource = 'tie_lexicographic';
      } else if (areaSources.has('changed_files')) {
        areaSource = 'changed_files';
      } else {
        areaSource = 'issue_label';
      }
    } else {
      const explicitPool = [
        ...new Set(
          members.flatMap((m) =>
            Array.isArray(m.item.areas) && m.item.areas.length > 0
              ? m.item.areas
              : isExplicitAreaLabel(m.item.area)
              ? [m.item.area]
              : []
          )
        ),
      ].sort(compareLexicographically);
      if (explicitPool.length >= 2) {
        const picked = chooseAreaFromLabels(explicitPool, allSharedFiles);
        if (picked.areaSource === 'changed_files') {
          groupArea = picked.area;
          areaSource = 'shared_files';
          otherAreaLabels = explicitPool.filter((l) => l !== groupArea);
        } else {
          groupArea = 'area:global';
          areaSource = 'cross_area_global';
          otherAreaLabels = explicitPool;
        }
      } else if (explicitPool.length === 1 && countAreaLabelFileMatches(explicitPool[0], allSharedFiles) > 0) {
        groupArea = explicitPool[0];
        areaSource = 'shared_files';
        otherAreaLabels = [];
      } else {
        groupArea = 'area:global';
        areaSource = 'cross_area_global';
        otherAreaLabels = explicitPool;
      }
    }
    const areaProvenance = describeAreaProvenance({
      area: groupArea,
      areaSource,
      otherAreaLabels,
      areas,
    });
    const formedBySharedFiles = members.some((m) => m.byFiles);
    return {
      key: `${groupArea}::${first.origin}::pr:${prs[0]}`,
      area: groupArea,
      areas,
      areaInferred: !isExplicitAreaLabel(groupArea),
      areaSource,
      otherAreaLabels,
      areaProvenance,
      formedBySharedFiles,
      origin: first.origin,
      originLabel: ORIGIN_LABELS[first.origin],
      count: prs.length,
      prCount: prs.length,
      prs,
      issues,
      titles: members.flatMap((m) => m.item.titles).slice(0, 3),
      prFindings: members.map((m) => ({
        pr: m.item.pr,
        issues: [...m.item.issues].sort((a, b) => a - b),
        text: m.finding?.text || '',
        source: m.finding?.source || '',
        joinedBy: m.joinedBy,
      })),
      sharedFiles: allSharedFiles.slice(0, 3),
      sharedWords: [...new Set(members.flatMap((m) => m.sharedWords))].sort().slice(0, 6),
      evidence: members
        .filter((m) => m.finding)
        .map((m) => ({ source: m.finding.source, ref: `PR #${m.item.pr}`, text: m.finding.text })),
      evidenceBased: members.some((m) => m.finding),
      findingsAgree,
      checkKind,
      checkLabel: SCRIPT_CHECKABLE_FINDINGS.find((entry) => entry.kind === checkKind)?.label || '',
      lintable: Boolean(checkKind),
      suggestedRule:
        findingsAgree && latest
          ? `In ${groupArea}: ${latest.finding.text.replace(/[.\s]+$/, '')} (seen in ${refs}).`
          : '',
    };
  };

  const pitfallCandidates = patternClusters
    .filter((c) => c.members.length >= 2)
    .sort((a, b) => b.members.length - a.members.length)
    .map(shapeCluster)
    .filter((c) => !promotedSet.has(c.key));
  // One PR that closes several tickets and bounced once: shown as a "do not promote" note.
  const singlePrBlips = patternClusters
    .filter((c) => c.members.length === 1 && c.members[0].item.issues.length >= 2)
    .map(shapeCluster);

  // 5. Cross-Family devFamily x advFamily Pairing Matrix
  const advReviewedIssues = new Set();
  const advReviewedPrs = new Set();
  for (const tr of transitionList) {
    const ev = String(tr.event || '').trim().toUpperCase();
    if (!GATE4_ADV_REVIEW_EVENTS.has(ev)) continue;
    const iss = Number(tr.issue);
    const prNum = Number(tr.pr);
    if (iss > 0) advReviewedIssues.add(iss);
    if (prNum > 0) advReviewedPrs.add(prNum);
  }
  const pairingMap = new Map();
  for (const r of gate4Evaluated) {
    const devFam = coarseModelFamily(familyOfSavedRow(r.devFamily, r.devModel, catalogModels));
    const advFam = coarseModelFamily(familyOfSavedRow(r.advFamily, r.advModel, catalogModels));
    if (reviewsFromRecords) {
      const iss = Number(r.issue);
      const prNum = Number(r.prNumber);
      const hasAdvTransition =
        advReviewedIssues.has(iss) || (prNum > 0 && advReviewedPrs.has(prNum));
      const rev = reviewOf(r);
      if (!hasAdvTransition && !(rev.gate4Sample && advFam !== 'Unknown')) continue;
    } else {
      if (r.fastTrack) continue;
      if (advFam === 'Unknown' && Number(r.advRounds || 0) <= 0) continue;
    }
    const pairKey = `${devFam} → ${advFam}`;
    if (!pairingMap.has(pairKey)) {
      pairingMap.set(pairKey, { devFamily: devFam, advFamily: advFam, items: [] });
    }
    pairingMap.get(pairKey).items.push(r);
  }
  const byModelPairing = [...pairingMap.entries()]
    .map(([pairKey, { devFamily, advFamily, items }]) => {
      const review = summarizeReviews(items.map(reviewOf));
      return {
        pairKey,
        devFamily,
        advFamily,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        cleanPassPct: review.gate4Clean.pct,
        bouncePct: review.bounced.pct,
        cleanN: review.gate4Clean.n,
        advRounds: review.advRounds,
        ...escapesOfRows(items),
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  const normalizedEscapes = listedEscapes.map((e) => ({
    ...e,
    devFamily: coarseModelFamily(e.dev_model || e.devFamily || 'Unknown', catalogModels),
    advFamily: coarseModelFamily(e.adv_model || e.advFamily || 'Unknown', catalogModels),
  }));

  const normalizedCiFailures = (Array.isArray(ciFailures) ? ciFailures : []).filter(
    (c) => !repoSlug || !c.repo_slug || c.repo_slug === repoSlug
  );
  const unresolvedCiFailures = normalizedCiFailures.filter((c) => !c.resolved).length;

  // 6. Working time by kind of work, and the bottleneck findings built on it. One sample
  // per merged ticket, from the same step times and gate receipts as the figures above.
  const bucketStats = WORK_BUCKETS.map((b) => {
    const values = workedTickets.map((t) => Number(t.bucketMinutes[b.key] || 0));
    return { ...b, stats: medianP90(values), totalMinutes: values.reduce((acc, v) => acc + v, 0) };
  });
  const allBucketMinutes = bucketStats.reduce((acc, b) => acc + b.totalMinutes, 0);
  // Each bucket: the median and p90 over the merged tickets, and its share of all their
  // working minutes. A ticket's buckets add up to its working time.
  const latencySummary = {
    sampleCount: workedTickets.length,
    totalMedianMinutes: workingMinutes.median,
    totalP90Minutes: workingMinutes.p90,
    buckets: bucketStats.map((b) => ({
      key: b.key,
      label: b.label,
      medianMinutes: b.stats.median,
      p90Minutes: b.stats.p90,
      sampleCount: b.stats.n,
      sharePct: allBucketMinutes > 0 ? Math.round((b.totalMinutes / allBucketMinutes) * 100) : 0,
    })),
  };

  const latencyBottlenecks = [];

  // Detector A: SCOPED_VERIFY_GATE (narrow subsystem PRs with a median of 3.0m or more in verify-gate)
  const receiptRows = (Array.isArray(gateReceipts) ? gateReceipts : [])
    .map((r) => (r && r.durationSeconds === undefined ? normalizeGateReceiptRow(r) : r))
    .filter((r) => r && r.passed)
    .sort((a, b) => Number(b.tsMs || 0) - Number(a.tsMs || 0));
  const scopedGateKeys =
    scopedGates && typeof scopedGates === 'object' ? Object.keys(scopedGates) : [];
  const scopedGateKeyFor = (prefix) =>
    scopedGateKeys.find((key) =>
      String(key)
        .split(',')
        .some((glob) => {
          const literal = glob.trim().replace(/^\.\//, '').split(/[*?[]/)[0].replace(/\/+$/, '');
          return Boolean(literal) && (prefix === literal || prefix.startsWith(`${literal}/`));
        })
    ) || '';
  const latencyResolved = [];
  const scopedGroups = new Map();
  // Gate-run minutes per merged ticket come from the gate receipts; the path a ticket
  // touched comes from its history row.
  const rowByIssue = new Map(list.map((r) => [Number(r.issue), r]));
  for (const t of workedTickets) {
    const vgMs = Number(t.bucketMinutes.verify_gate || 0) * 60_000;
    if (vgMs <= 0) continue;
    const prefix = inferSingleSubsystemPrefix(rowByIssue.get(t.issue)?.changedFiles || []);
    if (!prefix) continue;
    if (!scopedGroups.has(prefix)) scopedGroups.set(prefix, []);
    scopedGroups.get(prefix).push({ issue: t.issue, vgMs });
  }
  for (const [prefix, items] of scopedGroups.entries()) {
    const vgStats = medianP90(items.map((x) => x.vgMs / 60_000));
    if ((items.length >= 2 && vgStats.median >= 3) || (items.length === 1 && vgStats.median >= 6)) {
      const bKey = `latency:scoped_gate:${prefix}`;
      const issues = items.map((x) => x.issue).sort((a, b) => a - b);
      // Once a scoped gate exists for this path and recent passing runs are quick, the
      // slow figure is history. Report it as fixed and stop raising the alert.
      const scopedKey = scopedGateKeyFor(prefix);
      const recentRuns = scopedKey
        ? receiptRows
            .filter(
              (r) =>
                Number(r.durationSeconds || 0) > 0 &&
                inferSingleSubsystemPrefix(r.changedFiles || []) === prefix
            )
            .slice(0, 5)
        : [];
      const recentMedianSec = quantileOfSorted(
        recentRuns.map((r) => Number(r.durationSeconds || 0)).sort((a, b) => a - b),
        0.5
      );
      if (recentRuns.length >= 3 && recentMedianSec < 150) {
        latencyResolved.push({
          key: bKey,
          kind: 'SCOPED_VERIFY_GATE',
          status: 'verified_fast',
          prefix,
          scopedGate: scopedKey,
          medianMinutes: vgStats.median,
          p90Minutes: vgStats.p90,
          sampleCount: vgStats.n,
          recentMedianMinutes: roundTo1(recentMedianSec / 60),
          recentRuns: recentRuns.length,
          issues,
        });
        continue;
      }
      latencyBottlenecks.push({
        key: bKey,
        kind: 'SCOPED_VERIFY_GATE',
        severity: vgStats.median >= 5 ? 'red' : 'amber',
        prefix,
        medianMinutes: vgStats.median,
        p90Minutes: vgStats.p90,
        sampleCount: vgStats.n,
        ticketCount: items.length,
        issues,
        title: `Narrow "${prefix}/" edits: median ${vgStats.median}m in local verify-gate (p90 ${vgStats.p90}m, n=${vgStats.n})`,
        recommendation: `Propose a path-scoped fast delta gate for "${prefix}/**" in coordinator.json while keeping full repository suite parity whenever shared or backend paths change.`,
        action: 'propose_scoped_gate',
        actioned: promotedSet.has(bKey),
      });
    }
  }

  // Time lost waiting between steps cannot be told apart from work in the records, so
  // there is no finding for it.

  // Detector C: MULTI_ROUND_GATE4_CHURN. An area where the typical ticket takes three or
  // more adversarial rounds, or two with 25 or more working minutes in Gate 4.
  for (const [area, items] of areaMap.entries()) {
    const g4Items = items.filter((x) => x.gate >= 4 || x.merged);
    const roundsOf = (x) => reviewOf(x).advRounds;
    const rounds = medianP90(g4Items.map(roundsOf).filter((n) => n > 0));
    if (rounds.n < 2) continue;
    // Gate 4 working minutes per ticket, from the step times.
    const g4Stats = medianP90(
      g4Items
        .map((x) => Number(stepTicketByIssue.get(Number(x.issue))?.gateMinutes?.[4] || 0))
        .filter((m) => m > 0)
    );
    if (rounds.median >= 3 || (rounds.median >= 2 && g4Stats.median >= 25.0)) {
      const originCounts = {};
      for (const x of g4Items) {
        for (const o of x.bounceOrigins || []) {
          originCounts[o] = (originCounts[o] || 0) + 1;
        }
      }
      const topOrigin = Object.entries(originCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'CODE_BUG';
      const bKey = `latency:gate4_churn:${area}`;
      const churnIssues = g4Items
        .filter((x) => roundsOf(x) >= 2)
        .map((x) => x.issue)
        .sort((a, b) => a - b);
      latencyBottlenecks.push({
        key: bKey,
        kind: 'MULTI_ROUND_GATE4_CHURN',
        severity: rounds.median >= 3 ? 'red' : 'amber',
        area,
        topOrigin,
        advRounds: rounds,
        medianMinutes: g4Stats.median,
        p90Minutes: g4Stats.p90,
        sampleCount: g4Stats.n,
        ticketCount: rounds.n,
        issues: churnIssues.length ? churnIssues : g4Items.map((x) => x.issue),
        title: `${area}: median ${rounds.median} Gate 4 adversarial rounds (p90 ${rounds.p90}, n=${rounds.n})${
          g4Stats.n > 0
            ? `; median ${g4Stats.median}m in Gate 4 (p90 ${g4Stats.p90}m, n=${g4Stats.n})`
            : ''
        }`,
        recommendation: `Inspect recurring Round-1 ${topOrigin} blockers in ${area} and add a deterministic pre-flight check or [${area}] pitfall rule so PRs pass Gate 4 on Round 1.`,
        action: 'distill_latency_churn',
        actioned: promotedSet.has(bKey),
      });
    }
  }

  const gate2Sample = new Set();
  const gate2CleanSet = new Set();
  const noteGate2 = (issue, rv) => {
    if (!rv.gate2Sample) return;
    gate2Sample.add(issue);
    if (rv.gate2Clean) gate2CleanSet.add(issue);
  };
  if (reviewsFromRecords) {
    for (const f of reviewFacts.tickets) noteGate2(f.issue, reviewOfFacts(f, rowByIssueAll.get(f.issue)));
  } else {
    for (const r of list) noteGate2(Number(r.issue), reviewOf(r));
  }
  const gate2Churn = summarizeGate2Churn({
    sample: gate2Sample,
    clean: gate2CleanSet,
    rowByIssue: rowByIssueAll,
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
    areaOf: resolveRecordArea,
  });
  const pitfallHealth = typeof pitfallsText === 'string' ? auditPitfallsText(pitfallsText) : null;
  const gateCmdRuns = receiptRows.filter((r) => Number(r.gateCmdSeconds || 0) > 0).slice(0, 10);
  const gateCmdSorted = gateCmdRuns
    .map((r) => Number(r.gateCmdSeconds || 0))
    .sort((a, b) => a - b);
  const gateCmdMedianSec = quantileOfSorted(gateCmdSorted, 0.5);
  const slowGate =
    gateCmdRuns.length >= 3 && gateCmdMedianSec >= 60
      ? {
          medianSeconds: Math.round(gateCmdMedianSec),
          p90Seconds: Math.round(quantileOfSorted(gateCmdSorted, 0.9)),
          runs: gateCmdRuns.length,
        }
      : null;
  const blindSpots = Array.isArray(scopedGateBlindSpots) ? scopedGateBlindSpots : [];

  // 7. One verdict per item: do it, compact first, needs analysis, watch, don't act, done.
  const pitfallsBloated = pitfallHealth?.status === 'bloated';
  const refsOf = (c) =>
    (c.prs?.length ? c.prs.map((n) => `PR #${n}`) : (c.issues || []).map((i) => `#${i}`))
      .slice(0, 4)
      .join(', ');
  const analyzeRec = (key, why) =>
    promotedSet.has(`analyze:${key}`)
      ? makeRec('analyze', ANALYSIS_REQUESTED_WHY, '', '', { requested: true })
      : makeRec('analyze', why, 'analyze_item', '🔎 Ask Coordinator to Analyze');

  for (const c of pitfallCandidates) {
    const tag = `[${String(c.area).replace(/^inferred:/, 'area:')}]`;
    const without = c.prFindings.filter((f) => !f.text).map((f) => `PR #${f.pr}`);
    if (!c.evidenceBased) {
      c.rec = analyzeRec(
        c.key,
        `${c.prCount} PRs were sent back for ${c.originLabel || c.origin}: a review asked for changes, its finding was not written down here, and the review comment on the pull request has it, so it is not clear they share one cause. Read ${refsOf(c)} before anything is written.`
      );
    } else if (!c.findingsAgree) {
      c.rec = analyzeRec(
        c.key,
        without.length
          ? `${without.join(', ')} — a review asked for changes, its finding was not written down here, and the review comment on the pull request has it, so it is not clear these ${c.prCount} PRs share one cause. Have them read before anything is written.`
          : `The findings differ from one PR to the next, so this may be more than one problem. Have ${refsOf(c)} read before anything is written.`
      );
    } else if (c.lintable) {
      c.rec = makeRec(
        'do',
        `${c.prCount} separate PRs hit this and a script can check it (${c.checkLabel}). A fast check catches it on every commit and adds nothing to worker prompts.`,
        'graduate_pitfall',
        '🛡 Graduate to Check'
      );
    } else if (isLooseArea(c.area)) {
      c.rec = analyzeRec(
        c.key,
        `These PRs share no area, so a rule here would be read on every ticket. Confirm it is one pattern (${refsOf(c)}) before adding it.`
      );
    } else if (pitfallsBloated) {
      c.rec = makeRec(
        'blocked',
        `This needs a judgment rule, but review-pitfalls.md is over budget. Compact the file first, then add one short ${tag} bullet.`,
        'compact_pitfalls',
        '🧹 Compact First'
      );
    } else {
      c.rec = makeRec(
        'do',
        `${c.prCount} separate PRs hit this and it needs judgment, so a script cannot check it. Add one short ${tag} bullet.`,
        'promote_pitfall',
        '📌 Append Pitfall Rule'
      );
    }
  }
  for (const blip of singlePrBlips) {
    blip.rec = makeRec(
      'dont',
      `One PR (#${blip.prs[0]}) that closes ${blip.issues.length} tickets bounced once. That is one event, not a repeat. Act only if a second PR bounces for the same reason.`
    );
  }

  const candidateKeySet = new Set(pitfallCandidates.map((c) => `${c.area}::${c.origin}`));
  for (const b of latencyBottlenecks) {
    if (b.actioned) {
      b.rec = makeRec('done', 'Already sent to the Coordinator.');
    } else if (b.kind === 'SCOPED_VERIFY_GATE') {
      b.rec =
        b.ticketCount >= 2
          ? makeRec(
              'do',
              `${b.ticketCount} tickets that only touched ${b.prefix}/ spent a median of ${b.medianMinutes}m in the full local gate (p90 ${b.p90Minutes}m, n=${b.sampleCount}). A scoped gate removes most of that wait.`,
              'propose_scoped_gate',
              '⚡ Propose Scoped Gate'
            )
          : makeRec(
              'watch',
              `Only one ticket under ${b.prefix}/ so far. Wait for a second before changing the gate config.`,
              'propose_scoped_gate',
              '⚡ Propose Scoped Gate'
            );
    } else if (candidateKeySet.has(`${b.area}::${b.topOrigin}`)) {
      b.rec = makeRec(
        'dont',
        `The Repeat-Pitfall item for ${b.area} ${b.topOrigin} covers the same tickets. Act there once; doing both would add two guards for one problem.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    } else if (isLooseArea(b.area)) {
      b.rec = analyzeRec(
        b.key,
        `These tickets share no area, so the extra review rounds may have unrelated causes. Have the Round-1 findings compared before adding a check.`
      );
    } else if (b.ticketCount < 3) {
      b.rec = makeRec(
        'watch',
        `Only ${b.ticketCount} tickets in ${b.area} so far. Two slow reviews are not yet a pattern; look again after the next wave.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    } else {
      b.rec = makeRec(
        'do',
        `${b.ticketCount} tickets in ${b.area} take a median of ${b.advRounds.median} review rounds (p90 ${b.advRounds.p90}), mostly for ${b.topOrigin}. One Round-1 check for the common finding saves a review round per ticket.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    }
  }
  for (const r of latencyResolved) {
    r.rec = makeRec(
      'dont',
      `Already fixed: the last ${r.recentRuns} passing runs under the scoped gate have a median of ${r.recentMedianMinutes}m. The older median of ${r.medianMinutes}m will age out.`
    );
  }

  const ciWithRecs = normalizedCiFailures.map((cf) => {
    const occ = Number(cf.occurrences || 1);
    const cat = String(cf.category || 'REPEATABLE_PITFALL');
    const ciKey = String(cf.id || cf.signature || `pr:${cf.pr}`);
    let rec;
    if (cf.resolved) {
      rec = makeRec('done', `Resolved${cf.resolution_kind ? ` as ${cf.resolution_kind}` : ''}${cf.resolution_ref ? ` (${cf.resolution_ref})` : ''}.`);
    } else if (cat === 'UNRELATED_REPO_BUG' || occ >= 2) {
      rec = makeRec(
        'do',
        occ >= 2
          ? `Seen ${occ} times. File one tracking issue so workers stop re-fixing it on every PR.`
          : 'This failure is not caused by the ticket. File a tracking issue so workers stop spending turns on it.',
        'file_ci_issue',
        '🐛 File Issue'
      );
    } else if (cat === 'TRANSIENT_INFRA') {
      rec = makeRec('dont', 'A one-off infrastructure hiccup. There is nothing to fix; it is flagged again if it repeats.');
    } else if (cat === 'LOCAL_CI_GAP') {
      rec = makeRec(
        'do',
        'Passed the local gate but failed CI. Add the missing check to verify-gate so it fails before the push.',
        'distill_ci_failure',
        '🛡 Add Gate Check'
      );
    } else if (cf.signature || cf.log_snippet) {
      rec = makeRec(
        'do',
        'A worker mistake that can repeat. Add a check if a script can catch it, otherwise one short area bullet.',
        'distill_ci_failure',
        '🛡 Add Gate / Pitfall'
      );
    } else {
      rec = analyzeRec(ciKey, 'No log or signature was captured for this failure. Have the failing job read before deciding on a fix.');
    }
    return { ...cf, rec };
  });

  const escapesWithRecs = normalizedEscapes.map((e) => {
    const comments = Array.isArray(e.reviewer_comments) ? e.reviewer_comments : [];
    const text = comments.map((c) => c?.body || '').join(' | ');
    let rec;
    if (e.distilled) {
      rec = makeRec('done', 'Already turned into a guard.');
    } else if (!text.trim()) {
      rec = analyzeRec(
        `escape:${e.pr}`,
        `A person asked for changes on PR #${e.pr} after the adversarial review passed, but no comment text was captured. Have the PR read first.`
      );
    } else if (scriptCheckableKind(text)) {
      rec = makeRec(
        'do',
        'A person caught this after review passed, and a script can check it. Add the check, then mark this distilled.',
        'distill_escape',
        '🔬 Distill into a Check'
      );
    } else {
      rec = makeRec(
        'do',
        'A person caught this after review passed. Add a test for the missed case, or one short area bullet if a test cannot cover it.',
        'distill_escape',
        '🔬 Distill Escape'
      );
    }
    return { ...e, rec };
  });

  const { effectsById, actionEffects, actionMeasures } = evaluateScorecardActionEffects({
    actionsMap: operatorActions,
    fullList,
    transitionList,
    gateReceipts: receiptRows,
    repoEscapes,
    repoCiFailures,
    resolveRecordArea,
    reviewFactsByIssue,
    reviewOfFacts,
    reviewOf,
    rowByIssueAll,
    reviewsFromRecords,
    // The effect check looks at every merged pull request, whatever the window shows.
    escapeRateUnknown: unclassifiedCount > 0 || !escapesSwept,
    minMergedPrs: Number(effectCheckMinPrs) > 0 ? Number(effectCheckMinPrs) : EFFECT_CHECK_MIN_MERGED_PRS,
  });

  const findActionForSlots = (slots) => {
    if (!operatorActions || typeof operatorActions !== 'object') return null;
    for (const sid of slots) {
      const rec = operatorActions[sid];
      if (rec && typeof rec === 'object') return rec;
    }
    return null;
  };

  const applyActionRecordToItem = (item, slots) => {
    const act = findActionForSlots(slots);
    if (!act) return item;
    const eff = effectsById.get(String(act.id || '')) || null;
    const view = buildActionStateView(act, eff);
    item.actionState = view;
    if (view.state === 'done') {
      const doneNote = view.link
        ? `Done (${view.link}).${eff ? ` ${eff.summary}` : ''}`
        : `Completed by Coordinator.${eff ? ` ${eff.summary}` : ''}`;
      item.rec = makeRec('done', doneNote, '', '', {
        actionStatus: 'done',
        actionId: view.id,
        link: view.link,
        effect: eff,
      });
      if ('actioned' in item) item.actioned = true;
    } else if (view.state === 'requested' || view.state === 'acknowledged') {
      const isAnalyze = view.action === 'analyze_item';
      item.rec = {
        ...item.rec,
        why: isAnalyze ? ANALYSIS_REQUESTED_WHY : item.rec.why,
        actionKey: isAnalyze ? '' : item.rec.actionKey,
        requested: true,
        actionStatus: view.state,
        actionId: view.id,
      };
    } else if (view.state === 'declined') {
      item.rec = {
        ...item.rec,
        requested: false,
        actionStatus: 'declined',
        declinedReason: view.reason,
        actionId: view.id,
      };
      if ('actioned' in item) item.actioned = false;
    }
    return item;
  };

  for (const c of pitfallCandidates) {
    applyActionRecordToItem(c, [
      `promote_pitfall::${c.key}`,
      `graduate_pitfall::${c.key}`,
      `analyze_item::${c.key}`,
    ]);
  }
  for (const b of latencyBottlenecks) {
    applyActionRecordToItem(b, [`${b.action}::${b.key}`, `analyze_item::${b.key}`]);
  }
  for (const cf of ciWithRecs) {
    const ciKey = String(cf.id || cf.signature || `pr:${cf.pr}`);
    applyActionRecordToItem(cf, [
      `distill_ci_failure::${ciKey}`,
      `file_ci_issue::${ciKey}`,
      `analyze_item::${ciKey}`,
    ]);
  }
  for (const escRow of escapesWithRecs) {
    applyActionRecordToItem(escRow, [
      `distill_escape::escape:${escRow.pr}`,
      `distill_escape::${escRow.pr}`,
      `analyze_item::escape:${escRow.pr}`,
    ]);
  }

  const sortedCandidates = sortByRec(pitfallCandidates);
  const sortedBottlenecks = sortByRec(latencyBottlenecks);
  const sortedCi = sortByRec(ciWithRecs);
  const sortedEscapes = sortByRec(escapesWithRecs);
  const recommendationSummary = {
    latency: summarizeRecs(sortedBottlenecks, latencyResolved),
    ciFailures: summarizeRecs(sortedCi),
    humanEscapes: summarizeRecs(sortedEscapes),
    pitfalls: summarizeRecs(sortedCandidates, singlePrBlips),
  };

  const operatorBrief = buildOperatorBrief({
    pitfallCandidates: sortedCandidates,
    singlePrBlips,
    gate2Churn,
    pitfallHealth,
    areaLabelCoverage,
    latencyBottlenecks: sortedBottlenecks,
    latencyResolved,
    scopedGateBlindSpots: blindSpots,
    slowGate,
    undistilledEscapes: listedEscapes.filter((e) => !e.distilled).length,
    promotedSet,
    operatorActions,
    effectsById,
  });

  return {
    repoSlug,
    window: normWindow,
    totalTrackedAllTime,
    operatorBrief,
    actionEffects,
    actionMeasures,
    recommendationSummary,
    gate2Churn,
    pitfallHealth,
    areaLabelCoverage,
    singlePrBlips,
    latencyResolved,
    scopedGateBlindSpots: blindSpots,
    slowGate,
    kpis: {
      trackedTickets,
      mergedTickets,
      // Where the review figures below come from: 'records' (the transition records) or
      // 'history rows' (a project with no transition records at all).
      reviewSource: reviewsFromRecords ? 'records' : 'history rows',
      gate2Clean: reviewHeadline.gate2Clean,
      gate4Clean: reviewHeadline.gate4Clean,
      bounced: reviewHeadline.bounced,
      advRounds: reviewHeadline.advRounds,
      testRounds: reviewHeadline.testRounds,
      cleanPassRatePct,
      cleanFirstPassPct: cleanPassRatePct,
      bounceRatePct,
      humanEscapeRatePct,
      humanEscapes: humanEscapeCounts,
      forcedReady,
      gateOrder: gateOrderResult.gateOrder,
      gate2CleanPct: reviewHeadline.gate2Clean.pct,
      workingMinutes,
      pausedOrOfflineMinutes,
      humanWaitMinutes,
      workerSteps,
      totalQuota429s,
      tokens: tokensKpi,
      unresolvedCiFailures,
    },
    byModelFamily,
    byModelPairing,
    byArea,
    gateCycleTimes,
    stepTimes: stepTimeResult.steps,
    // Event rows that had no usable time and are in none of the time figures.
    skippedEvents: stepTimeResult.skippedEvents,
    activityWindowMinutes: stepTimeResult.activityWindowMinutes,
    bounceOrigins,
    pitfallCandidates: sortedCandidates,
    humanEscapes: sortedEscapes,
    humanEscapeNote,
    forcedReadyEvents,
    gateOrderViolations: gateOrderResult.gateOrderViolations,
    ciFailures: sortedCi,
    latencySummary,
    latencyBottlenecks: sortedBottlenecks,
  };
}

export function readCoordinatorConfigSync(repoRoot) {
  const merged = {};
  for (const name of ['coordinator.json', 'coordinator.local.json']) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(repoRoot, '.agents', 'coordinator', name), 'utf-8')
      );
      if (parsed && typeof parsed === 'object') Object.assign(merged, parsed);
    } catch {
      // missing or unreadable config layer
    }
  }
  return merged;
}

// Everything the Scorecard reads for one repository, in one place, so the board API and
// `coord_cli.py scorecard` produce the same numbers.
export function buildRepoScorecard({
  repoRoot = '',
  repoSlug = '',
  records = [],
  window = 'all',
  promotedKeys = [],
  operatorActions = null,
  settleSeconds = 300,
  catalogModels = [],
  pitfallsPath = '',
  scopedGateBlindSpots = [],
  daemonTokens = null,
} = {}) {
  let pitfallsText = null;
  let scopedGates = null;
  let transitions = [];
  let gateReceipts = [];
  let humanEscapes = [];
  let ciFailures = [];
  let boardMsgs = [];
  let activityWindowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES;
  let gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS;
  let resolvedActions = operatorActions;
  if (repoRoot) {
    if (resolvedActions === null) {
      resolvedActions = loadOperatorState(repoRoot).scorecardActions || {};
    }
    const cfg = readCoordinatorConfigSync(repoRoot);
    // A gap longer than this between two signs of activity counts as paused or offline.
    activityWindowMinutes = cfg.activity_window_minutes;
    // A gate receipt counts as activity for no longer than one gate command may run.
    gateTimeoutSeconds = cfg.gate_timeout_seconds;
    scopedGates = cfg.scoped_gates && typeof cfg.scoped_gates === 'object' ? cfg.scoped_gates : null;
    const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
    const filePath =
      pitfallsPath || envPitfalls || join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');
    try {
      pitfallsText = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
    } catch {
      pitfallsText = null;
    }
    const archive = parseArchiveRecords(repoRoot);
    const archivedTransitions = (archive?.transitions || []).filter(Boolean);
    transitions = [...archivedTransitions, ...parseTransitionRecords(repoRoot)];
    // Board messages kept in the project's own runtime folder: the archived ones and the
    // local board file. A native swarm's board lives outside the project and is not read
    // here, so the board page and the CLI give the same figures.
    boardMsgs = [
      ...(archive?.boardMsgs || []),
      ...parseBoardJsonlFile(join(repoRoot, '.agents', 'coordinator', 'runtime', 'board.jsonl')),
    ];
    gateReceipts = parseGateReceipts(repoRoot);
    humanEscapes = readHumanEscapes(repoRoot, repoSlug);
    ciFailures = readCiFailures(repoRoot, repoSlug);
  }
  const resolvedDaemonTokens =
    daemonTokens !== null
      ? daemonTokens
      : repoRoot
      ? readLedgerDaemonTokens(repoRoot, repoSlug)
      : null;
  return computeScorecard(records, {
    repoSlug,
    promotedKeys,
    operatorActions: resolvedActions || {},
    window,
    humanEscapes,
    escapesSwept: repoRoot
      ? escapesWereSwept(repoRoot, repoSlug, humanEscapes, { transitions, records })
      : true,
    ciFailures,
    settleSeconds,
    catalogModels,
    transitions,
    pitfallsText,
    scopedGates,
    gateReceipts,
    scopedGateBlindSpots,
    boardMsgs,
    activityWindowMinutes,
    gateTimeoutSeconds,
    daemonTokens: resolvedDaemonTokens,
  });
}
