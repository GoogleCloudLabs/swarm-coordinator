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

// Time figures on the Scorecard. They are built from the times written in the runtime
// records (transitions, gate receipts, board messages), never from how long the board
// happened to be running, and they are medians with a p90 and a sample size.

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
const demo = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const { computeStepTimes, medianP90, computeScorecard, buildRepoScorecard } = board;
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString().replace('.000Z', 'Z');

// One ticket's events: [[event, minutes after T0], ...].
let seqCounter = 0;
function timeline(issue, rows) {
  return rows.map(([event, minutes]) => ({
    seq: ++seqCounter,
    ts: at(minutes),
    issue,
    pr: issue + 1000,
    event,
  }));
}

function stepOf(result, key) {
  const row = result.steps.find((s) => s.key === key);
  assert.ok(row, `step "${key}" is missing from the result`);
  return row;
}

function ticketOf(result, issue) {
  const row = result.tickets.find((t) => t.issue === issue);
  assert.ok(row, `ticket #${issue} is missing from the result`);
  return row;
}

function tmpProject(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-step-times-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'),
    JSON.stringify(config)
  );
  return { repoDir, runtimeDir };
}

const writeJsonl = (file, rows) =>
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

// ---------------------------------------------------------------------------
// Median and p90
// ---------------------------------------------------------------------------

test('median and p90 use linear interpolation between ranks, to one decimal place', () => {
  assert.deepEqual(medianP90([1, 2, 3, 4]), { median: 2.5, p90: 3.7, n: 4 });
  assert.deepEqual(medianP90([4, 1, 3, 2]), { median: 2.5, p90: 3.7, n: 4 });
  assert.deepEqual(medianP90([10, 20]), { median: 15, p90: 19, n: 2 });
  assert.deepEqual(medianP90([5]), { median: 5, p90: 5, n: 1 });
  assert.deepEqual(medianP90([10, 30, 120]), { median: 30, p90: 102, n: 3 });
  // 1.04 rounds down and 1.056 rounds up.
  assert.deepEqual(medianP90([1.02, 1.06]), { median: 1, p90: 1.1, n: 2 });
});

test('median and p90 of an empty list are zero with a sample size of zero', () => {
  assert.deepEqual(medianP90([]), { median: 0, p90: 0, n: 0 });
  assert.deepEqual(medianP90(undefined), { median: 0, p90: 0, n: 0 });
});

test('median and p90 ignore values that are not finite numbers', () => {
  assert.deepEqual(medianP90([null, 5]), { median: 5, p90: 5, n: 1 });
  assert.deepEqual(medianP90([undefined, NaN, '7', Infinity, true, 3, 5]), { median: 4, p90: 4.8, n: 2 });
  assert.deepEqual(medianP90([null, undefined]), { median: 0, p90: 0, n: 0 });
});

// ---------------------------------------------------------------------------
// Which event starts which step
// ---------------------------------------------------------------------------

const MAPPING = [
  ['PLAN_APPROVED', 'write_tests', 2, 'worker'],
  // Fast track skips the test gate: the build starts at once.
  ['FAST_TRACK_APPROVED', 'build', 3, 'worker'],
  ['RED_TESTS_READY', 'test_verdict', 2, 'worker'],
  ['TESTS_CHANGES_NEEDED', 'test_fix', 2, 'worker'],
  ['TESTS_APPROVED', 'build', 3, 'worker'],
  ['DRAFT_PR_OPEN', 'first_adv_verdict', 4, 'worker'],
  ['ADV_CHANGES_NEEDED', 'review_fix', 4, 'worker'],
  ['REREVIEW_NEEDED', 're_review', 4, 'worker'],
  ['BOUNCE_FIXED', 're_review', 4, 'worker'],
  ['ADV_REVIEW_CLEAN', 'clean_to_ready', 4, 'worker'],
  ['BOUNCE', 'bounce_fix', 4, 'worker'],
  ['TAKEOVER', 'human_review', 5, 'human'],
  ['LOCAL_PRE_PR_READY', 'human_review', 5, 'human'],
  ['LOOP_CAP_REACHED', 'loop_ruling', null, 'worker'],
];

for (const [event, key, gate, kind] of MAPPING) {
  test(`${event} starts the "${key}" step`, () => {
    const res = computeStepTimes({
      // The closing event has a name the board does not know: it ends the step and
      // starts nothing.
      transitions: timeline(7, [
        [event, 0],
        ['SOMETHING_ELSE', 12],
      ]),
    });
    const row = stepOf(res, key);
    assert.equal(row.gate, gate);
    assert.equal(row.kind, kind);
    assert.equal(row.stepCount, 1);
    assert.equal(row.sampleCount, 1);
    assert.equal(row.medianMinutes, 12);
    assert.equal(row.p90Minutes, 12);
    assert.ok(row.label && typeof row.label === 'string');
    // Every other step stays empty.
    for (const other of res.steps) {
      if (other.key !== key) assert.equal(other.stepCount, 0, other.key);
    }
    const ticket = ticketOf(res, 7);
    if (kind === 'human') {
      assert.equal(ticket.humanWaitMinutes, 12);
      assert.equal(ticket.workingMinutes, 0, 'time waiting for a person is never worker time');
    } else {
      assert.equal(ticket.workingMinutes, 12);
      assert.equal(ticket.humanWaitMinutes, 0);
    }
  });
}

test('every step is listed once, in pipeline order, even with no records', () => {
  const res = computeStepTimes({});
  assert.deepEqual(
    res.steps.map((s) => s.key),
    [
      'write_tests',
      'test_verdict',
      'test_fix',
      'build',
      'first_adv_verdict',
      'review_fix',
      're_review',
      'clean_to_ready',
      'bounce_fix',
      'human_review',
      'loop_ruling',
    ]
  );
  for (const s of res.steps) {
    assert.deepEqual(
      [s.stepCount, s.sampleCount, s.medianMinutes, s.p90Minutes, s.pausedOrOfflineMinutes, s.pausedCount],
      [0, 0, 0, 0, 0, 0],
      s.key
    );
  }
  assert.deepEqual(res.tickets, []);
  assert.equal(res.activityWindowMinutes, 60);
});

test('REVIEW_CONFLICT and LOOP_RESOLVED carry on the step that was running', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(1, [
        ['DRAFT_PR_OPEN', 0],
        ['REVIEW_CONFLICT', 4],
        ['ADV_REVIEW_CLEAN', 10],
      ]),
      ...timeline(2, [
        ['TESTS_CHANGES_NEEDED', 0],
        ['LOOP_RESOLVED', 6],
        ['TESTS_APPROVED', 20],
      ]),
    ],
  });
  const adv = stepOf(res, 'first_adv_verdict');
  assert.equal(adv.stepCount, 1, 'the conflict does not cut the step in two');
  assert.equal(adv.medianMinutes, 10);
  const fix = stepOf(res, 'test_fix');
  assert.equal(fix.stepCount, 1);
  assert.equal(fix.medianMinutes, 20);
  assert.equal(stepOf(res, 'loop_ruling').stepCount, 0);
});

test('after a round-limit ruling, the step that the ruling interrupted carries on', () => {
  const res = computeStepTimes({
    transitions: timeline(3, [
      ['TESTS_CHANGES_NEEDED', 0],
      ['LOOP_CAP_REACHED', 5],
      ['LOOP_RESOLVED', 8],
      ['TESTS_APPROVED', 12],
      ['DRAFT_PR_OPEN', 22],
    ]),
  });
  const fix = stepOf(res, 'test_fix');
  assert.equal(fix.stepCount, 2, 'before the ruling (5m) and after it (4m)');
  assert.equal(fix.medianMinutes, 4.5);
  assert.equal(stepOf(res, 'loop_ruling').medianMinutes, 3);
  assert.equal(stepOf(res, 'build').medianMinutes, 10);
  assert.equal(ticketOf(res, 3).workingMinutes, 22);
});

test('a carry-on event with no step running starts nothing', () => {
  const res = computeStepTimes({
    transitions: timeline(4, [
      ['REVIEW_CONFLICT', 0],
      ['LOOP_RESOLVED', 5],
      ['ADV_REVIEW_CLEAN', 9],
      ['TAKEOVER', 11],
    ]),
  });
  assert.equal(stepOf(res, 'clean_to_ready').stepCount, 1);
  assert.equal(ticketOf(res, 4).workingMinutes, 2);
});

test('MERGED and BOT_* events end the timeline: no step starts from them', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(5, [
        ['TAKEOVER', 0],
        ['MERGED', 30],
        ['PLAN_APPROVED', 500],
        ['RED_TESTS_READY', 510],
      ]),
      ...timeline(6, [
        ['BOT_PR_ASSESSING', 0],
        ['BOT_PR_CONCERNS', 20],
        ['BOT_PR_APPROVED', 40],
        ['MERGED', 45],
      ]),
    ],
  });
  const t5 = ticketOf(res, 5);
  assert.equal(t5.humanWaitMinutes, 30);
  assert.equal(t5.workingMinutes, 10, 'the 470 minutes after the merge belong to no step');
  assert.equal(t5.pausedOrOfflineMinutes, 0);
  assert.equal(t5.merged, true);
  const t6 = ticketOf(res, 6);
  assert.deepEqual(
    [t6.workingMinutes, t6.pausedOrOfflineMinutes, t6.humanWaitMinutes],
    [0, 0, 0]
  );
});

test('a clean review that goes straight to a merge is a wait for a person', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(50, [
        ['DRAFT_PR_OPEN', 0],
        ['ADV_REVIEW_CLEAN', 10],
        ['MERGED', 57],
      ]),
      // A ruling recorded in between does not change that.
      ...timeline(51, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOOP_RESOLVED', 5],
        ['MERGED', 30],
      ]),
    ],
  });
  assert.equal(stepOf(res, 'clean_to_ready').stepCount, 0);
  const wait = stepOf(res, 'human_review');
  assert.equal(wait.stepCount, 2);
  assert.equal(wait.medianMinutes, 38.5);
  const t50 = ticketOf(res, 50);
  assert.equal(t50.workingMinutes, 10);
  assert.equal(t50.humanWaitMinutes, 47);
  assert.deepEqual(t50.gateMinutes, { 4: 10 });
  assert.equal(ticketOf(res, 51).humanWaitMinutes, 30);
  assert.equal(ticketOf(res, 51).workingMinutes, 0);
});

test('a clean review that is handed over, or bounced, stays worker time', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(52, [
        ['ADV_REVIEW_CLEAN', 0],
        ['TAKEOVER', 4],
        ['MERGED', 44],
      ]),
      ...timeline(53, [
        ['ADV_REVIEW_CLEAN', 0],
        ['BOUNCE', 6],
        ['BOUNCE_FIXED', 16],
      ]),
    ],
  });
  const step = stepOf(res, 'clean_to_ready');
  assert.equal(step.stepCount, 2);
  assert.equal(step.medianMinutes, 5);
  assert.equal(stepOf(res, 'human_review').stepCount, 1);
  assert.equal(ticketOf(res, 52).workingMinutes, 4);
  assert.equal(ticketOf(res, 52).humanWaitMinutes, 40);
  assert.equal(ticketOf(res, 53).workingMinutes, 16);
});

// working + paused + human must still be the whole timeline.
function assertWholeTimeline(res, issue, minutes) {
  const t = ticketOf(res, issue);
  assert.equal(
    t.workingMinutes + t.pausedOrOfflineMinutes + t.humanWaitMinutes,
    minutes,
    `ticket #${issue}`
  );
}

test('a clean review recorded twice and then merged is one wait for a person', () => {
  const res = computeStepTimes({
    transitions: timeline(54, [
      ['ADV_REVIEW_CLEAN', 0],
      ['ADV_REVIEW_CLEAN', 30],
      ['MERGED', 50],
    ]),
  });
  const t = ticketOf(res, 54);
  assert.equal(t.humanWaitMinutes, 50);
  assert.equal(t.workingMinutes, 0);
  assert.equal(stepOf(res, 'clean_to_ready').stepCount, 0);
  assert.equal(stepOf(res, 'human_review').stepCount, 1);
  assert.equal(stepOf(res, 'human_review').medianMinutes, 50);
});

test('a round-limit ruling between a clean review and the merge is the only working time', () => {
  const res = computeStepTimes({
    transitions: timeline(55, [
      ['ADV_REVIEW_CLEAN', 0],
      ['LOOP_CAP_REACHED', 30],
      ['LOOP_RESOLVED', 35],
      ['MERGED', 50],
    ]),
  });
  const t = ticketOf(res, 55);
  assert.equal(t.workingMinutes, 5, 'the ruling itself');
  assert.equal(t.humanWaitMinutes, 45, 'before and after the ruling a person was awaited');
  assert.deepEqual(t.bucketMinutes, { dev: 0, verify_gate: 0, reviewer: 5, ci_settle: 0 });
  assert.equal(stepOf(res, 'clean_to_ready').stepCount, 0);
  assert.equal(stepOf(res, 'loop_ruling').medianMinutes, 5);
  assertWholeTimeline(res, 55, 50);
});

test('conflict and loop events between a clean review and the merge do not turn the wait into work', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(56, [
        ['ADV_REVIEW_CLEAN', 0],
        ['REVIEW_CONFLICT', 10],
        ['ADV_REVIEW_CLEAN', 20],
        ['LOOP_RESOLVED', 25],
        ['MERGED', 40],
      ]),
      // The ruling is still open when the merge arrives.
      ...timeline(57, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOOP_CAP_REACHED', 30],
        ['MERGED', 50],
      ]),
    ],
  });
  assert.equal(ticketOf(res, 56).humanWaitMinutes, 40);
  assert.equal(ticketOf(res, 56).workingMinutes, 0);
  assert.equal(ticketOf(res, 57).humanWaitMinutes, 30);
  assert.equal(ticketOf(res, 57).workingMinutes, 20);
  assertWholeTimeline(res, 57, 50);
});

test('a clean review followed by a hand-over or other work stays worker time, repeats and rulings included', () => {
  const res = computeStepTimes({
    transitions: [
      // Recorded twice, then handed over: one step from the first record.
      ...timeline(58, [
        ['ADV_REVIEW_CLEAN', 0],
        ['ADV_REVIEW_CLEAN', 30],
        ['TAKEOVER', 40],
      ]),
      // A ruling in between, then a hand-over.
      ...timeline(59, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOOP_CAP_REACHED', 30],
        ['LOOP_RESOLVED', 35],
        ['TAKEOVER', 50],
        ['MERGED', 60],
      ]),
      // The records stop during the ruling: nothing says a person was awaited.
      ...timeline(63, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOOP_CAP_REACHED', 30],
      ]),
      // A ruling, then the review asks for changes after all.
      ...timeline(64, [
        ['ADV_REVIEW_CLEAN', 0],
        ['LOOP_CAP_REACHED', 20],
        ['LOOP_RESOLVED', 25],
        ['ADV_CHANGES_NEEDED', 35],
        ['REREVIEW_NEEDED', 45],
      ]),
    ],
  });
  const t58 = ticketOf(res, 58);
  assert.equal(t58.workingMinutes, 40);
  assert.equal(t58.bucketMinutes.ci_settle, 40);
  const t59 = ticketOf(res, 59);
  assert.equal(t59.workingMinutes, 50);
  assert.equal(t59.humanWaitMinutes, 10);
  assert.deepEqual(t59.bucketMinutes, { dev: 0, verify_gate: 0, reviewer: 5, ci_settle: 45 });
  assertWholeTimeline(res, 59, 60);
  assert.equal(ticketOf(res, 63).workingMinutes, 30);
  const t64 = ticketOf(res, 64);
  assert.equal(t64.workingMinutes, 45);
  assert.equal(t64.humanWaitMinutes, 0);
  // #58 one step; #59 two parts; #63 one; #64 two parts.
  assert.equal(stepOf(res, 'clean_to_ready').stepCount, 6);
  assert.equal(stepOf(res, 'human_review').stepCount, 1);
});

test('FAST_TRACK_APPROVED in the same second as PLAN_APPROVED starts the build, in either order', () => {
  for (const [planSeq, fastSeq] of [
    [1, 2],
    [2, 1],
  ]) {
    const res = computeStepTimes({
      transitions: [
        { seq: planSeq, ts: at(0), issue: 70, event: 'PLAN_APPROVED' },
        { seq: fastSeq, ts: at(0), issue: 70, event: 'FAST_TRACK_APPROVED' },
        { seq: 3, ts: at(40), issue: 70, event: 'DRAFT_PR_OPEN' },
        { seq: 4, ts: at(50), issue: 70, event: 'ADV_REVIEW_CLEAN' },
      ],
    });
    const order = `plan seq ${planSeq}, fast-track seq ${fastSeq}`;
    assert.equal(stepOf(res, 'build').stepCount, 1, order);
    assert.equal(stepOf(res, 'build').medianMinutes, 40, order);
    assert.equal(stepOf(res, 'write_tests').stepCount, 0, order);
    assert.equal(ticketOf(res, 70).workingMinutes, 50, order);
    assert.deepEqual(ticketOf(res, 70).gateMinutes, { 3: 40, 4: 10 }, order);
  }
  // A plan approved earlier than the fast-track decision is still its own stretch.
  const later = computeStepTimes({
    transitions: timeline(71, [
      ['PLAN_APPROVED', 0],
      ['FAST_TRACK_APPROVED', 5],
      ['DRAFT_PR_OPEN', 45],
    ]),
  });
  assert.equal(stepOf(later, 'write_tests').medianMinutes, 5);
  assert.equal(stepOf(later, 'build').medianMinutes, 40);
});

test('event names are compared in upper case', () => {
  const res = computeStepTimes({
    transitions: timeline(72, [
      ['plan_approved', 0],
      ['Red_Tests_Ready', 10],
      ['tests_approved', 14],
      ['draft_pr_open', 44],
      ['adv_review_clean', 54],
      ['takeover', 56],
      ['merged', 100],
      ['plan_approved', 500],
    ]),
  });
  const t = ticketOf(res, 72);
  assert.equal(t.merged, true, "'merged' ends the timeline");
  assert.equal(t.workingMinutes, 56);
  assert.equal(t.humanWaitMinutes, 44);
  assert.equal(t.pausedOrOfflineMinutes, 0, 'the 400 minutes after the merge belong to no step');
});

test('rows with no usable time are counted, not dropped in silence', () => {
  const res = computeStepTimes({
    transitions: [
      { seq: 1, ts: at(0), issue: 73, event: 'ADV_REVIEW_CLEAN' },
      { seq: 2, ts: '', issue: 73, event: 'TAKEOVER' },
      { seq: 3, ts: at(600), issue: 73, event: 'BOUNCE' },
      { seq: 4, ts: 'yesterday', issue: 73, event: 'BOUNCE_FIXED' },
      { seq: 5, issue: 73, event: 'ADV_REVIEW_CLEAN' },
      // An archived row that had no time of its own: the archive time is not its time.
      { seq: 6, ts: at(900), tsMissing: true, issue: 73, event: 'TAKEOVER' },
      // Not events at all: these are not counted.
      { seq: 7, ts: '', issue: 0, event: 'TAKEOVER' },
      { seq: 8, ts: '', issue: 73 },
      null,
    ],
  });
  assert.equal(res.skippedEvents, 4);
  assert.equal(computeStepTimes({ transitions: timeline(74, [['PLAN_APPROVED', 0]]) }).skippedEvents, 0);
  assert.equal(computeStepTimes({}).skippedEvents, 0);
});

test('a gate receipt counts as activity only up to the gate time limit', () => {
  const transitions = timeline(75, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 4320],
  ]);
  // A receipt that claims the gate ran for three days, ending at minute 4310.
  const gateReceipts = [{ ts: at(4310), issue: 75, passed: true, duration_seconds: 3 * 24 * 3600 }];
  const res = computeStepTimes({ transitions, gateReceipts });
  const t = ticketOf(res, 75);
  // With the default limit of 900 seconds the run is 4295-4310.
  assert.equal(t.bucketMinutes.verify_gate, 15);
  assert.equal(t.workingMinutes, 25);
  assert.equal(t.pausedOrOfflineMinutes, 4295);

  const longer = computeStepTimes({ transitions, gateReceipts, gateTimeoutSeconds: 1800 });
  assert.equal(ticketOf(longer, 75).bucketMinutes.verify_gate, 30);
  assert.equal(ticketOf(longer, 75).pausedOrOfflineMinutes, 4280);
  for (const bad of [0, -1, 'long', null, true, [1800], NaN]) {
    const r = computeStepTimes({ transitions, gateReceipts, gateTimeoutSeconds: bad });
    assert.equal(ticketOf(r, 75).bucketMinutes.verify_gate, 15, JSON.stringify(bad) ?? String(bad));
  }
  // A run shorter than the limit keeps its own length.
  const short = computeStepTimes({
    transitions,
    gateReceipts: [{ ts: at(4310), issue: 75, passed: true, duration_seconds: 300 }],
  });
  assert.equal(ticketOf(short, 75).bucketMinutes.verify_gate, 5);
});

test('an event with an unknown name ends the running step and starts none', () => {
  const res = computeStepTimes({
    transitions: timeline(8, [
      ['PLAN_APPROVED', 0],
      ['SOMETHING_NEW', 5],
      ['RED_TESTS_READY', 30],
      ['TESTS_APPROVED', 34],
    ]),
  });
  assert.equal(stepOf(res, 'write_tests').medianMinutes, 5);
  assert.equal(stepOf(res, 'test_verdict').medianMinutes, 4);
  assert.equal(ticketOf(res, 8).workingMinutes, 9);
});

test('a step with no closing event is not counted', () => {
  const res = computeStepTimes({
    transitions: [
      ...timeline(9, [['PLAN_APPROVED', 0]]),
      ...timeline(10, [
        ['PLAN_APPROVED', 0],
        ['RED_TESTS_READY', 7],
      ]),
    ],
  });
  assert.equal(stepOf(res, 'write_tests').stepCount, 1);
  assert.equal(stepOf(res, 'test_verdict').stepCount, 0, 'the open test review is not a sample');
  assert.equal(ticketOf(res, 10).workingMinutes, 7);
});

test('events are ordered by time, then by sequence number, whatever the input order', () => {
  const rows = [
    { seq: 12, ts: at(10), issue: 11, event: 'TESTS_APPROVED' },
    { seq: 11, ts: at(10), issue: 11, event: 'RED_TESTS_READY' },
    { seq: 13, ts: at(40), issue: 11, event: 'DRAFT_PR_OPEN' },
    { seq: 10, ts: at(0), issue: 11, event: 'PLAN_APPROVED' },
    { seq: 14, ts: 'not a time', issue: 11, event: 'ADV_REVIEW_CLEAN' },
  ];
  const res = computeStepTimes({ transitions: rows });
  assert.equal(stepOf(res, 'write_tests').medianMinutes, 10);
  // The test review took no time at all: it is a finished step with nothing to measure.
  assert.equal(stepOf(res, 'test_verdict').stepCount, 1);
  assert.equal(stepOf(res, 'test_verdict').sampleCount, 0);
  assert.equal(stepOf(res, 'build').medianMinutes, 30);
  assert.equal(stepOf(res, 'first_adv_verdict').stepCount, 0, 'a row with no readable time is skipped');
});

// ---------------------------------------------------------------------------
// Working time against paused or offline time
// ---------------------------------------------------------------------------

test('a gap up to the activity window is working time; a longer gap is paused or offline', () => {
  const under = computeStepTimes({
    transitions: timeline(20, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 60],
    ]),
  });
  assert.equal(stepOf(under, 'build').medianMinutes, 60);
  assert.equal(stepOf(under, 'build').pausedOrOfflineMinutes, 0);
  assert.equal(stepOf(under, 'build').pausedCount, 0);

  const over = computeStepTimes({
    transitions: timeline(21, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 61],
    ]),
  });
  const build = stepOf(over, 'build');
  assert.equal(build.stepCount, 1);
  assert.equal(build.sampleCount, 0, 'a step with no working time is not in the median');
  assert.equal(build.medianMinutes, 0);
  assert.equal(build.pausedOrOfflineMinutes, 61, 'the whole gap is paused or offline');
  assert.equal(build.pausedCount, 1);
  assert.equal(ticketOf(over, 21).workingMinutes, 0);
  assert.equal(ticketOf(over, 21).pausedOrOfflineMinutes, 61);
});

test('the window is a setting', () => {
  const res = computeStepTimes({
    windowMinutes: 10,
    transitions: timeline(22, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 11],
      ['ADV_REVIEW_CLEAN', 21],
    ]),
  });
  assert.equal(res.activityWindowMinutes, 10);
  assert.equal(stepOf(res, 'build').pausedOrOfflineMinutes, 11);
  assert.equal(stepOf(res, 'first_adv_verdict').medianMinutes, 10);
  // Only a finite number above zero is taken, as a number or as text that is one.
  for (const bad of [0, -5, 'soon', null, NaN, true, false, [45], {}, '', ' ', Infinity, '1e999']) {
    assert.equal(
      computeStepTimes({ windowMinutes: bad }).activityWindowMinutes,
      60,
      JSON.stringify(bad) ?? String(bad)
    );
  }
  assert.equal(computeStepTimes({ windowMinutes: '45' }).activityWindowMinutes, 45);
  assert.equal(computeStepTimes({ windowMinutes: 30.5 }).activityWindowMinutes, 30.5);
});

test('gate receipts and board messages inside a long step keep it working time', () => {
  const transitions = timeline(23, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 150],
  ]);
  const alone = computeStepTimes({ transitions });
  assert.equal(stepOf(alone, 'build').pausedOrOfflineMinutes, 150);

  // A gate run from minute 40 to minute 50, and a board message at minute 100.
  const gateReceipts = [{ ts: at(50), issue: 23, passed: true, duration_seconds: 600 }];
  const boardMsgs = [{ seq: 1, issue: 23, time: at(100), text: '[#23] gate passed, opening the PR' }];
  const both = computeStepTimes({ transitions, gateReceipts, boardMsgs });
  assert.equal(stepOf(both, 'build').medianMinutes, 150, '0-40, 40-50, 50-100 and 100-150 are all short gaps');
  assert.equal(stepOf(both, 'build').pausedOrOfflineMinutes, 0);

  // With the receipt only, the stretch after it is one long gap.
  const receiptOnly = computeStepTimes({ transitions, gateReceipts });
  assert.equal(stepOf(receiptOnly, 'build').medianMinutes, 50);
  assert.equal(stepOf(receiptOnly, 'build').pausedOrOfflineMinutes, 100);
  assert.equal(stepOf(receiptOnly, 'build').pausedCount, 1);

  // With the message only: 0-100 is long, 100-150 is short.
  const messageOnly = computeStepTimes({ transitions, boardMsgs });
  assert.equal(stepOf(messageOnly, 'build').medianMinutes, 50);
  assert.equal(stepOf(messageOnly, 'build').pausedOrOfflineMinutes, 100);
});

test('signs from another ticket, or from outside the step, do not count', () => {
  const transitions = timeline(24, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 150],
    ['ADV_REVIEW_CLEAN', 160],
  ]);
  const res = computeStepTimes({
    transitions,
    gateReceipts: [
      { ts: at(50), issue: 99, passed: true, duration_seconds: 600 },
      { ts: at(155), issue: 24, passed: true, duration_seconds: 60 },
    ],
    boardMsgs: [
      { seq: 1, issue: 99, time: at(100), text: 'another ticket' },
      { seq: 2, time: at(75), text: 'no ticket named' },
    ],
  });
  assert.equal(stepOf(res, 'build').pausedOrOfflineMinutes, 150);
  assert.equal(stepOf(res, 'first_adv_verdict').medianMinutes, 10);
});

test('a gate run longer than the window, and within the gate time limit, is still working time', () => {
  const res = computeStepTimes({
    windowMinutes: 10,
    gateTimeoutSeconds: 3600,
    transitions: timeline(25, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 40],
    ]),
    // The gate ran from minute 5 to minute 35.
    gateReceipts: [{ ts: at(35), issue: 25, passed: false, duration_seconds: 1800 }],
  });
  assert.equal(stepOf(res, 'build').medianMinutes, 40);
  assert.equal(stepOf(res, 'build').pausedOrOfflineMinutes, 0);
});

test('a step that spans a night is paused or offline time, not working time', () => {
  // A bounce at 22:00 that is fixed at 08:00 the next morning.
  const res = computeStepTimes({
    transitions: [
      { seq: 1, ts: '2026-11-03T22:00:00Z', issue: 30, event: 'BOUNCE' },
      { seq: 2, ts: '2026-11-04T08:00:00Z', issue: 30, event: 'BOUNCE_FIXED' },
      { seq: 3, ts: '2026-11-04T08:09:00Z', issue: 30, event: 'ADV_REVIEW_CLEAN' },
    ],
  });
  const fix = stepOf(res, 'bounce_fix');
  assert.equal(fix.sampleCount, 0);
  assert.equal(fix.pausedOrOfflineMinutes, 600);
  assert.equal(fix.pausedCount, 1);
  const ticket = ticketOf(res, 30);
  assert.equal(ticket.workingMinutes, 9);
  assert.equal(ticket.pausedOrOfflineMinutes, 600);
});

test('a night spent waiting for a person is review wait, not a pause', () => {
  const res = computeStepTimes({
    transitions: [
      { seq: 1, ts: '2026-11-03T22:00:00Z', issue: 31, event: 'TAKEOVER' },
      { seq: 2, ts: '2026-11-04T08:00:00Z', issue: 31, event: 'MERGED' },
    ],
  });
  const wait = stepOf(res, 'human_review');
  assert.equal(wait.medianMinutes, 600);
  assert.equal(wait.sampleCount, 1);
  assert.equal(wait.pausedOrOfflineMinutes, 0);
  assert.equal(ticketOf(res, 31).humanWaitMinutes, 600);
  assert.equal(ticketOf(res, 31).pausedOrOfflineMinutes, 0);
});

test('no minute is counted twice: working + paused + review wait is the whole timeline', () => {
  const rows = [
    ['PLAN_APPROVED', 0],
    ['RED_TESTS_READY', 25],
    ['TESTS_CHANGES_NEEDED', 31],
    ['LOOP_CAP_REACHED', 131],
    ['LOOP_RESOLVED', 140],
    ['TESTS_APPROVED', 149],
    ['DRAFT_PR_OPEN', 400],
    ['REVIEW_CONFLICT', 405],
    ['ADV_CHANGES_NEEDED', 412],
    ['REREVIEW_NEEDED', 440],
    ['ADV_REVIEW_CLEAN', 447],
    ['TAKEOVER', 450],
    ['BOUNCE', 1200],
    ['BOUNCE_FIXED', 1215],
    ['ADV_REVIEW_CLEAN', 1221],
    ['TAKEOVER', 1224],
    ['MERGED', 1300],
  ];
  const res = computeStepTimes({
    transitions: timeline(40, rows),
    gateReceipts: [
      { ts: at(200), issue: 40, passed: false, duration_seconds: 300 },
      { ts: at(395), issue: 40, passed: true, duration_seconds: 420 },
      // A run that started before the step it ends in: only the part inside counts.
      { ts: at(402), issue: 40, passed: true, duration_seconds: 600 },
    ],
    boardMsgs: [
      { seq: 5, issue: 40, time: at(60), text: 'working on the tests' },
      { seq: 6, issue: 40, time: at(60), text: 'the same minute again' },
    ],
  });
  const ticket = ticketOf(res, 40);
  assert.equal(
    ticket.workingMinutes + ticket.pausedOrOfflineMinutes + ticket.humanWaitMinutes,
    1300,
    'the three figures add up to last event minus first event'
  );
  assert.equal(ticket.humanWaitMinutes, 750 + 76);
  // Paused: test_fix 60-131 (71), build 200-388 (188). Everything else is short gaps.
  assert.equal(ticket.pausedOrOfflineMinutes, 71 + 188);
  // The per-step totals add up to the same figures.
  const paused = res.steps.reduce((a, s) => a + s.pausedOrOfflineMinutes, 0);
  assert.equal(paused, ticket.pausedOrOfflineMinutes);
});

test('per-ticket totals also split working time by gate', () => {
  const res = computeStepTimes({
    transitions: timeline(41, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
      ['TESTS_APPROVED', 14],
      ['DRAFT_PR_OPEN', 44],
      ['ADV_REVIEW_CLEAN', 54],
      ['TAKEOVER', 56],
      ['MERGED', 176],
    ]),
  });
  const ticket = ticketOf(res, 41);
  assert.deepEqual(ticket.gateMinutes, { 2: 14, 3: 30, 4: 12 });
  assert.equal(ticket.workingMinutes, 56);
  assert.equal(ticket.humanWaitMinutes, 120);
  assert.equal(ticket.merged, true);
});

// ---------------------------------------------------------------------------
// Working time by kind of work
// ---------------------------------------------------------------------------

test('working time splits into dev, local gate, review and settle, with no minute twice', () => {
  const res = computeStepTimes({
    transitions: timeline(60, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
      ['TESTS_APPROVED', 14],
      ['DRAFT_PR_OPEN', 44],
      ['ADV_REVIEW_CLEAN', 54],
      ['TAKEOVER', 56],
      ['MERGED', 176],
    ]),
    gateReceipts: [
      // A gate run from minute 20 to 26, inside the build.
      { ts: at(26), issue: 60, passed: true, duration_seconds: 360 },
      // A gate run from minute 50 to 52, while the review was running.
      { ts: at(52), issue: 60, passed: true, duration_seconds: 120 },
      // A gate run while the ticket waited for a person is not worker time.
      { ts: at(100), issue: 60, passed: true, duration_seconds: 600 },
    ],
  });
  const ticket = ticketOf(res, 60);
  assert.deepEqual(ticket.bucketMinutes, { dev: 34, verify_gate: 8, reviewer: 12, ci_settle: 2 });
  const sum = Object.values(ticket.bucketMinutes).reduce((a, b) => a + b, 0);
  assert.equal(sum, ticket.workingMinutes, 'the four buckets add up to the working time');
});

test('overlapping gate runs count once, and a run across two steps is split between them', () => {
  const res = computeStepTimes({
    transitions: timeline(61, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 30],
      ['ADV_REVIEW_CLEAN', 50],
    ]),
    gateReceipts: [
      // Minutes 5 to 15 and 10 to 20: 15 minutes of gate time, not 20.
      { ts: at(15), issue: 61, passed: false, duration_seconds: 600 },
      { ts: at(20), issue: 61, passed: true, duration_seconds: 600 },
      // Minutes 26 to 34: 4 minutes in the build and 4 in the review.
      { ts: at(34), issue: 61, passed: true, duration_seconds: 480 },
    ],
  });
  const ticket = ticketOf(res, 61);
  assert.deepEqual(ticket.bucketMinutes, { dev: 11, verify_gate: 23, reviewer: 16, ci_settle: 0 });
  assert.equal(ticket.workingMinutes, 50);
});

test('paused or offline time is in none of the buckets', () => {
  const res = computeStepTimes({
    transitions: timeline(62, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 300],
      ['ADV_REVIEW_CLEAN', 310],
    ]),
    gateReceipts: [{ ts: at(290), issue: 62, passed: true, duration_seconds: 300 }],
  });
  const ticket = ticketOf(res, 62);
  // The build: 0-285 is one long gap; the gate ran 285-290; then ten minutes to the PR.
  assert.deepEqual(ticket.bucketMinutes, { dev: 10, verify_gate: 5, reviewer: 10, ci_settle: 0 });
  assert.equal(ticket.pausedOrOfflineMinutes, 285);
});

// ---------------------------------------------------------------------------
// The Scorecard
// ---------------------------------------------------------------------------

function threeMergedTickets() {
  const transitions = [
    ...timeline(101, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 10],
      ['TESTS_APPROVED', 14],
      ['DRAFT_PR_OPEN', 44],
      ['ADV_REVIEW_CLEAN', 54],
      ['TAKEOVER', 56],
      ['MERGED', 176],
    ]),
    ...timeline(102, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 20],
      ['TESTS_APPROVED', 26],
      ['DRAFT_PR_OPEN', 46],
      ['ADV_CHANGES_NEEDED', 58],
      ['REREVIEW_NEEDED', 658],
      ['ADV_REVIEW_CLEAN', 666],
      ['TAKEOVER', 670],
      ['MERGED', 700],
    ]),
    ...timeline(103, [
      ['PLAN_APPROVED', 0],
      ['RED_TESTS_READY', 30],
      ['TESTS_APPROVED', 38],
      ['DRAFT_PR_OPEN', 78],
      ['ADV_REVIEW_CLEAN', 86],
      ['TAKEOVER', 90],
      ['MERGED', 100],
    ]),
  ];
  const records = [
    [101, 10],
    [102, 20],
    [103, 60],
  ].map(([issue, steps], idx) => ({
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate: 6,
    merged: true,
    steps,
    advRounds: issue === 102 ? 2 : 1,
    // Old wall-clock figures. They must not reach any Scorecard number.
    tracksActiveDurations: true,
    activeGateDurationsMs: { 2: 9_999 * 60_000, 4: 9_999 * 60_000 },
    gateDurationsMs: { 1: 7_777 * 60_000, 5: 8_888 * 60_000 },
    humanWaitMs: 6_666 * 60_000,
    subPhaseMs: {
      devMs: (10 + idx * 10) * 60_000,
      verifyGateMs: (2 + idx) * 60_000,
      reviewerMs: 6 * 60_000,
      ciSettleMs: 0,
      idleHandoffMs: (1 + idx * 4) * 60_000,
    },
    updatedAtMs: T0 + idx * 60_000,
  }));
  return { records, transitions };
}

test('Scorecard headline time figures are medians with a p90 and a sample size', () => {
  const { records, transitions } = threeMergedTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.deepEqual(sc.kpis.workingMinutes, { median: 70, p90: 86, n: 3 });
  assert.deepEqual(sc.kpis.pausedOrOfflineMinutes, { median: 0, p90: 480, n: 3 });
  assert.deepEqual(sc.kpis.humanWaitMinutes, { median: 30, p90: 102, n: 3 });
  assert.deepEqual(sc.kpis.workerSteps, { median: 20, p90: 52, n: 3 });
  for (const gone of ['avgCycleMinutes', 'avgHumanWaitMinutes', 'avgWorkerSteps']) {
    assert.ok(!(gone in sc.kpis), `${gone} must be gone`);
  }
  assert.equal(sc.activityWindowMinutes, 60);
});

test('Scorecard gate times come from the step times, one sample per ticket and gate', () => {
  const { records, transitions } = threeMergedTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.deepEqual(
    sc.gateCycleTimes.map((g) => g.gate),
    [1, 2, 3, 4, 5]
  );
  const gate = (n) => sc.gateCycleTimes.find((g) => g.gate === n);
  assert.deepEqual(
    [gate(1).medianMinutes, gate(1).p90Minutes, gate(1).sampleCount],
    [0, 0, 0],
    'no event marks the start of planning, so Gate 1 has no measured time'
  );
  assert.deepEqual([gate(2).medianMinutes, gate(2).p90Minutes, gate(2).sampleCount], [26, 35.6, 3]);
  assert.deepEqual([gate(3).medianMinutes, gate(3).p90Minutes, gate(3).sampleCount], [30, 38, 3]);
  assert.deepEqual([gate(4).medianMinutes, gate(4).p90Minutes, gate(4).sampleCount], [12, 21.6, 3]);
  // Gate 5 is a person's review: its figure is waiting time and is marked as such.
  assert.deepEqual([gate(5).medianMinutes, gate(5).p90Minutes, gate(5).sampleCount], [30, 102, 3]);
  assert.equal(gate(5).kind, 'human');
  assert.equal(gate(4).kind, 'worker');
  for (const g of sc.gateCycleTimes) {
    assert.ok(g.label, 'each gate keeps its label');
    assert.ok(!('avgMinutes' in g));
  }
});

test('Scorecard lists every step with its median, p90, sample size and paused time', () => {
  const { records, transitions } = threeMergedTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.ok(Array.isArray(sc.stepTimes));
  const step = (key) => sc.stepTimes.find((s) => s.key === key);
  assert.deepEqual(step('write_tests'), {
    key: 'write_tests',
    label: step('write_tests').label,
    gate: 2,
    kind: 'worker',
    stepCount: 3,
    sampleCount: 3,
    medianMinutes: 20,
    p90Minutes: 28,
    pausedOrOfflineMinutes: 0,
    pausedCount: 0,
  });
  assert.equal(step('review_fix').stepCount, 1);
  assert.equal(step('review_fix').sampleCount, 0);
  assert.equal(step('review_fix').pausedOrOfflineMinutes, 600);
  assert.equal(step('review_fix').pausedCount, 1);
  assert.equal(step('human_review').medianMinutes, 30);
  assert.ok(!('tickets' in sc), 'the per-ticket list stays out of the answer');
});

test('the last-20 window measures only the tickets in the window', () => {
  const { records, transitions } = threeMergedTickets();
  // 20 newer tickets with no events at all push the three measured ones out.
  const newer = Array.from({ length: 20 }, (_, i) => ({
    key: `${SLUG}#${300 + i}`,
    repoSlug: SLUG,
    issue: 300 + i,
    gate: 3,
    updatedAtMs: T0 + 3_600_000 + i,
  }));
  const all = computeScorecard([...records, ...newer], { repoSlug: SLUG, transitions });
  assert.equal(all.kpis.workingMinutes.n, 3);
  const last20 = computeScorecard([...records, ...newer], {
    repoSlug: SLUG,
    transitions,
    window: 'last20',
  });
  assert.equal(last20.kpis.workingMinutes.n, 0);
  assert.equal(last20.stepTimes.find((s) => s.key === 'write_tests').stepCount, 0);
});

test('a ticket that is not merged is left out of the per-ticket headline figures', () => {
  const { records, transitions } = threeMergedTickets();
  const open = timeline(104, [
    ['PLAN_APPROVED', 0],
    ['RED_TESTS_READY', 50],
  ]);
  const sc = computeScorecard(
    [...records, { key: `${SLUG}#104`, repoSlug: SLUG, issue: 104, gate: 2, updatedAtMs: T0 + 10 }],
    { repoSlug: SLUG, transitions: [...transitions, ...open] }
  );
  assert.equal(sc.kpis.workingMinutes.n, 3);
  // Its finished step still counts as a step sample.
  assert.equal(sc.stepTimes.find((s) => s.key === 'write_tests').stepCount, 4);
});

test('latency buckets are built from the step times of merged tickets', () => {
  const { records, transitions } = threeMergedTickets();
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  const ls = sc.latencySummary;
  assert.equal(ls.sampleCount, 3);
  assert.deepEqual(
    ls.buckets.map((b) => b.key),
    ['dev', 'verify_gate', 'reviewer', 'ci_settle'],
    'idle handoff cannot be measured from the records, so it is gone'
  );
  const bucket = (key) => ls.buckets.find((b) => b.key === key);
  // dev (write tests + build + fixes): 40, 40 and 70 minutes.
  assert.deepEqual(
    [bucket('dev').medianMinutes, bucket('dev').p90Minutes, bucket('dev').sampleCount],
    [40, 64, 3]
  );
  // review (test verdict + adversarial verdicts): 14, 26 and 16 minutes.
  assert.deepEqual([bucket('reviewer').medianMinutes, bucket('reviewer').p90Minutes], [16, 24]);
  // settle (clean review to hand-over): 2, 4 and 4 minutes.
  assert.deepEqual([bucket('ci_settle').medianMinutes, bucket('ci_settle').p90Minutes], [4, 4]);
  // No gate receipts were given.
  assert.deepEqual([bucket('verify_gate').medianMinutes, bucket('verify_gate').sampleCount], [0, 3]);
  // Shares are of all working minutes: dev 150 of 216.
  assert.equal(bucket('dev').sharePct, 69);
  assert.equal(bucket('verify_gate').label, 'Local verify-gate');
  // Per-ticket totals are the working minutes: 56, 70 and 90.
  assert.equal(ls.totalMedianMinutes, 70);
  assert.equal(ls.totalP90Minutes, 86);
  assert.ok(!('totalAvgMinutes' in ls));
  for (const b of ls.buckets) assert.ok(!('avgMinutes' in b), b.key);
});

test('a ticket that is not merged is left out of the latency buckets', () => {
  const { records, transitions } = threeMergedTickets();
  const open = timeline(105, [
    ['PLAN_APPROVED', 0],
    ['RED_TESTS_READY', 55],
  ]);
  const sc = computeScorecard(
    [...records, { key: `${SLUG}#105`, repoSlug: SLUG, issue: 105, gate: 2, updatedAtMs: T0 + 10 }],
    { repoSlug: SLUG, transitions: [...transitions, ...open] }
  );
  assert.equal(sc.latencySummary.sampleCount, 3);
  assert.equal(sc.latencySummary.buckets.find((b) => b.key === 'dev').medianMinutes, 40);
});

function walk(value, visit, trail = '') {
  if (Array.isArray(value)) {
    value.forEach((v, i) => walk(v, visit, `${trail}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      visit({ key: k, value: v, trail: `${trail}.${k}` });
      walk(v, visit, `${trail}.${k}`);
    }
  }
}

// The inputs of a Scorecard with every time-bearing panel filled in: a slow scoped path, a
// scoped path that is already fixed, a slow default gate and a churning area. `rowExtra`
// is added to every history row.
function busyInputs(rowExtra = {}) {
  const { records, transitions } = threeMergedTickets();
  const slow = [201, 202, 203].map((issue, idx) => ({
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    area: 'area:web',
    gate: 6,
    merged: true,
    advRounds: 3,
    bounceOrigins: ['CODE_BUG'],
    changedFiles: ['web/console/src/Table.tsx'],
    updatedAtMs: T0 + 100_000 + idx,
  }));
  const fixed = [211, 212].map((issue, idx) => ({
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    area: 'area:docs',
    gate: 6,
    merged: true,
    changedFiles: ['docs/guide.md'],
    updatedAtMs: T0 + 200_000 + idx,
  }));
  const slowTimelines = [201, 202, 203].flatMap((issue) =>
    timeline(issue, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 40],
      ['ADV_CHANGES_NEEDED', 55],
      ['REREVIEW_NEEDED', 75],
      ['ADV_REVIEW_CLEAN', 85],
      ['TAKEOVER', 87],
      ['MERGED', 100],
    ])
  );
  const fixedTimelines = [211, 212].flatMap((issue) =>
    timeline(issue, [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 30],
      ['ADV_REVIEW_CLEAN', 38],
      ['TAKEOVER', 40],
      ['MERGED', 50],
    ])
  );
  const gateReceipts = [
    // The slow tickets' gate runs took 5, 6 and 7 minutes, ending at minute 30.
    ...[201, 202, 203].map((issue, idx) => ({
      ts: at(30),
      issue,
      head_oid: `slow${idx}`,
      passed: true,
      duration_seconds: (5 + idx) * 60,
    })),
    // The docs tickets' gate runs took 6 and 7 minutes, before the scoped gate existed.
    ...[211, 212].map((issue, idx) => ({
      ts: at(25),
      issue,
      head_oid: `docs${idx}`,
      passed: true,
      duration_seconds: (6 + idx) * 60,
    })),
    // Three recent quick runs under the scoped docs gate, with a slow gate command.
    ...[1, 2, 3].map((n) => ({
      ts: at(2_000 + n),
      issue: 300 + n,
      head_oid: `abc${n}`,
      passed: true,
      duration_seconds: 40 + n,
      gate_cmd_seconds: 80 + n * 10,
      changed_files: ['docs/guide.md'],
    })),
  ];
  return {
    records: [...records, ...slow, ...fixed].map((r) => ({ ...r, ...rowExtra })),
    options: {
      repoSlug: SLUG,
      transitions: [...transitions, ...slowTimelines, ...fixedTimelines],
      gateReceipts,
      scopedGates: { 'docs/**': 'python3 scripts/check_docs.py' },
      humanEscapes: demo.DEMO_HUMAN_ESCAPES.map((e) => ({ ...e, repo_slug: SLUG })),
    },
  };
}

function busyScorecard(rowExtra) {
  const { records, options } = busyInputs(rowExtra);
  return computeScorecard(records, options);
}

function assertNoBareAverage(card, name) {
  const badKeys = [];
  const badText = [];
  walk(card, ({ key, value, trail }) => {
    if (/avg|average|mean/i.test(key)) badKeys.push(trail);
    if (typeof value === 'string') {
      if (/\bavg\b/i.test(value)) badText.push(`${trail}: ${value}`);
      if (/averag/i.test(value)) badText.push(`${trail}: ${value}`);
    }
  });
  assert.deepEqual(badKeys, [], `${name}: keys that still carry an average`);
  assert.deepEqual(badText, [], `${name}: text that still reports an average`);
}

test('no time figure in the Scorecard answer is a bare average', () => {
  const card = busyScorecard();
  // The fixture must reach the panels that used to carry averages.
  const kinds = card.latencyBottlenecks.map((b) => b.kind).sort();
  assert.deepEqual(kinds, ['MULTI_ROUND_GATE4_CHURN', 'SCOPED_VERIFY_GATE']);
  assert.equal(card.latencyResolved.length, 1);
  assert.ok(card.slowGate, 'the slow default gate must be reported');
  assert.ok(card.operatorBrief.length >= 3);
  assertNoBareAverage(card, 'busy fixture');
  // And the short form the CLI prints by default.
  assertNoBareAverage(board.summarizeScorecard(card), 'summary');
});

test('figures the board kept from its own clock change no Scorecard time figure', () => {
  const absurd = {
    tracksActiveDurations: true,
    subPhaseMs: {
      devMs: 9e9,
      verifyGateMs: 8e9,
      reviewerMs: 7e9,
      ciSettleMs: 6e9,
      idleHandoffMs: 5e9,
    },
    activeGateDurationsMs: { 1: 4e9, 2: 4e9, 3: 4e9, 4: 4e9, 5: 4e9 },
    gateDurationsMs: { 1: 3e9, 2: 3e9, 3: 3e9, 4: 3e9, 5: 3e9 },
    humanWaitMs: 2e9,
  };
  const none = {
    tracksActiveDurations: undefined,
    subPhaseMs: undefined,
    activeGateDurationsMs: undefined,
    gateDurationsMs: undefined,
    humanWaitMs: undefined,
  };
  for (const window of ['all', 'last20']) {
    const loud = busyInputs(absurd);
    const quiet = busyInputs(none);
    // The whole answer is the same, not only the headline figures.
    assert.deepEqual(
      computeScorecard(loud.records, { ...loud.options, window }),
      computeScorecard(quiet.records, { ...quiet.options, window }),
      window
    );
  }
  // And the fixture does have time figures to change.
  const card = busyScorecard(absurd);
  assert.ok(card.kpis.workingMinutes.median > 0 && card.kpis.workingMinutes.median < 200);
  assert.ok(card.latencySummary.totalP90Minutes < 200);
});

test('latency findings carry a median, a p90 and a sample size, and say so in words', () => {
  const card = busyScorecard();
  const scoped = card.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE');
  assert.deepEqual(
    [scoped.prefix, scoped.medianMinutes, scoped.p90Minutes, scoped.sampleCount],
    ['web/console', 6, 6.8, 3]
  );
  assert.match(scoped.title, /median 6m/);
  assert.match(scoped.title, /p90 6\.8m, n=3/);

  // Idle handoff time cannot be measured from the records: no item, card or action is
  // built on it any more.
  assert.ok(!card.latencyBottlenecks.some((b) => b.kind === 'IDLE_HANDOFF_QUEUE'));
  assert.ok(!card.operatorBrief.some((c) => c.operatorAction?.action === 'optimize_handoffs'));
  assert.doesNotMatch(JSON.stringify(card), /idle|handoff/i);

  const churn = card.latencyBottlenecks.find((b) => b.kind === 'MULTI_ROUND_GATE4_CHURN');
  assert.equal(churn.area, 'area:web');
  // Gate 4 working time per ticket: 15 + 20 + 10 + 2 = 47 minutes, from the records.
  assert.deepEqual([churn.medianMinutes, churn.p90Minutes, churn.sampleCount], [47, 47, 3]);
  // Each ticket has two adversarial verdicts on record: a change request and the clean pass.
  assert.deepEqual(churn.advRounds, { median: 2, p90: 2, n: 3 });
  assert.match(churn.title, /median 2 Gate 4 adversarial rounds \(p90 2, n=3\)/);

  const fixed = card.latencyResolved[0];
  assert.equal(fixed.prefix, 'docs');
  assert.deepEqual([fixed.medianMinutes, fixed.p90Minutes, fixed.sampleCount], [6.5, 6.9, 2]);
  assert.equal(fixed.recentMedianMinutes, 0.7);
  assert.equal(fixed.recentRuns, 3);
  assert.match(fixed.rec.why, /median/);

  assert.deepEqual(card.slowGate, { medianSeconds: 100, p90Seconds: 108, runs: 3 });
  const texts = card.operatorBrief.map((c) => `${c.title} ${c.evidence}`).join('\n');
  assert.match(texts, /median of 100s \(p90 108s, n=3\)/);
});

test('operator actions send the median, the p90 and the sample size', async () => {
  const card = busyScorecard();
  const sent = [];
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-step-times-op-'));
  try {
    const send = async (body) =>
      board.executeOperatorAction(
        { conversationId: '11111111-2222-3333-4444-555555555555', repoDir, ...body },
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
    const scopedCard = card.operatorBrief.find((c) => c.operatorAction?.action === 'propose_scoped_gate');
    assert.ok(scopedCard, 'expected a scoped gate card in the brief');
    assert.ok(!('avgMinutes' in scopedCard.operatorAction));
    await send(scopedCard.operatorAction);
    assert.match(sent.at(-1), /median of 6m per local verify-gate run \(p90 6\.8m, n=3\)/);

    for (const msg of sent) assert.doesNotMatch(msg, /averag/i);

    // Called with no figures, the message still reads as a sentence.
    await send({ action: 'propose_scoped_gate', prefix: 'web' });
    assert.match(sent.at(-1), /median of several minutes per local verify-gate run/);

    // The idle handoff action is gone with the figure it was built on.
    const before = sent.length;
    const gone = await send({ action: 'optimize_handoffs' });
    assert.equal(gone.ok, false);
    assert.equal(sent.length, before, 'nothing is sent to the coordinator');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Reading the project's records
// ---------------------------------------------------------------------------

test('the activity window comes from activity_window_minutes in coordinator.json', (t) => {
  const events = timeline(501, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 45],
    ['ADV_REVIEW_CLEAN', 55],
  ]);
  const records = [{ key: `${SLUG}#501`, repoSlug: SLUG, issue: 501, gate: 4, updatedAtMs: T0 }];

  const byDefault = tmpProject(t, {});
  writeJsonl(path.join(byDefault.runtimeDir, 'transitions.jsonl'), events);
  const sc60 = buildRepoScorecard({ repoRoot: byDefault.repoDir, repoSlug: SLUG, records });
  assert.equal(sc60.activityWindowMinutes, 60);
  assert.equal(sc60.stepTimes.find((s) => s.key === 'build').medianMinutes, 45);

  const narrow = tmpProject(t, { activity_window_minutes: 30 });
  writeJsonl(path.join(narrow.runtimeDir, 'transitions.jsonl'), events);
  const sc30 = buildRepoScorecard({ repoRoot: narrow.repoDir, repoSlug: SLUG, records });
  assert.equal(sc30.activityWindowMinutes, 30);
  const build = sc30.stepTimes.find((s) => s.key === 'build');
  assert.equal(build.sampleCount, 0);
  assert.equal(build.pausedOrOfflineMinutes, 45);

  const broken = tmpProject(t, { activity_window_minutes: 'half an hour' });
  writeJsonl(path.join(broken.runtimeDir, 'transitions.jsonl'), events);
  assert.equal(
    buildRepoScorecard({ repoRoot: broken.repoDir, repoSlug: SLUG, records }).activityWindowMinutes,
    60
  );
});

test('the project Scorecard reads archived events, gate receipts and board messages', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  const [started, opened] = timeline(502, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 150],
  ]);
  // The first event was archived; the second is still in the live file.
  writeJsonl(path.join(runtimeDir, 'archive.jsonl'), [
    { archive_kind: 'transition', archived_at: at(500), ...started },
    {
      archive_kind: 'board',
      archived_at: at(500),
      seq: 3,
      time: at(100).replace('T', ' ').replace('Z', ' UTC'),
      agent: 'dev-502',
      issue: 502,
      text: '[#502] gate passed',
    },
  ]);
  writeJsonl(path.join(runtimeDir, 'transitions.jsonl'), [opened]);
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), [
    { ts: at(50), issue: 502, head_oid: 'abc1234', passed: true, duration_seconds: 600 },
  ]);
  const records = [{ key: `${SLUG}#502`, repoSlug: SLUG, issue: 502, gate: 4, updatedAtMs: T0 }];
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  const build = sc.stepTimes.find((s) => s.key === 'build');
  assert.equal(build.medianMinutes, 150);
  assert.equal(build.pausedOrOfflineMinutes, 0);
});

test('the gate time limit comes from gate_timeout_seconds in coordinator.json', (t) => {
  const events = timeline(503, [
    ['TESTS_APPROVED', 0],
    ['DRAFT_PR_OPEN', 30],
    ['ADV_REVIEW_CLEAN', 38],
    ['TAKEOVER', 40],
    ['MERGED', 50],
  ]);
  const receipts = [{ ts: at(20), issue: 503, head_oid: 'abc1234', passed: true, duration_seconds: 600 }];
  const records = [{ key: `${SLUG}#503`, repoSlug: SLUG, issue: 503, gate: 6, merged: true, updatedAtMs: T0 }];
  const gateMinutes = (config) => {
    const { repoDir, runtimeDir } = tmpProject(t, config);
    writeJsonl(path.join(runtimeDir, 'transitions.jsonl'), events);
    writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), receipts);
    const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
    return sc.latencySummary.buckets.find((b) => b.key === 'verify_gate').medianMinutes;
  };
  assert.equal(gateMinutes({}), 10);
  assert.equal(gateMinutes({ gate_timeout_seconds: 300 }), 5);
  assert.equal(gateMinutes({ gate_timeout_seconds: 'none' }), 10);
});

test('the Scorecard, the CLI answer and the board state say how many rows had no usable time', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
  );
  const transitionsFile = path.join(runtimeDir, 'transitions.jsonl');
  const archiveFile = path.join(runtimeDir, 'archive.jsonl');
  const good = timeline(504, [
    ['ADV_REVIEW_CLEAN', 0],
    ['BOUNCE', 600],
  ]);
  writeJsonl(transitionsFile, [
    good[0],
    { seq: 900, ts: '', issue: 504, event: 'TAKEOVER' },
    { seq: 901, ts: 'not a time', issue: 504, event: 'TAKEOVER' },
    good[1],
  ]);
  // An archived event with no time of its own.
  writeJsonl(archiveFile, [
    { archive_kind: 'transition', archived_at: at(5000), seq: 800, issue: 504, event: 'PLAN_APPROVED' },
  ]);
  const records = [{ key: `${SLUG}#504`, repoSlug: SLUG, issue: 504, gate: 4, updatedAtMs: T0 }];

  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(sc.skippedEvents, 3);
  // The archived row is not placed at the time it was archived.
  assert.equal(sc.stepTimes.find((s) => s.key === 'write_tests').stepCount, 0);

  const warnings = board.getDataWarnings(repoDir).filter((w) => w.kind === 'no_time');
  assert.equal(warnings.length, 2, JSON.stringify(board.getDataWarnings(repoDir)));
  const byFile = Object.fromEntries(warnings.map((w) => [path.basename(w.file), w.message]));
  assert.match(byFile['transitions.jsonl'], /^2 transition rows/);
  assert.match(byFile['transitions.jsonl'], /no usable time/);
  assert.match(byFile['archive.jsonl'], /^1 transition row /);

  // The CLI answer carries them.
  const card = board.runScorecardCli({ repoDir });
  assert.equal(card.skippedEvents, 3);
  assert.equal(card.dataWarnings.filter((w) => w.kind === 'no_time').length, 2);
  // So does the board state, which the page banner shows.
  fs.writeFileSync(
    path.join(runtimeDir, 'members.json'),
    JSON.stringify({
      title: 'Local Board',
      members: { 'dev-504': { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'dev' } },
    })
  );
  const state = board.buildFullState({ explicitRepoDir: repoDir }, null, { nowMs: Date.now() });
  assert.equal(state.dataWarnings.filter((w) => w.kind === 'no_time').length, 2);

  // Once the rows carry a time the warnings are gone.
  writeJsonl(transitionsFile, [good[0], { seq: 900, ts: at(5), issue: 504, event: 'TAKEOVER' }, good[1]]);
  fs.rmSync(archiveFile);
  const fixed = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(fixed.skippedEvents, 0);
  assert.deepEqual(
    board.getDataWarnings(repoDir).filter((w) => w.kind === 'no_time'),
    []
  );
});

// ---------------------------------------------------------------------------
// The page and Demo Mode
// ---------------------------------------------------------------------------

const APP_JS = readBoardUiSource(BOARD_DIR);

test('the page shows median, p90 and sample size, with paused or offline as its own figure', () => {
  const { records, transitions } = threeMergedTickets();
  const html = renderScorecardHtml(computeScorecard(records, { repoSlug: SLUG, transitions }));
  // Working time tile: median 70m, p90 86m, 3 merged tickets.
  assert.match(html, /Working Time/);
  assert.match(html, />70m</);
  assert.match(html, /p90 86m/);
  assert.match(html, /n=3/);
  // Paused or offline is its own figure beside it.
  assert.match(html, /Paused or Offline/i);
  assert.match(html, /p90 480m/);
  // Waiting for a person.
  assert.match(html, /p90 102m/);
  // Worker steps.
  assert.match(html, /p90 52/);
  // Gate bars. Gate 1 has nothing measured, so it shows a dash and its empty sample only.
  assert.match(html, /26m/);
  assert.match(html, /p90 35\.6m/);
  assert.match(html, /—\s*<span[^>]*>\(n=0\)<\/span>/);
  assert.doesNotMatch(html, /p90 0m, n=0/);
  // The step table.
  assert.match(html, /Draft PR to first adversarial verdict/);
  // The window the figures use.
  assert.match(html, /60 minutes/);
  // The headline tiles are about merged tickets; the gate and step figures use every
  // finished step, and each says which.
  assert.match(html, /n=3 merged tickets/);
  assert.match(html, /Gate 1–5 Working-Time Breakdown[\s\S]{0,400}open tickets included/);
  assert.match(html, /Step Times[\s\S]{0,400}open tickets included/);
  // Latency strip: four kinds of work, built from the same records.
  assert.match(html, /Dev Coding &amp; Tests/);
  assert.match(html, /p90 64m/);
  assert.doesNotMatch(html, /Idle/);
  assert.doesNotMatch(html, /wall-clock/i);
  const withoutRounds = html.replace(/Avg Adv Rnds/g, '').replace(/average adversarial rounds/gi, '');
  assert.doesNotMatch(withoutRounds, /\bavg\b|average|\bmean\b/i);
});

test('the page copes with a Scorecard that has no time figures yet', () => {
  const html = renderScorecardHtml(
    computeScorecard([{ key: `${SLUG}#1`, repoSlug: SLUG, issue: 1, gate: 2, updatedAtMs: T0 }], {
      repoSlug: SLUG,
    })
  );
  assert.match(html, /Working Time/);
  assert.match(html, /Paused or Offline/i);
  assert.match(html, /n=0/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('the page source no longer reports an average', () => {
  // Review rounds are a median with a p90 and a sample size too, so no average is left.
  assert.deepEqual(
    [...APP_JS.matchAll(/\w*avg\w*/gi)].map((m) => m[0]),
    []
  );
  assert.deepEqual(
    [...APP_JS.matchAll(/[^\n]*\b(?:average|mean)\b[^\n]*/gi)].map((m) => m[0].trim().slice(0, 120)),
    []
  );
  assert.match(APP_JS, /medianMinutes/);
  assert.match(APP_JS, /p90Minutes/);
  assert.match(APP_JS, /pausedOrOfflineMinutes/);
  const indexHtml = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(indexHtml, /\bavg\b|\baverage\b/i);
});

test('Demo Mode shows the new time figures and no averages', () => {
  const card = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  assert.ok(card.kpis.workingMinutes.n >= 5, 'the demo has measured merged tickets');
  assert.ok(card.kpis.workingMinutes.median > 0);
  assert.ok(card.kpis.humanWaitMinutes.n >= 3);
  assert.ok(card.kpis.pausedOrOfflineMinutes.p90 > 0, 'the demo shows a paused stretch');
  assert.ok(card.stepTimes.filter((s) => s.sampleCount > 0).length >= 6);
  assert.ok(card.gateCycleTimes.find((g) => g.gate === 3).sampleCount >= 5);
  assert.ok(card.latencySummary.sampleCount >= 5, 'the demo latency strip has measured tickets');
  assert.ok(
    card.latencyBottlenecks.some((b) => b.kind === 'SCOPED_VERIFY_GATE'),
    'the demo still shows a slow scoped path'
  );
  assertNoBareAverage(card, 'demo');
  const fixtureSource = fs.readFileSync(path.join(BOARD_DIR, 'demo_fixtures.mjs'), 'utf8');
  assert.doesNotMatch(fixtureSource, /avg\w*Minutes|recentAvg|\bavg\b/i);
});
