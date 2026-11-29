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

// Review rounds and gate clean rates. Both are read from the transition records: a round
// is one verdict on record, and a gate's clean rate counts only tickets that reached the
// gate and left it.

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeReviewFacts, computeScorecard } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString().replace('.000Z', 'Z');

let seqCounter = 0;
// One ticket's events: [[event, minutes after T0, extra fields], ...].
function timeline(issue, rows) {
  return rows.map(([event, minutes, extra = {}]) => ({
    seq: ++seqCounter,
    ts: at(minutes),
    issue,
    pr: issue + 1000,
    event,
    ...extra,
  }));
}

function factsOf(result, issue) {
  const row = result.tickets.find((t) => t.issue === issue);
  assert.ok(row, `ticket #${issue} is missing from the result`);
  return row;
}

function row(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate: 6,
    merged: true,
    devModel: 'claude-sonnet-4-6',
    devFamily: 'Claude',
    advModel: 'gemini-2.5-pro',
    advFamily: 'Gemini Pro',
    updatedAtMs: T0 + issue * 1000,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Review rounds
// ---------------------------------------------------------------------------

test('an adversarial round is one verdict on record: a change request or a clean pass', () => {
  const res = computeReviewFacts({
    transitions: [
      ...timeline(1, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_REVIEW_CLEAN', 10],
        ['TAKEOVER', 12],
      ]),
      ...timeline(2, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_CHANGES_NEEDED', 10],
        ['REREVIEW_NEEDED', 20],
        ['ADV_CHANGES_NEEDED', 25],
        ['REREVIEW_NEEDED', 30],
        ['ADV_REVIEW_CLEAN', 35],
        ['TAKEOVER', 37],
        ['BOUNCE', 100],
        ['BOUNCE_FIXED', 110],
        ['ADV_REVIEW_CLEAN', 115],
      ]),
      // No verdict yet.
      ...timeline(3, [['DRAFT_PR_OPEN', 0]]),
    ],
  });
  assert.equal(factsOf(res, 1).advRounds, 1);
  assert.equal(factsOf(res, 2).advRounds, 4, 'two change requests, a clean pass and the re-review of the bounce fix');
  assert.equal(factsOf(res, 3).advRounds, 0);
});

test('a clean pass recorded twice in a row is one round, whatever sits between', () => {
  const res = computeReviewFacts({
    transitions: timeline(4, [
      ['DRAFT_PR_OPEN', 0],
      ['ADV_REVIEW_CLEAN', 10],
      ['ADV_REVIEW_CLEAN', 11],
      ['LOOP_RESOLVED', 12],
      ['ADV_REVIEW_CLEAN', 13],
      ['TAKEOVER', 15],
    ]),
  });
  assert.equal(factsOf(res, 4).advRounds, 1);
});

test('a round number on a change request is used when it is higher than the count', () => {
  const res = computeReviewFacts({
    transitions: [
      // The first two rounds were never recorded; the third says it is round 3.
      ...timeline(5, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_CHANGES_NEEDED', 30, { round: 3 }],
        ['ADV_REVIEW_CLEAN', 40],
      ]),
      // A number lower than the count changes nothing, and text is not a number.
      ...timeline(6, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_CHANGES_NEEDED', 10, { round: 1 }],
        ['ADV_CHANGES_NEEDED', 20, { round: 'two', reason: 'Round 9' }],
        ['ADV_REVIEW_CLEAN', 30],
      ]),
    ],
  });
  assert.equal(factsOf(res, 5).advRounds, 4, 'round 3 plus the clean pass after it');
  assert.equal(factsOf(res, 6).advRounds, 3, 'a round number in the reason text is not read');
});

test('test review rounds are counted the same way', () => {
  const res = computeReviewFacts({
    transitions: [
      ...timeline(7, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
        ['TESTS_APPROVED', 14],
      ]),
      ...timeline(8, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
        ['tests_changes_needed', 14],
        ['RED_TESTS_READY', 20],
        ['TESTS_CHANGES_NEEDED', 24, { round: 2 }],
        ['TESTS_APPROVED', 30],
        ['TESTS_APPROVED', 31],
      ]),
      ...timeline(9, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
      ]),
    ],
  });
  assert.equal(factsOf(res, 7).testRounds, 1);
  assert.equal(factsOf(res, 8).testRounds, 3, 'event names are compared in upper case');
  assert.equal(factsOf(res, 9).testRounds, 0);
});

// ---------------------------------------------------------------------------
// Which tickets a gate's clean rate counts
// ---------------------------------------------------------------------------

test('Gate 2: only tickets that reached the gate and left it are counted', () => {
  const res = computeReviewFacts({
    transitions: [
      ...timeline(10, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
        ['TESTS_APPROVED', 14],
      ]),
      ...timeline(11, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
        ['TESTS_CHANGES_NEEDED', 14],
        ['TESTS_APPROVED', 30],
      ]),
      // Still in the gate.
      ...timeline(12, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 10],
        ['TESTS_CHANGES_NEEDED', 14],
      ]),
      // The record starts at the pull request: the gate was never reached on record.
      ...timeline(13, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_REVIEW_CLEAN', 10],
      ]),
      // Left without an approval event: a later-gate event shows it moved on.
      ...timeline(14, [
        ['PLAN_APPROVED', 0],
        ['TESTS_CHANGES_NEEDED', 10],
        ['LOOP_RESOLVED', 20],
        ['DRAFT_PR_OPEN', 40],
      ]),
    ],
  });
  assert.deepEqual(factsOf(res, 10).gate2, { reached: true, left: true, clean: true });
  assert.deepEqual(factsOf(res, 11).gate2, { reached: true, left: true, clean: false });
  assert.deepEqual(factsOf(res, 12).gate2, { reached: true, left: false, clean: false });
  assert.deepEqual(factsOf(res, 13).gate2, { reached: false, left: false, clean: false });
  assert.deepEqual(factsOf(res, 14).gate2, { reached: true, left: true, clean: false });
});

test('Gate 4: reached at the pull request or first verdict, left at the hand-over or merge', () => {
  const res = computeReviewFacts({
    transitions: [
      ...timeline(20, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_REVIEW_CLEAN', 10],
        ['TAKEOVER', 12],
      ]),
      ...timeline(21, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_CHANGES_NEEDED', 10],
        ['ADV_REVIEW_CLEAN', 20],
        ['MERGED', 30],
      ]),
      // Clean on the first pass, bounced after the hand-over, and the fix needed a
      // second look: the gate was still left clean, and the ticket bounced.
      ...timeline(22, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_REVIEW_CLEAN', 10],
        ['TAKEOVER', 12],
        ['BOUNCE', 60],
        ['BOUNCE_FIXED', 70],
        ['ADV_CHANGES_NEEDED', 75],
        ['ADV_REVIEW_CLEAN', 85],
        ['TAKEOVER', 87],
      ]),
      // Still in review.
      ...timeline(23, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_CHANGES_NEEDED', 10],
      ]),
      // Never reached the gate.
      ...timeline(24, [
        ['PLAN_APPROVED', 0],
        ['TESTS_APPROVED', 10],
      ]),
      // A bot pull request: merged with no adversarial review on record.
      ...timeline(25, [
        ['BOT_PR_APPROVED', 0],
        ['MERGED', 10],
      ]),
      // Reviewed before a pull request existed, then handed over.
      ...timeline(26, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOCAL_PRE_PR_READY', 5],
      ]),
    ],
  });
  assert.deepEqual(factsOf(res, 20).gate4, { reached: true, left: true, clean: true, bounced: false });
  assert.deepEqual(factsOf(res, 21).gate4, { reached: true, left: true, clean: false, bounced: false });
  assert.deepEqual(factsOf(res, 22).gate4, { reached: true, left: true, clean: true, bounced: true });
  assert.deepEqual(factsOf(res, 23).gate4, { reached: true, left: false, clean: false, bounced: false });
  assert.deepEqual(factsOf(res, 24).gate4, { reached: false, left: false, clean: false, bounced: false });
  assert.deepEqual(factsOf(res, 25).gate4, { reached: false, left: false, clean: false, bounced: false });
  assert.deepEqual(factsOf(res, 26).gate4, { reached: true, left: true, clean: true, bounced: false });
});

test('a fast-track ticket is marked, so the clean rates can leave it out', () => {
  const res = computeReviewFacts({
    transitions: [
      ...timeline(30, [
        ['FAST_TRACK_APPROVED', 0],
        ['DRAFT_PR_OPEN', 20],
        ['ADV_REVIEW_CLEAN', 30],
        ['TAKEOVER', 32],
      ]),
      ...timeline(31, [['PLAN_APPROVED', 0]]),
    ],
  });
  assert.equal(factsOf(res, 30).fastTrack, true);
  assert.equal(factsOf(res, 31).fastTrack, false);
  assert.deepEqual(computeReviewFacts({}).tickets, []);
});

// ---------------------------------------------------------------------------
// The Scorecard
// ---------------------------------------------------------------------------

// Seven tickets: two through both gates (one clean, one not), one still in Gate 2, one
// fast-track, one whose record starts at the pull request, one still in review, and one
// with no events at all.
function sevenTickets() {
  const transitions = [
    ...timeline(101, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
      ['TESTS_APPROVED', 14],
      ['DRAFT_PR_OPEN', 44],
      ['ADV_REVIEW_CLEAN', 54],
      ['TAKEOVER', 56],
      ['MERGED', 100],
    ]),
    ...timeline(102, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
      ['TESTS_CHANGES_NEEDED', 14],
      ['RED_TESTS_READY', 20],
      ['TESTS_APPROVED', 24],
      ['DRAFT_PR_OPEN', 44],
      ['ADV_CHANGES_NEEDED', 54],
      ['REREVIEW_NEEDED', 60],
      ['ADV_REVIEW_CLEAN', 66],
      ['TAKEOVER', 68],
      ['BOUNCE', 100],
      ['BOUNCE_FIXED', 110],
      ['ADV_REVIEW_CLEAN', 115],
      ['TAKEOVER', 117],
      ['MERGED', 150],
    ]),
    ...timeline(103, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
    ]),
    ...timeline(104, [
      ['FAST_TRACK_APPROVED', 0],
      ['DRAFT_PR_OPEN', 20],
      ['ADV_CHANGES_NEEDED', 30],
      ['ADV_REVIEW_CLEAN', 40],
      ['TAKEOVER', 42],
      ['MERGED', 50],
    ]),
    ...timeline(105, [
      ['DRAFT_PR_OPEN', 0],
      ['ADV_REVIEW_CLEAN', 10],
      ['ADV_REVIEW_CLEAN', 11],
      ['TAKEOVER', 12],
      ['MERGED', 30],
    ]),
    ...timeline(106, [
      ['DRAFT_PR_OPEN', 0],
      ['ADV_CHANGES_NEEDED', 10, { round: 4 }],
    ]),
  ];
  const records = [
    row(101),
    row(102),
    row(103, { gate: 2, merged: false }),
    row(104, { fastTrack: true }),
    row(105, { devModel: 'gemini-2.5-pro', devFamily: 'Gemini Pro', advModel: 'claude-opus-4-6', advFamily: 'Claude', area: 'area:web' }),
    row(106, { gate: 4, merged: false, devModel: 'gemini-2.5-pro', devFamily: 'Gemini Pro', advModel: 'claude-opus-4-6', advFamily: 'Claude', area: 'area:web' }),
    row(107, { gate: 1, merged: false }),
  ].map((r) => ({
    ...r,
    // What the board counted on its own. With transition records these are not read.
    testRounds: 9,
    advRounds: 9,
    bounceCycles: 9,
    bounceOrigins: ['CODE_BUG'],
    humanEscape: true,
  }));
  return { records, transitions };
}

test('Scorecard clean rates count tickets that reached and left the gate, with the sample size', () => {
  const { records, transitions } = sevenTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  // Gate 2: #101 clean, #102 not. #103 has not left, #104 is fast-track, #105 and #106
  // never reached it on record, #107 has no events.
  assert.deepEqual(sc.kpis.gate2Clean, { pct: 50, clean: 1, n: 2 });
  // Gate 4: #101 and #105 clean, #102 not. #106 has not left, #104 is fast-track.
  assert.deepEqual(sc.kpis.gate4Clean, { pct: 67, clean: 2, n: 3 });
  // Of those three, #102 bounced after the hand-over.
  assert.deepEqual(sc.kpis.bounced, { pct: 33, bounced: 1, n: 3 });
  assert.equal(sc.kpis.reviewSource, 'records');
  // The older flat fields carry the same figures.
  assert.equal(sc.kpis.gate2CleanPct, 50);
  assert.equal(sc.kpis.cleanPassRatePct, 67);
  assert.equal(sc.kpis.cleanFirstPassPct, 67);
  assert.equal(sc.kpis.bounceRatePct, 33);
});

test('Scorecard review rounds are a median with a p90 and a sample size, from the records', () => {
  const { records, transitions } = sevenTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  // Adversarial rounds: #101 1, #102 3, #105 1, #106 4. Fast-track #104 is left out.
  assert.deepEqual(sc.kpis.advRounds, { median: 2, p90: 3.7, n: 4 });
  // Test review rounds: #101 1, #102 2.
  assert.deepEqual(sc.kpis.testRounds, { median: 1.5, p90: 1.9, n: 2 });
});

test('the per-family, per-area and per-pairing tables use the same counts', () => {
  const { records, transitions } = sevenTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  const claude = sc.byModelFamily.find((f) => f.family === 'Claude');
  // Claude built #101, #102, #103, #104 (fast-track) and #107.
  assert.equal(claude.tickets, 5);
  assert.deepEqual([claude.gate2CleanPct, claude.gate2N], [50, 2]);
  assert.deepEqual([claude.gate4CleanPct, claude.gate4N], [50, 2]);
  assert.deepEqual(claude.advRounds, { median: 2, p90: 2.8, n: 2 });
  const gemini = sc.byModelFamily.find((f) => f.family === 'Gemini Pro');
  // Gemini built #105 and #106. Neither reached Gate 2 on record.
  assert.deepEqual([gemini.gate2CleanPct, gemini.gate2N], [null, 0]);
  assert.deepEqual([gemini.gate4CleanPct, gemini.gate4N], [100, 1]);
  assert.deepEqual(gemini.advRounds, { median: 2.5, p90: 3.7, n: 2 });

  const api = sc.byArea.find((a) => a.area === 'area:api');
  assert.deepEqual([api.cleanPassPct, api.bouncePct, api.cleanN], [50, 50, 2]);
  const web = sc.byArea.find((a) => a.area === 'area:web');
  assert.deepEqual([web.cleanPassPct, web.bouncePct, web.cleanN], [100, 0, 1]);

  const pair = sc.byModelPairing.find((p) => p.pairKey === 'Claude → Gemini');
  assert.deepEqual([pair.cleanPassPct, pair.bouncePct, pair.cleanN], [50, 50, 2]);
  assert.deepEqual(pair.advRounds, { median: 2, p90: 2.8, n: 2 });
});

function walkKeys(value, visit, trail = '') {
  if (Array.isArray(value)) value.forEach((v, i) => walkKeys(v, visit, `${trail}[${i}]`));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      visit(k, v, `${trail}.${k}`);
      walkKeys(v, visit, `${trail}.${k}`);
    }
  }
}

test('no figure in the Scorecard answer is an average any more', () => {
  const { records, transitions } = sevenTickets();
  // Enough multi-round tickets in one area to raise the review-churn finding as well.
  const churnRows = [201, 202, 203].map((i) => row(i, { area: 'area:billing' }));
  const churnEvents = [201, 202, 203].flatMap((i) =>
    timeline(i, [
      ['DRAFT_PR_OPEN', 0],
      ['ADV_CHANGES_NEEDED', 10],
      ['ADV_CHANGES_NEEDED', 20],
      ['ADV_REVIEW_CLEAN', 30],
      ['TAKEOVER', 32],
      ['MERGED', 40],
    ])
  );
  const sc = computeScorecard([...records, ...churnRows], {
    repoSlug: SLUG,
    transitions: [...transitions, ...churnEvents],
  });
  const churn = sc.latencyBottlenecks.find((b) => b.kind === 'MULTI_ROUND_GATE4_CHURN');
  assert.ok(churn, 'expected the review-churn finding for area:billing');
  assert.equal(churn.area, 'area:billing');
  assert.deepEqual(churn.advRounds, { median: 3, p90: 3, n: 3 });
  assert.match(churn.title, /median 3 Gate 4 adversarial rounds \(p90 3, n=3\)/);
  const bad = [];
  walkKeys(sc, (key, value, trail) => {
    if (/avg|average|mean/i.test(key)) bad.push(trail);
    if (typeof value === 'string' && /\baverag|\bavg\b/i.test(value)) bad.push(`${trail}: ${value}`);
  });
  assert.deepEqual(bad, []);
});

test('the review-churn action sends the median, the p90 and the sample size', async () => {
  const sent = [];
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-review-facts-'));
  try {
    const res = await board.executeOperatorAction(
      {
        conversationId: '11111111-2222-3333-4444-555555555555',
        repoDir,
        action: 'distill_latency_churn',
        key: 'latency:gate4_churn:area:billing',
        area: 'area:billing',
        topOrigin: 'CODE_BUG',
        advRounds: { median: 3, p90: 4, n: 6 },
        issues: [201, 202],
      },
      {
        snap: {
          swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
          repo: { repoRoot: repoDir, ghCli: 'gh', slug: SLUG },
          tickets: [],
          daemons: [],
          workers: [],
        },
        sendToConversation: async (_cid, msg) => sent.push(String(msg)),
      }
    );
    assert.equal(res.ok, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /takes a median of 3 Gate 4 adversarial rounds \(p90 4, n=6\)/);
    assert.doesNotMatch(sent[0], /averag/i);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('with no sample a rate is unknown, not 100% or 0%', () => {
  const sc = computeScorecard([row(1, { gate: 1, merged: false })], {
    repoSlug: SLUG,
    transitions: timeline(1, [['PLAN_APPROVED', 0]]),
  });
  assert.deepEqual(sc.kpis.gate2Clean, { pct: null, clean: 0, n: 0 });
  assert.deepEqual(sc.kpis.gate4Clean, { pct: null, clean: 0, n: 0 });
  assert.deepEqual(sc.kpis.bounced, { pct: null, bounced: 0, n: 0 });
  assert.equal(sc.kpis.cleanPassRatePct, null);
  assert.equal(sc.kpis.gate2CleanPct, null);
  assert.equal(sc.kpis.bounceRatePct, null);
  assert.deepEqual(sc.kpis.advRounds, { median: 0, p90: 0, n: 0 });
});

test('the last-20 window counts only the tickets in the window', () => {
  const { records, transitions } = sevenTickets();
  const newer = Array.from({ length: 20 }, (_, i) =>
    row(300 + i, { gate: 3, merged: false, updatedAtMs: T0 + 3_600_000 + i })
  );
  const sc = computeScorecard([...records, ...newer], { repoSlug: SLUG, transitions, window: 'last20' });
  assert.equal(sc.kpis.gate4Clean.n, 0);
  assert.equal(sc.kpis.advRounds.n, 0);
});

test('a project with no transition records at all keeps its figures, read from the history rows', () => {
  const records = [
    row(1, { testRounds: 0, advRounds: 1, bounceCycles: 0, bounceOrigins: [] }),
    row(2, { testRounds: 1, advRounds: 3, bounceCycles: 1, bounceOrigins: ['CODE_BUG'] }),
    row(3, { testRounds: 0, advRounds: 2, bounceCycles: 0, bounceOrigins: [] }),
    row(4, { gate: 2, merged: false, testRounds: 0 }),
  ];
  const sc = computeScorecard(records, { repoSlug: SLUG });
  assert.equal(sc.kpis.reviewSource, 'history rows');
  assert.deepEqual(sc.kpis.gate2Clean, { pct: 75, clean: 3, n: 4 });
  assert.deepEqual(sc.kpis.gate4Clean, { pct: 33, clean: 1, n: 3 });
  assert.deepEqual(sc.kpis.advRounds, { median: 2, p90: 2.8, n: 3 });
  const claude = sc.byModelFamily.find((f) => f.family === 'Claude');
  assert.deepEqual(claude.advRounds, { median: 2, p90: 2.8, n: 3 });
});

// ---------------------------------------------------------------------------
// What counts as a finding
// ---------------------------------------------------------------------------

test('a finding is the reason with its round label taken off; a label alone is no finding', () => {
  const { findingText } = board;
  for (const label of [
    '',
    'Round 1',
    'Round 1/2',
    'r2',
    'Round 2 (also WEAK_TESTS)',
    'BOT_BLOCKER',
    'CONFLICTING_WITH_MAIN',
    'FAILING_CI',
    'HUMAN_CHANGES_REQUESTED',
    'CODE_BUG',
    'Round 3 delta',
    'PR #572 Round 1 CHANGES_REQUESTED',
    // One distinctive word is not enough to name a finding.
    'Round 1: naming',
    // A pointer to where the findings are is not a finding.
    '5 review threads (173105-173109)',
    '4 bot review comments on PR #441',
    'Missing tests',
    null,
    undefined,
    42,
  ]) {
    assert.equal(findingText(label), '', JSON.stringify(label));
  }
  const cases = [
    ['Round 1: B1 staging parent walk chmods ancestors', 'B1 staging parent walk chmods ancestors'],
    ['r2: TrialViewerPage still flags legacy studies as imported', 'TrialViewerPage still flags legacy studies as imported'],
    [
      'PR #572 Round 1 CHANGES_REQUESTED: check owner permission on all target docs',
      'check owner permission on all target docs',
    ],
    [
      'Round 1/2 (126-r2 @90d7ed0): AC1 strict-types untested; coverage order branch untested',
      'AC1 strict-types untested; coverage order branch untested',
    ],
    ['Round 2 delta: B1 fix incomplete for the serverless header', 'B1 fix incomplete for the serverless header'],
    ['Round 1 local pre-PR: B1 control plane trusts the caller', 'B1 control plane trusts the caller'],
    ['Check negative clock skew.', 'Check negative clock skew.'],
    // A colon inside a real sentence cuts nothing off.
    ['Retry queue: the mock ignores the idempotency header', 'Retry queue: the mock ignores the idempotency header'],
  ];
  for (const [reason, finding] of cases) assert.equal(findingText(reason), finding, reason);
});

test('distinctive words are words of four letters or more that are not common or label words', () => {
  const { distinctiveWords } = board;
  assert.deepEqual(
    [...distinctiveWords('Round 2: the retry QUEUE mock ignores the idempotency header (also WEAK_TESTS) in PR #12')].sort(),
    ['header', 'idempotency', 'ignores', 'mock', 'queue', 'retry']
  );
  assert.deepEqual([...distinctiveWords('BOT_BLOCKER')], []);
  assert.deepEqual([...distinctiveWords('')], []);
});

// ---------------------------------------------------------------------------
// The Gate 2 pattern card
// ---------------------------------------------------------------------------

// A ticket that went through test review: `changes` is the list of extra fields of each
// TESTS_CHANGES_NEEDED row it got before the approval.
function throughGate2(issue, changes = [], approved = true) {
  const rows = [
    ['PLAN_APPROVED', 0],
    ['RED_TESTS_READY', 10],
  ];
  changes.forEach((extra, i) => {
    rows.push(['TESTS_CHANGES_NEEDED', 14 + i * 10, extra]);
    rows.push(['RED_TESTS_READY', 20 + i * 10]);
  });
  if (approved) rows.push(['TESTS_APPROVED', 24 + changes.length * 10]);
  return timeline(issue, rows).map((r) => ({ ...r, pr: null }));
}

function gate2Rows(issues, extra = {}) {
  return issues.map((i) => row(i, { area: 'area:server', gate: 3, merged: false, ...extra }));
}

test('Gate 2 card: under 60% clean across at least 4 tickets, built from the recorded findings', () => {
  const transitions = [
    ...throughGate2(21, [{ round: 1, test_category: 'MISSING_AC', origin: 'WEAK_TESTS', reason: 'AC3 has no failing test for the empty list.' }]),
    ...throughGate2(22, [
      { round: 1, test_category: 'MISSING_AC', reason: 'Round 1: AC2 pagination past the last page is not covered.' },
      { round: 2, test_category: 'WEAK_ASSERTION', reason: 'The retry assertion only checks the status code.' },
    ]),
    ...throughGate2(23, [{ round: 1, test_category: 'MISSING_AC', reason: 'AC3 has no failing test for the empty list.' }]),
    ...throughGate2(24),
    ...throughGate2(25),
    // Still in test review: not in the rate, and its change request is not on the card.
    ...throughGate2(26, [{ round: 1, test_category: 'RACE_CLOCK', reason: 'The cutoff test reads the wall clock.' }], false),
  ];
  const sc = computeScorecard(gate2Rows([21, 22, 23, 24, 25, 26]), { repoSlug: SLUG, transitions });
  assert.deepEqual(sc.kpis.gate2Clean, { pct: 40, clean: 2, n: 5 });
  const g2 = sc.gate2Churn;
  assert.equal(g2.detected, true);
  assert.deepEqual([g2.evaluated, g2.churned, g2.gate2CleanPct], [5, 3, 40]);
  assert.deepEqual(g2.issues, [21, 22, 23]);
  assert.equal(g2.changeRequests, 4);
  assert.equal(g2.rowsWithoutFinding, 0);
  // The test category comes from its own field; the cause in `origin` is not a category.
  assert.deepEqual(
    g2.origins.map((o) => [o.origin, o.count]),
    [
      ['MISSING_AC', 3],
      ['WEAK_ASSERTION', 1],
    ]
  );
  assert.equal(g2.topOrigin, 'MISSING_AC');
  assert.equal(g2.topOriginLabel, 'Acceptance criterion with no test');
  assert.equal(g2.topArea, 'area:server');
  // Findings, newest first, each once, with the round label taken off.
  assert.deepEqual(
    g2.reasons.map((r) => r.text).sort(),
    [
      'AC2 pagination past the last page is not covered.',
      'AC3 has no failing test for the empty list.',
      'The retry assertion only checks the status code.',
    ]
  );
  assert.equal(g2.recommendationKind, 'checklist');
  assert.match(g2.recommendation, /\[area:server\] Gate 2 checklist bullet/);
  const card = sc.operatorBrief.find((c) => c.id === 'gate2_churn');
  assert.ok(card, 'expected the Gate 2 card in the brief');
  assert.match(card.title, /Only 40% of tickets left Gate 2 test review with no change requested \(2 of 5\)/);
  assert.match(card.evidence, /3 of 5 tickets needed test changes/);
  assert.match(card.evidence, /AC3 has no failing test/);
});

test('Gate 2 card: older rows that keep the test category in `origin` still count by category', () => {
  const legacy = { origin: 'MOCK_DRIFT', reason: 'Round 1/2' };
  const transitions = [
    ...throughGate2(31, [legacy]),
    ...throughGate2(32, [legacy]),
    ...throughGate2(33, [legacy]),
    ...throughGate2(34),
  ];
  const g2 = computeScorecard(gate2Rows([31, 32, 33, 34]), { repoSlug: SLUG, transitions }).gate2Churn;
  assert.equal(g2.detected, true);
  assert.deepEqual([g2.evaluated, g2.churned, g2.gate2CleanPct], [4, 3, 25]);
  assert.equal(g2.topOrigin, 'MOCK_DRIFT');
  assert.equal(g2.rowsWithoutFinding, 3);
  assert.deepEqual(g2.reasons, [], '"Round 1/2" is a label, not a finding');
  // A named mechanical category is enough to point at a fast check.
  assert.equal(g2.recommendationKind, 'hygiene_check');
  assert.match(g2.recommendation, /fast test-file hygiene check/);
});

test('Gate 2 card: rows with no finding and no category are counted but offer no rule', () => {
  const transitions = [
    ...throughGate2(41, [{ reason: 'Round 1/2' }]),
    ...throughGate2(42, [{ reason: '' }, { reason: 'Round 2' }]),
    ...throughGate2(43, [{ reason: 'Round 1/2', origin: 'CODE_BUG' }]),
    ...throughGate2(44),
  ];
  const sc = computeScorecard(gate2Rows([41, 42, 43, 44]), { repoSlug: SLUG, transitions });
  const g2 = sc.gate2Churn;
  assert.equal(g2.detected, true);
  assert.deepEqual([g2.churned, g2.changeRequests, g2.rowsWithoutFinding], [3, 4, 4]);
  assert.deepEqual(g2.origins, []);
  assert.deepEqual(g2.reasons, []);
  assert.equal(g2.recommendationKind, 'none');
  assert.equal(g2.recommendation, '');
  const card = sc.operatorBrief.find((c) => c.id === 'gate2_churn');
  assert.ok(card);
  assert.match(card.evidence, /None of the 4 change requests on record names a finding/);
  assert.match(card.action, /one sentence naming the finding/);
  assert.doesNotMatch(`${card.title} ${card.evidence} ${card.action}`, /Round 1\/2|Round 2/);
});

test('Gate 2 card: 60% or better, or fewer than 4 tickets, raises nothing', () => {
  const change = { round: 1, test_category: 'MISSING_AC', reason: 'AC3 has no failing test for the empty list.' };
  const sixty = computeScorecard(gate2Rows([51, 52, 53, 54, 55]), {
    repoSlug: SLUG,
    transitions: [
      ...throughGate2(51, [change]),
      ...throughGate2(52, [change]),
      ...throughGate2(53),
      ...throughGate2(54),
      ...throughGate2(55),
    ],
  });
  assert.equal(sixty.kpis.gate2Clean.pct, 60);
  assert.equal(sixty.gate2Churn.detected, false);
  assert.equal(sixty.gate2Churn.recommendation, '');
  assert.equal(sixty.operatorBrief.find((c) => c.id === 'gate2_churn'), undefined);

  const few = computeScorecard(gate2Rows([61, 62, 63]), {
    repoSlug: SLUG,
    transitions: [...throughGate2(61, [change]), ...throughGate2(62, [change]), ...throughGate2(63, [change])],
  });
  assert.deepEqual(few.kpis.gate2Clean, { pct: 0, clean: 0, n: 3 });
  assert.equal(few.gate2Churn.detected, false);
});

test('the page shows the Gate 2 rate with its sample, and nothing when there is no sample', () => {
  const change = { round: 1, test_category: 'MISSING_AC', reason: 'AC3 has no failing test for the empty list.' };
  const transitions = [
    ...throughGate2(71, [change]),
    ...throughGate2(72, [change]),
    ...throughGate2(73, [change]),
    ...throughGate2(74),
  ];
  const html = renderScorecardHtml(
    computeScorecard(gate2Rows([71, 72, 73, 74]), { repoSlug: SLUG, transitions })
  );
  assert.match(html, /Gate 2 clean 25% \(1 of 4\)/);
  assert.match(html, /Acceptance criterion with no test/);

  const none = renderScorecardHtml(
    computeScorecard(gate2Rows([75]), { repoSlug: SLUG, transitions: timeline(75, [['PLAN_APPROVED', 0]]) })
  );
  assert.doesNotMatch(none, /Gate 2 clean \d|Gate 2 clean null/);
});

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

test('the page shows each clean rate with its sample and review rounds as median, p90 and n', () => {
  const { records, transitions } = sevenTickets();
  const html = renderScorecardHtml(computeScorecard(records, { repoSlug: SLUG, transitions }));
  // Gate 4 first-pass tile: 67%, 2 of 3.
  assert.match(html, />67%<[\s\S]{0,300}2 of 3 tickets that left Gate 4/);
  assert.match(html, /Bounced after hand-over: 33% \(1 of 3\)/);
  assert.match(html, /Gate 2 clean: 50% \(1 of 2\)/);
  // Rounds in the family and pairing tables.
  assert.match(html, /2 <span[^>]*>\(p90 2\.8, n=2\)<\/span>/);
  // The definition of a round is given where the column is explained.
  assert.match(html, /one verdict on record/);
  assert.match(html, /clean pass recorded twice in a row counts once/i);
  assert.doesNotMatch(html, /\bavg\b|averag/i);
});

test('the page shows a dash for a rate with no sample', () => {
  const html = renderScorecardHtml(
    computeScorecard([row(1, { gate: 1, merged: false })], {
      repoSlug: SLUG,
      transitions: timeline(1, [['PLAN_APPROVED', 0]]),
    })
  );
  const tile = /1st-Pass Clean Rate<\/div>([\s\S]*?)<div class="kpi-card"/.exec(html);
  assert.ok(tile, 'expected the clean rate tile');
  assert.match(tile[1], /—/);
  assert.doesNotMatch(tile[1], /\d%/);
  assert.doesNotMatch(html, /null|undefined|NaN/);
});

test('the page source holds no average at all', () => {
  const appJs = readBoardUiSource(BOARD_DIR);
  assert.deepEqual(
    [...appJs.matchAll(/\w*avg\w*/gi)].map((m) => m[0]),
    []
  );
  assert.deepEqual(
    [...appJs.matchAll(/[^\n]*\baverages?\b[^\n]*/gi)].map((m) => m[0].trim().slice(0, 100)),
    []
  );
});
