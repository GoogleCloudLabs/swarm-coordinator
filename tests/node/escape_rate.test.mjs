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

// The human review escape rate. It counts pull requests whose captured review is
// classified as an escape, out of the merged pull requests in the window. Follow-ups and
// reviews that were not escapes are counted on their own, and rows that an older version
// wrote with no classification stay out of the rate until they are classified.

import './_isolate.mjs';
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
const demo = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeScorecard, buildRepoScorecard } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');

// A merged history row. Its pull request number is the issue number plus 1000 unless given.
function mergedRow(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate: 6,
    merged: true,
    advRounds: 1,
    updatedAtMs: T0 + issue * 1000,
    ...extra,
  };
}

function escapeRow(pr, classification, extra = {}) {
  const row = {
    ts: '2026-11-03T12:00:00Z',
    repo_slug: SLUG,
    pr,
    issue: pr - 1000,
    title: `Ticket ${pr - 1000}`,
    area: 'area:api',
    human_reviewers: ['reviewer1'],
    reviewer_comments: [{ author: 'reviewer1', path: 'src/api.py', line: 3, body: 'Handle the empty list.' }],
    distilled: false,
    ...extra,
  };
  if (classification) {
    row.classification = classification;
    row.rule = `rule for ${classification}`;
    row.classifier = 1;
  }
  return row;
}

const ALL_KINDS = [
  escapeRow(1001, 'escape'),
  escapeRow(1002, 'escape'),
  // A second row for the same pull request is still one pull request.
  escapeRow(1002, 'escape', { ts: '2026-11-03T13:00:00Z' }),
  escapeRow(1003, 'follow_up'),
  escapeRow(1004, 'not_escape'),
  escapeRow(1005, 'not_escape'),
  // Written by an older version: no classification at all.
  escapeRow(1006, ''),
  // A value this version does not know is treated the same way.
  escapeRow(1007, 'maybe'),
];

test('the escape rate counts classified escapes out of merged pull requests', () => {
  const records = [
    ...Array.from({ length: 8 }, (_, i) => mergedRow(i + 1)),
    // Two tickets closed by one pull request: one merged pull request.
    mergedRow(9, { prNumber: 1001 }),
    // A merged row with no pull request number counts as one.
    mergedRow(10, { prNumber: undefined }),
    mergedRow(11, { prNumber: 0 }),
    // Not merged: not in the count.
    { key: `${SLUG}#12`, repoSlug: SLUG, issue: 12, prNumber: 1012, gate: 4, updatedAtMs: T0 },
  ];
  const classifiedOnly = ALL_KINDS.filter((e) =>
    ['escape', 'follow_up', 'not_escape'].includes(e.classification)
  );
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: classifiedOnly });
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 2,
    escapesNotMerged: 0,
    followUps: 1,
    notEscapes: 2,
    unclassified: 0,
    mergedPrs: 10,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 2 },
    ratePct: 20,
    rateReason: '',
  });
  assert.equal(sc.kpis.humanEscapeRatePct, 20);

  // With the two unclassified rows the counts are the same, but there is no rate.
  const mixed = computeScorecard(records, { repoSlug: SLUG, humanEscapes: ALL_KINDS });
  assert.deepEqual(mixed.kpis.humanEscapes, {
    escapes: 2,
    escapesNotMerged: 0,
    followUps: 1,
    notEscapes: 2,
    unclassified: 2,
    mergedPrs: 10,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 2 },
    ratePct: null,
    rateReason:
      '2 escape records have not been re-checked, so there is no rate yet. Run "coord_cli.py escapes --reclassify".',
  });
  assert.equal(mixed.kpis.humanEscapeRatePct, null);
});

test('while any escape record is unclassified there is no rate, only the reason', () => {
  const records = Array.from({ length: 10 }, (_, i) => mergedRow(i + 1));
  const one = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1002, '')],
  });
  assert.equal(one.kpis.humanEscapes.ratePct, null);
  assert.equal(one.kpis.humanEscapeRatePct, null);
  assert.equal(
    one.kpis.humanEscapes.rateReason,
    '1 escape record has not been re-checked, so there is no rate yet. Run "coord_cli.py escapes --reclassify".'
  );
  // The counts are still given.
  assert.equal(one.kpis.humanEscapes.escapes, 1);
  assert.equal(one.kpis.humanEscapes.mergedPrs, 10);
  // Nothing in the answer reads the missing rate as zero.
  assert.doesNotMatch(JSON.stringify(one), /\b0%/);
  assert.doesNotMatch(JSON.stringify(one), /null%|NaN|undefined/);

  // Once every row is classified the number is back and the reason is gone.
  const done = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1002, 'not_escape')],
  });
  assert.equal(done.kpis.humanEscapes.ratePct, 10);
  assert.equal(done.kpis.humanEscapeRatePct, 10);
  assert.equal(done.kpis.humanEscapes.rateReason, '');

  // No escape records and no merged pull request: zero, with nothing to explain.
  const empty = computeScorecard(
    [{ key: `${SLUG}#1`, repoSlug: SLUG, issue: 1, gate: 2, updatedAtMs: T0 }],
    { repoSlug: SLUG }
  );
  assert.equal(empty.kpis.humanEscapes.ratePct, 0);
  assert.equal(empty.kpis.humanEscapeRatePct, 0);
  assert.equal(empty.kpis.humanEscapes.rateReason, '');
});

test('a field the board does not know on an escape record is harmless', () => {
  const records = Array.from({ length: 4 }, (_, i) => mergedRow(i + 1));
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, 'escape', { found_by: 'sweep', distilled: true, extra: { any: [1] } })],
  });
  assert.equal(sc.kpis.humanEscapeRatePct, 25);
  assert.equal(sc.humanEscapes[0].found_by, 'sweep');
  assert.equal(sc.humanEscapes[0].rec.verdict, 'done');
});

test('the escape rate no longer comes from the flag on history rows', () => {
  const records = [1, 2, 3, 4].map((i) => mergedRow(i, { humanEscape: true }));
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: [] });
  assert.equal(sc.kpis.humanEscapeRatePct, 0);
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 0,
    escapesNotMerged: 0,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 4,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 0 },
    ratePct: 0,
    rateReason: '',
  });
  assert.equal(sc.humanEscapeNote, '');
});

test('the escape rate is zero when no pull request is merged', () => {
  const records = [{ key: `${SLUG}#1`, repoSlug: SLUG, issue: 1, prNumber: 1001, gate: 4, updatedAtMs: T0 }];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, 'escape')],
  });
  assert.equal(sc.kpis.humanEscapes.mergedPrs, 0);
  assert.equal(sc.kpis.humanEscapes.escapes, 0);
  assert.equal(sc.kpis.humanEscapes.escapesNotMerged, 1);
  assert.equal(sc.kpis.humanEscapes.ratePct, 0);
  assert.equal(sc.kpis.humanEscapeRatePct, 0);
});

test('only escapes on merged pull requests are in the rate; the rest are reported apart', () => {
  const records = [
    mergedRow(1),
    mergedRow(2),
    // Open pull requests.
    { key: `${SLUG}#3`, repoSlug: SLUG, issue: 3, prNumber: 1003, gate: 5, updatedAtMs: T0 + 3 },
    { key: `${SLUG}#4`, repoSlug: SLUG, issue: 4, prNumber: 1004, gate: 4, updatedAtMs: T0 + 4 },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [
      escapeRow(1001, 'escape'),
      escapeRow(1003, 'escape'),
      escapeRow(1004, 'escape'),
      // A pull request the board history has never seen.
      escapeRow(1999, 'escape'),
    ],
  });
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 1,
    escapesNotMerged: 3,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 2,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 1 },
    ratePct: 50,
    rateReason: '',
  });
  // All four stay on the list: each is still a miss to learn from.
  assert.equal(sc.humanEscapes.length, 4);
});

// A MERGED event for a ticket, as the transition records hold it.
let mergedSeq = 0;
function mergedEvent(issue, pr, minute = 0) {
  return {
    seq: ++mergedSeq,
    ts: `2026-11-03T15:${String(minute).padStart(2, '0')}:00Z`,
    issue,
    pr,
    event: 'MERGED',
  };
}

test('merged pull requests are the distinct pull requests on the MERGED events on record', () => {
  const records = [
    // Three tickets closed by one pull request.
    mergedRow(1, { prNumber: undefined }),
    mergedRow(2, { prNumber: undefined }),
    mergedRow(3, { prNumber: 1500 }),
    // Merged through two pull requests: both count.
    mergedRow(4),
    // Merged with no pull request on record: the ticket counts as one.
    mergedRow(5, { prNumber: undefined }),
    // One MERGED event with no number and one with: only the numbered one counts.
    mergedRow(6),
    // Merged rows with no MERGED event at all: not in the rate, and reported.
    mergedRow(7, { prNumber: undefined }),
    mergedRow(9, { prNumber: 1909 }),
    // No MERGED event of its own, but its pull request is on record through ticket 1.
    mergedRow(8, { prNumber: 1500 }),
    // Not merged.
    { key: `${SLUG}#10`, repoSlug: SLUG, issue: 10, prNumber: 1010, gate: 4, updatedAtMs: T0 },
  ];
  const transitions = [
    mergedEvent(1, 1500),
    mergedEvent(2, 1500),
    mergedEvent(3, 1500),
    mergedEvent(4, 1003, 1),
    mergedEvent(4, 1004, 2),
    mergedEvent(5, null),
    mergedEvent(6, 0, 1),
    mergedEvent(6, 1006, 2),
    // A ticket with a MERGED event and no history row at all still counts, all-time.
    mergedEvent(20, 1020),
    // Lower-case event names count too.
    { seq: 500, ts: '2026-11-03T16:00:00Z', issue: 21, pr: 1021, event: 'merged' },
    // Other events add nothing.
    { seq: 501, ts: '2026-11-03T16:00:00Z', issue: 10, pr: 1010, event: 'TAKEOVER' },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [
      escapeRow(1500, 'escape', { issue: 2 }),
      escapeRow(1003, 'escape', { issue: 4 }),
      // Names no pull request; its ticket is the one merged with none on record.
      escapeRow(0, 'escape', { issue: 5 }),
      // Names a pull request that no MERGED event carries.
      escapeRow(1005, 'escape', { issue: 5 }),
      escapeRow(1909, 'escape', { issue: 9 }),
      // Names no pull request, and its ticket was merged through a numbered one.
      escapeRow(0, 'escape', { issue: 6 }),
      // An open pull request.
      escapeRow(1010, 'escape', { issue: 10 }),
    ],
  });
  // 1500, 1003, 1004, ticket 5, 1006, 1020, 1021.
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 3,
    escapesNotMerged: 4,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 7,
    mergedWithoutRecord: 2,
    byCause: { code: 0, process: 0, unset: 3 },
    ratePct: 43,
    rateReason: '',
  });
  assert.equal(sc.kpis.humanEscapeRatePct, 43);
  assert.match(
    sc.humanEscapeNote,
    /2 merged tickets have no merge event on record and are not in the rate/
  );
});

test('in the last-20 window only the MERGED events of the window tickets count', () => {
  // 25 merged tickets, each with its own MERGED event; ticket 30 has an event and no row.
  const records = Array.from({ length: 25 }, (_, i) => mergedRow(i + 1));
  const transitions = [
    ...Array.from({ length: 25 }, (_, i) => mergedEvent(i + 1, 1001 + i)),
    mergedEvent(30, 1030),
    // The newest ticket was merged through a second pull request as well.
    mergedEvent(25, 2025, 5),
  ];
  const escapes = [escapeRow(1001, 'escape'), escapeRow(1025, 'escape'), escapeRow(2025, 'escape', { issue: 25 })];
  const all = computeScorecard(records, { repoSlug: SLUG, transitions, humanEscapes: escapes });
  assert.equal(all.kpis.humanEscapes.mergedPrs, 27);
  assert.equal(all.kpis.humanEscapes.escapes, 3);
  const last20 = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: escapes,
    window: 'last20',
  });
  assert.deepEqual(last20.kpis.humanEscapes, {
    escapes: 2,
    escapesNotMerged: 0,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 21,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 2 },
    ratePct: 10,
    rateReason: '',
  });
});

test('in the last-20 window a MERGED event recorded under another ticket number counts by its pull request', () => {
  // 5 old tickets, then 20 newer history rows whose merges were recorded under the
  // pull request's own number, not under the row's ticket number.
  const old = Array.from({ length: 5 }, (_, i) => mergedRow(i + 1));
  const newer = Array.from({ length: 20 }, (_, i) =>
    mergedRow(9000 + i, { prNumber: 700 + i, updatedAtMs: T0 + 50_000_000 + i })
  );
  const transitions = [
    ...old.map((r) => mergedEvent(r.issue, r.prNumber)),
    ...newer.map((r) => mergedEvent(r.prNumber, r.prNumber)),
  ];
  const last20 = computeScorecard([...old, ...newer], {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(700, 'escape', { issue: 9000 }), escapeRow(1001, 'escape')],
    window: 'last20',
  });
  assert.deepEqual(last20.kpis.humanEscapes, {
    escapes: 1,
    escapesNotMerged: 0,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 20,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 1 },
    ratePct: 5,
    rateReason: '',
  });
});

test('with transition records but no MERGED event, merged rows are reported and the rate is zero', () => {
  const records = [mergedRow(1), mergedRow(2)];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions: [{ seq: 1, ts: '2026-11-03T15:00:00Z', issue: 3, event: 'PLAN_APPROVED' }],
    humanEscapes: [escapeRow(1001, 'escape')],
  });
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 0,
    escapesNotMerged: 1,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 0,
    mergedWithoutRecord: 2,
    byCause: { code: 0, process: 0, unset: 0 },
    ratePct: 0,
    rateReason: '',
  });
  const one = computeScorecard([mergedRow(1)], {
    repoSlug: SLUG,
    transitions: [{ seq: 1, ts: '2026-11-03T15:00:00Z', issue: 3, event: 'PLAN_APPROVED' }],
  });
  assert.match(
    one.humanEscapeNote,
    /^1 merged ticket has no merge event on record and is not in the rate/
  );
});

test('a project with no transition records at all keeps its rate, counted from the history rows', () => {
  const records = [
    mergedRow(1),
    mergedRow(2, { prNumber: 1001 }),
    mergedRow(3, { prNumber: undefined }),
    mergedRow(4),
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions: [],
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1003, 'escape')],
  });
  // pr 1001 (two tickets), ticket 3, pr 1004. Nothing is reported as missing a record:
  // there are no records to miss.
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 2,
    escapesNotMerged: 0,
    followUps: 0,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 3,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 2 },
    ratePct: 67,
    rateReason: '',
  });
  assert.equal(sc.humanEscapeNote, '');
});

test('the page says how many merged tickets have no merge event on record', () => {
  const records = Array.from({ length: 6 }, (_, i) => mergedRow(i + 1));
  const transitions = [mergedEvent(1, 1001), mergedEvent(2, 1002), mergedEvent(3, 1003)];
  const html = renderScorecardHtml(
    computeScorecard(records, {
      repoSlug: SLUG,
      transitions,
      humanEscapes: [escapeRow(1001, 'escape')],
    })
  );
  assert.match(html, />33%<[\s\S]{0,200}\(1 of 3 merged PRs\)/);
  assert.match(html, /3 merged tickets have no merge event on record and are not in the rate/);

  // With an unclassified row as well, both sentences are in the note.
  const both = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1004, '')],
  });
  assert.match(both.humanEscapeNote, /coord_cli\.py escapes --reclassify/);
  assert.match(both.humanEscapeNote, /3 merged tickets have no merge event on record/);
});

test('the escape rate can never pass 100%', () => {
  // One merged row with no pull request number, and two escape rows that name two
  // different pull requests for that ticket.
  const records = [mergedRow(1, { prNumber: undefined })];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [
      escapeRow(1001, 'escape'),
      escapeRow(2001, 'escape', { issue: 1 }),
      escapeRow(1777, 'escape'),
    ],
  });
  assert.equal(sc.kpis.humanEscapes.mergedPrs, 1);
  assert.equal(sc.kpis.humanEscapes.escapes, 1);
  assert.equal(sc.kpis.humanEscapes.escapesNotMerged, 1);
  assert.equal(sc.kpis.humanEscapes.ratePct, 100);
});

test('the rate rounds to a whole percent', () => {
  const records = Array.from({ length: 133 }, (_, i) => mergedRow(i + 1));
  const escapes = Array.from({ length: 12 }, (_, i) => escapeRow(1001 + i, 'escape'));
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes });
  assert.equal(sc.kpis.humanEscapes.ratePct, 9);
  assert.equal(sc.kpis.humanEscapes.escapes, 12);
  assert.equal(sc.kpis.humanEscapes.mergedPrs, 133);
});

test('rows with no classification stay out of the rate, and the Scorecard says so', () => {
  const records = Array.from({ length: 10 }, (_, i) => mergedRow(i + 1));
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, ''), escapeRow(1002, ''), escapeRow(1003, '')],
  });
  assert.equal(sc.kpis.humanEscapes.unclassified, 3);
  assert.equal(sc.kpis.humanEscapes.escapes, 0);
  assert.equal(sc.kpis.humanEscapeRatePct, null);
  assert.match(sc.humanEscapeNote, /3 captured reviews/);
  assert.match(sc.humanEscapeNote, /not counted/);
  assert.match(sc.humanEscapeNote, /coord_cli\.py escapes --reclassify/);

  const classified = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1002, 'follow_up')],
  });
  assert.equal(classified.humanEscapeNote, '');
});

test('the escape list keeps escapes and unclassified rows, and passes the classification through', () => {
  const records = Array.from({ length: 10 }, (_, i) => mergedRow(i + 1));
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: ALL_KINDS });
  const listed = sc.humanEscapes.map((e) => e.pr).sort();
  assert.deepEqual(listed, [1001, 1002, 1002, 1006, 1007]);
  const first = sc.humanEscapes.find((e) => e.pr === 1001);
  assert.equal(first.classification, 'escape');
  assert.equal(first.rule, 'rule for escape');
  assert.equal(first.classifier, 1);
  const old = sc.humanEscapes.find((e) => e.pr === 1006);
  assert.ok(!('classification' in old) || old.classification === undefined);
  for (const e of sc.humanEscapes) assert.ok(e.rec, 'every listed row keeps its verdict');
});

test('follow-ups and non-escapes do not mark their ticket as a human escape', () => {
  const records = [mergedRow(3), mergedRow(4), mergedRow(1)];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [
      escapeRow(1003, 'follow_up'),
      escapeRow(1004, 'not_escape'),
      escapeRow(1001, 'escape'),
    ],
  });
  // Only ticket 1 loses its clean pass.
  assert.equal(sc.kpis.cleanPassRatePct, 67);
  const area = sc.byArea.find((a) => a.area === 'area:api');
  assert.equal(area.humanEscapeCount, 1);
});

test('only escapes and unclassified rows ask to be turned into a guard', () => {
  const records = Array.from({ length: 6 }, (_, i) => mergedRow(i + 1));
  const quiet = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1003, 'follow_up'), escapeRow(1004, 'not_escape')],
  });
  assert.ok(!quiet.operatorBrief.some((c) => c.id === 'undistilled_escapes'));
  const loud = computeScorecard(records, {
    repoSlug: SLUG,
    humanEscapes: [escapeRow(1003, 'follow_up'), escapeRow(1001, 'escape')],
  });
  const card = loud.operatorBrief.find((c) => c.id === 'undistilled_escapes');
  assert.ok(card);
  assert.match(card.title, /^1 human review catch/);
});

test('in the last-20 window only reviews of pull requests in the window are counted', () => {
  // 25 merged tickets; the escapes are on the two oldest and the newest.
  const records = Array.from({ length: 25 }, (_, i) => mergedRow(i + 1));
  const escapes = [
    escapeRow(1001, 'escape'),
    escapeRow(1002, 'escape'),
    escapeRow(1025, 'escape'),
    escapeRow(1003, 'follow_up'),
    escapeRow(1024, 'follow_up'),
    escapeRow(1004, ''),
  ];
  const all = computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes });
  // All-time holds the unclassified row of ticket 4, so it has counts and no rate.
  assert.deepEqual(
    [all.kpis.humanEscapes.escapes, all.kpis.humanEscapes.mergedPrs, all.kpis.humanEscapes.ratePct],
    [3, 25, null]
  );
  const last20 = computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes, window: 'last20' });
  assert.deepEqual(last20.kpis.humanEscapes, {
    escapes: 1,
    escapesNotMerged: 0,
    followUps: 1,
    notEscapes: 0,
    unclassified: 0,
    mergedPrs: 20,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 1 },
    ratePct: 5,
    rateReason: '',
  });
  assert.equal(last20.humanEscapeNote, '');
});

test('the project Scorecard reads the classification from human_escapes.jsonl', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-escape-rate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  fs.writeFileSync(
    path.join(runtimeDir, 'human_escapes.jsonl'),
    [escapeRow(1001, 'escape'), escapeRow(1002, 'follow_up'), escapeRow(1003, '')]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
  // The project was swept once; what an unswept project shows has its own tests.
  fs.writeFileSync(
    path.join(runtimeDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-03T12:30:00Z', repo_slug: SLUG })
  );
  const records = Array.from({ length: 4 }, (_, i) => mergedRow(i + 1));
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.deepEqual(sc.kpis.humanEscapes, {
    escapes: 1,
    escapesNotMerged: 0,
    followUps: 1,
    notEscapes: 0,
    unclassified: 1,
    mergedPrs: 4,
    mergedWithoutRecord: 0,
    byCause: { code: 0, process: 0, unset: 1 },
    ratePct: null,
    rateReason:
      '1 escape record has not been re-checked, so there is no rate yet. Run "coord_cli.py escapes --reclassify".',
  });
  assert.equal(sc.humanEscapes.find((e) => e.pr === 1001).rule, 'rule for escape');
  // The short form the CLI prints keeps the counts and the note.
  const summary = board.summarizeScorecard(sc);
  assert.deepEqual(summary.kpis.humanEscapes, sc.kpis.humanEscapes);
  assert.match(summary.humanEscapeNote, /escapes --reclassify/);
});

test('the page shows the rate with its sample and follow-ups as their own figure', () => {
  const records = Array.from({ length: 133 }, (_, i) => mergedRow(i + 1));
  const escapes = [
    ...Array.from({ length: 12 }, (_, i) => escapeRow(1001 + i, 'escape')),
    ...Array.from({ length: 3 }, (_, i) => escapeRow(1050 + i, 'follow_up')),
    escapeRow(1060, 'not_escape'),
  ];
  const html = renderScorecardHtml(computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes }));
  assert.match(html, />9%<[\s\S]{0,200}\(12 of 133 merged PRs\)/);
  assert.match(html, /Follow-ups: 3/);
  // The tooltip gives the full count, including reviews that were not escapes.
  assert.match(html, /In this window: 12 escapes, 3 follow-ups, 1 not an escape, 0 not classified/);
  assert.doesNotMatch(html, /escapes --reclassify/, 'nothing to classify, so no note');
  assert.doesNotMatch(html, /not merged/, 'every escape is on a merged pull request');
  // A listed escape shows why it was classified.
  assert.match(html, /rule for escape/);
});

test('the page says when older reviews are not classified yet, and names the command', () => {
  const records = Array.from({ length: 10 }, (_, i) => mergedRow(i + 1));
  const html = renderScorecardHtml(
    computeScorecard(records, {
      repoSlug: SLUG,
      humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1002, ''), escapeRow(1003, '')],
    })
  );
  // No rate is shown: a dash in a neutral colour, the count of unclassified rows and the
  // reason. No percent sign anywhere in the tile.
  const tile = /Human Review Escape Rate<\/div>([\s\S]*?)<div class="kpi-card"/.exec(html);
  assert.ok(tile, 'expected the escape tile');
  assert.match(tile[1], /<div class="kpi-value mono" style="color:inherit">—<\/div>/);
  assert.doesNotMatch(tile[1], /%/);
  assert.doesNotMatch(tile[1], /tone-green|tone-red/);
  assert.match(tile[1], /2 not classified/);
  assert.match(tile[1], /2 escape records have not been re-checked, so there is no rate yet/);
  assert.match(tile[1], /coord_cli\.py escapes --reclassify/);
  assert.doesNotMatch(tile[1], /merged PRs\)/, 'no "N of M" that could be read as a rate');
  // The note under the tiles is still there and still names the command.
  assert.match(html, /2 captured reviews/);
  assert.match(html, /not classified/i);
});

test('the page says when escapes sit on pull requests that are not merged', () => {
  const records = [
    ...Array.from({ length: 10 }, (_, i) => mergedRow(i + 1)),
    { key: `${SLUG}#30`, repoSlug: SLUG, issue: 30, prNumber: 1030, gate: 5, updatedAtMs: T0 },
    { key: `${SLUG}#31`, repoSlug: SLUG, issue: 31, prNumber: 1031, gate: 4, updatedAtMs: T0 },
  ];
  const html = renderScorecardHtml(
    computeScorecard(records, {
      repoSlug: SLUG,
      humanEscapes: [
        escapeRow(1001, 'escape'),
        escapeRow(1030, 'escape'),
        escapeRow(1031, 'escape'),
      ],
    })
  );
  assert.match(html, />10%<[\s\S]{0,200}\(1 of 10 merged PRs\)/);
  assert.match(html, /2 more on PRs not merged/);
});

test('the page copes with an answer from an older board that has no escape counts', () => {
  const sc = computeScorecard([mergedRow(1)], { repoSlug: SLUG });
  delete sc.kpis.humanEscapes;
  delete sc.humanEscapeNote;
  const html = renderScorecardHtml(sc);
  assert.match(html, /Human Review Escape Rate/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('Demo Mode escapes carry a classification', () => {
  for (const row of demo.DEMO_HUMAN_ESCAPES) {
    assert.ok(['escape', 'follow_up', 'not_escape'].includes(row.classification), `PR ${row.pr}`);
    assert.equal(typeof row.rule, 'string');
    assert.equal(typeof row.classifier, 'number');
  }
  const kinds = new Set(demo.DEMO_HUMAN_ESCAPES.map((r) => r.classification));
  assert.ok(kinds.has('escape') && kinds.has('follow_up'), 'the demo shows both kinds');
  const card = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  assert.equal(card.kpis.humanEscapes.unclassified, 0);
  assert.ok(card.kpis.humanEscapes.escapes >= 1);
  assert.ok(card.kpis.humanEscapes.escapesNotMerged >= 1, 'the demo shows an escape on an open PR');
  assert.ok(card.kpis.humanEscapes.followUps >= 1);
  assert.equal(
    card.kpis.humanEscapeRatePct,
    Math.round((100 * card.kpis.humanEscapes.escapes) / card.kpis.humanEscapes.mergedPrs)
  );
});

// ---------------------------------------------------------------------------
// Cause split, and escapes per model family and pairing
// ---------------------------------------------------------------------------

test('escapes are split by cause: code, process, or not set', () => {
  const records = Array.from({ length: 8 }, (_, i) => mergedRow(i + 1));
  const escapes = [
    escapeRow(1001, 'escape', { cause: 'code' }),
    escapeRow(1002, 'escape', { cause: 'process' }),
    escapeRow(1003, 'escape'),
    // A value this version does not know counts as not set.
    escapeRow(1004, 'escape', { cause: 'weather' }),
    // Two records for one pull request: a code cause on either makes it a code escape.
    escapeRow(1007, 'escape', { cause: 'process' }),
    escapeRow(1007, 'escape', { cause: 'code', ts: '2026-11-03T13:00:00Z' }),
    // Follow-ups and reviews that were not escapes are never in the split.
    escapeRow(1005, 'follow_up', { cause: 'code' }),
    escapeRow(1006, 'not_escape', { cause: 'process' }),
    // An escape on a pull request that is not merged is not in the rate or the split.
    escapeRow(1099, 'escape', { cause: 'code' }),
  ];
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes });
  const counts = sc.kpis.humanEscapes;
  assert.equal(counts.escapes, 5);
  assert.equal(counts.escapesNotMerged, 1);
  assert.deepEqual(counts.byCause, { code: 2, process: 1, unset: 2 });
  assert.equal(counts.byCause.code + counts.byCause.process + counts.byCause.unset, counts.escapes);
  assert.match(renderScorecardHtml(sc), /5 of 8 \(63%\): 2 code, 1 process, 2 not set/);

  const none = computeScorecard(records, { repoSlug: SLUG, humanEscapes: [escapeRow(1005, 'follow_up', { cause: 'code' })] });
  assert.deepEqual(none.kpis.humanEscapes.byCause, { code: 0, process: 0, unset: 0 });
  assert.doesNotMatch(renderScorecardHtml(none), /not set/);
});

test('escapes per family and per pairing come from the classified records, not the flag on the row', () => {
  const claude = { devFamily: 'Claude', advFamily: 'Gemini Pro' };
  const gemini = { devFamily: 'Gemini Pro', advFamily: 'Claude' };
  const records = [
    // The row carries the old flag, but no record classifies its review as an escape.
    mergedRow(1, { ...claude, humanEscape: true }),
    mergedRow(2, claude),
    mergedRow(3, claude),
    mergedRow(4, gemini),
    mergedRow(5, gemini),
    // Closed by the same pull request as ticket 4: one merged pull request, one escape.
    mergedRow(6, { ...gemini, prNumber: 1004 }),
    mergedRow(7, gemini),
  ];
  const escapes = [
    escapeRow(1002, 'escape'),
    escapeRow(1003, 'follow_up'),
    escapeRow(1004, 'escape'),
    escapeRow(1005, 'not_escape'),
  ];
  const sc = computeScorecard(records, { repoSlug: SLUG, humanEscapes: escapes });
  assert.equal(sc.kpis.humanEscapes.escapes, 2);
  const family = Object.fromEntries(
    sc.byModelFamily.map((f) => [f.family, [f.humanEscapeCount, f.humanEscapeMergedPrs, f.humanEscapePct]])
  );
  assert.deepEqual(family, { Claude: [1, 3, 33], 'Gemini Pro': [1, 3, 33] });
  const pairing = Object.fromEntries(
    sc.byModelPairing.map((p) => [p.pairKey, [p.humanEscapeCount, p.humanEscapeMergedPrs, p.humanEscapePct]])
  );
  assert.deepEqual(pairing, { 'Claude → Gemini': [1, 3, 33], 'Gemini → Claude': [1, 3, 33] });
  assert.equal(sc.byArea.find((a) => a.area === 'area:api').humanEscapeCount, 2);
  const html = renderScorecardHtml(sc);
  assert.match(html, /1 of 3 \(33%\)/);

  // No escape record at all: zero, whatever the row flags say.
  const flagsOnly = computeScorecard(records, { repoSlug: SLUG });
  assert.deepEqual(
    flagsOnly.byModelFamily.map((f) => [f.humanEscapeCount, f.humanEscapePct]),
    [
      [0, 0],
      [0, 0],
    ]
  );

  // While any record is unclassified no group has a rate either.
  const unknown = computeScorecard(records, { repoSlug: SLUG, humanEscapes: [...escapes, escapeRow(1007, '')] });
  assert.deepEqual(
    unknown.byModelFamily.map((f) => f.humanEscapePct),
    [null, null]
  );
  assert.deepEqual(
    unknown.byModelPairing.map((p) => p.humanEscapePct),
    [null, null]
  );
  const unknownHtml = renderScorecardHtml(unknown);
  assert.doesNotMatch(unknownHtml, /null%|undefined|NaN/);
});

test('per-family and per-pairing escape denominators keep clean merged PRs from MERGED transitions when prNumber is unset or superseded', () => {
  const rows = [
    // Two Claude -> Gemini tickets whose rows have prNumber: 0; MERGED transitions carry PRs 200 (clean) and 201 (escaped).
    {
      key: `${SLUG}#10`,
      repoSlug: SLUG,
      issue: 10,
      gate: 6,
      merged: TrueIf(),
      prNumber: 0,
      devFamily: 'Claude',
      advFamily: 'Gemini',
    },
    {
      key: `${SLUG}#11`,
      repoSlug: SLUG,
      issue: 11,
      gate: 6,
      merged: TrueIf(),
      prNumber: 0,
      devFamily: 'Claude',
      advFamily: 'Gemini',
    },
    // Multi-PR tracker #127 on Gemini Pro -> Claude: four merged PRs (440, 480, 520, 564), escape on 440, row holds 564.
    {
      key: `${SLUG}#127`,
      repoSlug: SLUG,
      issue: 127,
      gate: 6,
      merged: TrueIf(),
      prNumber: 564,
      devFamily: 'Gemini Pro',
      advFamily: 'Claude',
    },
  ];
  function TrueIf() { return true; }
  const transitions = [
    { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 10, pr: 200, event: 'MERGED' },
    { seq: 2, ts: '2026-11-05T10:05:00Z', issue: 11, pr: 201, event: 'MERGED' },
    { seq: 3, ts: '2026-11-05T10:10:00Z', issue: 127, pr: 440, event: 'MERGED' },
    { seq: 4, ts: '2026-11-05T10:15:00Z', issue: 127, pr: 480, event: 'MERGED' },
    { seq: 5, ts: '2026-11-05T10:20:00Z', issue: 127, pr: 520, event: 'MERGED' },
    { seq: 6, ts: '2026-11-05T10:25:00Z', issue: 127, pr: 564, event: 'MERGED' },
  ];
  const humanEscapes = [
    { repo_slug: SLUG, pr: 201, issue: 11, classification: 'escape', rule: 'changes_requested', cause: 'code' },
    { repo_slug: SLUG, pr: 440, issue: 127, classification: 'escape', rule: 'changes_requested', cause: 'process' },
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions, humanEscapes });
  assert.equal(sc.kpis.humanEscapes.escapes, 2);
  assert.equal(sc.kpis.humanEscapes.mergedPrs, 6);
  const claude = sc.byModelFamily.find((f) => f.family === 'Claude');
  assert.equal(claude.humanEscapeCount, 1);
  assert.equal(claude.humanEscapeMergedPrs, 2, 'clean merged PR #200 must stay in denominator');
  assert.equal(claude.humanEscapePct, 50);
  const gemPro = sc.byModelFamily.find((f) => f.family === 'Gemini Pro');
  assert.equal(gemPro.humanEscapeCount, 1);
  assert.equal(gemPro.humanEscapeMergedPrs, 4, 'all 4 merged PRs of tracker #127 must stay in denominator');
  assert.equal(gemPro.humanEscapePct, 25);
});
