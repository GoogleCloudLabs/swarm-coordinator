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

// #184: every board card carries an `activity` object (state, label, reason, since,
// blockerRef) derived from runtime files, and the Board UI shows it as a status strip,
// a Peek Drawer provenance section and a header filter bar.

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const { buildFullState, invalidateStateSnapshotCache } = board;

const NOW = Date.parse('2026-11-14T05:00:00Z');
const SLUG = 'acme-org/widget-api';
const WEB = `https://github.com/${SLUG}`;
const SIX_STATES = ['needs_you', 'active', 'running_checks', 'queued', 'blocked', 'parked'];
const UI_SRC = readBoardUiSource(BOARD_DIR);

const tr = (seq, issue, event, ts, extra = {}) => ({
  seq,
  ts,
  issue,
  pr: null,
  event,
  agent: 'coordinator',
  ...extra,
});

const devMember = (n, extra = {}) => ({
  conversation_id: `11111111-0000-4000-8000-000000000${n}`,
  role: 'dev',
  model: 'model-a',
  ...extra,
});

const openPr = (number, issue, extra = {}) => ({
  number,
  title: `feat: change for #${issue} (#${issue})`,
  url: `${WEB}/pull/${number}`,
  is_draft: false,
  head_branch: `feat/${issue}-change`,
  base_branch: 'main',
  head_oid: '0000000000000000000000000000000000000001',
  closing_issues: [issue],
  related_issues: [],
  pending_checks: [],
  failing_checks: [],
  passing_checks_count: 3,
  ...extra,
});

function snapshot({
  members = {},
  transitions = [],
  prs = [],
  gateQueue = null,
  backlog = undefined,
  boardMsgs = [],
  repo = {},
} = {}) {
  invalidateStateSnapshotCache();
  return buildFullState(
    {},
    {
      nowMs: NOW,
      swarm: {
        id: 'fd8d2f19-3333-4333-8333-333333333184',
        isLocalBoard: false,
        isLive: true,
        isArchived: false,
        title: 'Card activity fixture',
        members,
      },
      repo: {
        repoSlug: SLUG,
        webBaseUrl: WEB,
        mergedRetentionHours: 24,
        settleSeconds: 300,
        ...repo,
      },
      boardMsgs,
      transitions,
      issues: {},
      prs,
      mergedPrs: {},
      prsUpdatedAt: NOW,
      gateQueue,
      backlog,
    },
    { nowMs: NOW }
  );
}

const card = (snap, issue) => {
  const t = snap.tickets.find((x) => x.issue === issue);
  assert.ok(t, `Expected a card for #${issue}`);
  assert.ok(t.activity && typeof t.activity === 'object', `Expected #${issue}.activity`);
  return t;
};

const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Backend: /api/state activity derivation
// ---------------------------------------------------------------------------

test('AC1: gate_queue.json running slot is running_checks and FIFO waiters are queued with their position', () => {
  const snap = snapshot({
    members: {
      // dev-902 is still "working" inside verify-gate: the running slot must win.
      'dev-902': devMember(902, { wake_mode: 'working' }),
      'dev-903': devMember(903),
    },
    transitions: [
      tr(1, 902, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(2, 902, 'TESTS_APPROVED', '2026-11-14T04:50:00Z'),
      tr(3, 903, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
    ],
    gateQueue: {
      max_parallel_gates: 2,
      entries: [
        {
          seq: 1,
          issue: 902,
          pid: process.pid,
          state: 'running',
          slot: 0,
          max_parallel_gates: 2,
          enqueued_at: '2026-11-14T04:59:00Z',
          started_at: '2026-11-14T04:59:31Z',
        },
        // An older waiter for an issue with no card puts #903 second in line.
        { seq: 2, issue: 999, pid: process.pid, state: 'queued', enqueued_at: '2026-11-14T04:57:00Z' },
        { seq: 3, issue: 903, pid: process.pid, state: 'queued', enqueued_at: '2026-11-14T04:58:00Z' },
      ],
    },
  });

  const running = card(snap, 902).activity;
  assert.equal(running.state, 'running_checks');
  assert.equal(running.label, 'Running checks');
  assert.equal(running.reason, 'verify-gate slot 1/2');
  assert.equal(running.blockerRef.kind, 'gate_slot');
  assert.equal(running.blockerRef.slot, 1);
  assert.equal(running.blockerRef.maxSlots, 2);
  assert.equal(running.since, '2026-11-14T04:59:31.000Z');
  assert.equal(running.elapsedSec, 29);

  const queued = card(snap, 903).activity;
  assert.equal(queued.state, 'queued');
  assert.equal(queued.label, 'Queued');
  assert.equal(queued.reason, 'Gate FIFO #2');
  assert.equal(queued.blockerRef.kind, 'gate_queue');
  assert.equal(queued.blockerRef.position, 2);
  assert.equal(queued.since, '2026-11-14T04:58:00.000Z');
  assert.equal(queued.elapsedSec, 120);
});

test('AC1: working dev-*, test-rev-* and adv-rev-* workers make a card active with elapsed time', () => {
  const snap = snapshot({
    members: {
      'dev-901': devMember(901, { wake_mode: 'working' }),
      'dev-904': devMember(904),
      'test-rev-904': devMember(9041, { role: 'test-rev', wake_mode: 'working' }),
      'dev-905': devMember(905),
      'adv-rev-905': devMember(9051, { role: 'adv-rev', wake_mode: 'working' }),
    },
    transitions: [
      tr(1, 901, 'PLAN_APPROVED', '2026-11-14T04:40:00Z'),
      tr(2, 904, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(3, 904, 'RED_TESTS_READY', '2026-11-14T04:45:00Z', { agent: 'dev-904' }),
      tr(4, 905, 'PLAN_APPROVED', '2026-11-14T04:00:00Z'),
      tr(5, 905, 'TESTS_APPROVED', '2026-11-14T04:20:00Z'),
      tr(6, 905, 'DRAFT_PR_OPEN', '2026-11-14T04:40:00Z', { pr: 1905, agent: 'dev-905' }),
    ],
  });

  const dev = card(snap, 901);
  assert.equal(dev.activity.state, 'active');
  assert.equal(dev.activity.label, 'Active');
  assert.equal(dev.activity.reason, 'dev-901 coding');
  assert.equal(dev.activity.blockerRef.kind, 'worker');
  assert.equal(dev.activity.blockerRef.worker, 'dev-901');
  assert.ok(dev.activity.elapsedSec > 0, 'active cards carry a positive elapsed time');
  assert.equal(dev.activity.elapsedSec, dev.batonElapsedSec);
  assert.equal(dev.activity.since, iso(NOW - dev.batonElapsedSec * 1000));

  const testRev = card(snap, 904).activity;
  assert.equal(testRev.state, 'active');
  assert.equal(testRev.reason, 'test-rev-904 reviewing tests');

  const advRev = card(snap, 905).activity;
  assert.equal(advRev.state, 'active');
  assert.equal(advRev.reason, 'adv-rev-905 reviewing');
});

test('AC1: READY_FOR_MANUAL_MERGE, AWAITING_WAVE_REVIEW and WAITING_HUMAN_REVIEW cards need you', () => {
  const snap = snapshot({
    transitions: [
      tr(1, 914, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1914 }),
      tr(2, 917, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1917 }),
      tr(3, 918, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1918 }),
    ],
    prs: [
      openPr(1914, 914, { next_action: 'READY_FOR_MANUAL_MERGE', ci_settled_5m: true, settle_seconds_remaining: 0 }),
      openPr(1917, 917, { next_action: 'AWAITING_WAVE_REVIEW', ci_settled_5m: true, settle_seconds_remaining: 0 }),
      openPr(1918, 918, { next_action: 'WAITING_HUMAN_REVIEW', ci_settled_5m: true, settle_seconds_remaining: 0 }),
    ],
  });
  const manual = card(snap, 914).activity;
  assert.equal(manual.state, 'needs_you');
  assert.equal(manual.label, 'Needs you');
  assert.equal(manual.reason, 'Ready for manual merge');
  assert.equal(manual.blockerRef.kind, 'pr');
  assert.equal(manual.blockerRef.number, 1914);
  assert.equal(manual.blockerRef.url, `${WEB}/pull/1914`);

  assert.equal(card(snap, 917).activity.state, 'needs_you');
  assert.equal(card(snap, 917).activity.reason, 'Awaiting wave review');
  assert.equal(card(snap, 918).activity.state, 'needs_you');
  assert.equal(card(snap, 918).activity.reason, 'Awaiting human review');
});

test('AC2/AC5 (#290): WAITING_HUMAN_REVIEW and AWAITING_WAVE_REVIEW surface human_review_hold_reason in detail', () => {
  const snap = snapshot({
    transitions: [
      tr(1, 919, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1919 }),
      tr(2, 920, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1920 }),
    ],
    prs: [
      openPr(1919, 919, {
        next_action: 'WAITING_HUMAN_REVIEW',
        ci_settled_5m: true,
        settle_seconds_remaining: 0,
        human_review_hold: true,
        human_review_hold_reason: "label 'needs-human-review' on issue #919",
      }),
      openPr(1920, 920, {
        next_action: 'AWAITING_WAVE_REVIEW',
        ci_settled_5m: true,
        settle_seconds_remaining: 0,
        human_review_hold: true,
        human_review_hold_reason: "label 'needs-human-review' on PR #1920",
      }),
    ],
  });
  const humanCard = card(snap, 919);
  assert.equal(humanCard.activity.state, 'needs_you');
  assert.match(humanCard.activity.detail, /needs-human-review.*#919/);

  const waveCard = card(snap, 920);
  assert.equal(waveCard.activity.state, 'needs_you');
  assert.equal(waveCard.batonBucket, 'human_wait');
  assert.match(waveCard.activity.detail, /needs-human-review.*#1920/);
});

test('AC1: a [NEEDS_DECISION] escalation names its card as needs_you; other cards are untouched', () => {
  const snap = snapshot({
    members: { 'dev-906': devMember(906), 'dev-911': devMember(911) },
    transitions: [
      tr(1, 906, 'PLAN_APPROVED', '2026-11-14T04:40:00Z'),
      tr(2, 911, 'PLAN_APPROVED', '2026-11-14T04:59:00Z'),
    ],
    boardMsgs: [
      {
        seq: 50,
        time: '2026-11-14 04:59:00 UTC',
        agent: 'coordinator',
        text: '[#906] [NEEDS_DECISION] Pick a retry policy for the queue.\nOptions: A or B',
      },
    ],
  });
  assert.equal(snap.escalation?.issue, 906, 'fixture precondition: the board escalation targets #906');
  const decision = card(snap, 906).activity;
  assert.equal(decision.state, 'needs_you');
  assert.equal(decision.reason, 'Decision needed');
  assert.equal(decision.blockerRef.kind, 'decision');
  assert.notEqual(card(snap, 911).activity.state, 'needs_you');
});

test('AC1: pending remote CI checks are running_checks and list the check names', () => {
  const snap = snapshot({
    transitions: [tr(1, 915, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1915 })],
    prs: [openPr(1915, 915, { next_action: 'WAITING_CI', pending_checks: ['lint', 'unit-tests'] })],
  });
  const ci = card(snap, 915).activity;
  assert.equal(ci.state, 'running_checks');
  assert.equal(ci.reason, 'CI: 2 pending');
  assert.equal(ci.blockerRef.kind, 'checks');
  assert.deepEqual(ci.blockerRef.checks, ['lint', 'unit-tests']);
  assert.equal(ci.blockerRef.url, `${WEB}/pull/1915`);
});

test('AC1: a worker stopped on a model quota error is queued on the quota floor', () => {
  const snap = snapshot({
    members: {
      'dev-912': devMember(912, {
        tr: { runState: 'error', quotaError: true, errorReason: '429 quota', mtime: NOW, totalSteps: 3 },
      }),
    },
    transitions: [tr(1, 912, 'PLAN_APPROVED', '2026-11-14T04:50:00Z')],
  });
  const quota = card(snap, 912).activity;
  assert.equal(quota.state, 'queued');
  assert.equal(quota.reason, 'Model quota floor');
  assert.equal(quota.blockerRef.kind, 'quota');
  assert.equal(quota.blockerRef.worker, 'dev-912');
});

test('AC1: open Depends-on blockers, file locks and missing ready labels block an idle card', () => {
  const snap = snapshot({
    members: {
      'dev-907': devMember(907),
      'dev-908': devMember(908),
      'dev-909': devMember(909),
      'dev-913': devMember(913),
      // Same open blocker as #907, but a dev is coding: active work outranks the blocker.
      'dev-919': devMember(919, { wake_mode: 'working' }),
    },
    transitions: [
      tr(1, 907, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(2, 908, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(3, 909, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(4, 913, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
      tr(5, 919, 'PLAN_APPROVED', '2026-11-14T04:30:00Z'),
    ],
    backlog: {
      ready_labels: ['ready'],
      active_edit_files: { 'src/server.py': [26], 'src/own.py': [913] },
      soft_ready: [
        { number: 907, title: 'Needs #17 first', open_blockers: [17] },
        { number: 919, title: 'Also needs #17', open_blockers: [17] },
      ],
      dispatchable_ready: [
        {
          number: 908,
          title: 'Touches the server',
          mentioned_active_edit_files: [{ path: 'src/server.py', prs: [26] }],
        },
        {
          number: 913,
          title: 'Holds its own lock',
          mentioned_active_edit_files: [{ path: 'src/own.py', prs: [913] }],
        },
      ],
      not_ready: [{ number: 909, title: 'No ready label yet', labels: [] }],
    },
  });

  const dep = card(snap, 907).activity;
  assert.equal(dep.state, 'blocked');
  assert.equal(dep.label, 'Blocked');
  assert.equal(dep.reason, 'Waiting on #17');
  assert.equal(dep.blockerRef.kind, 'issue');
  assert.equal(dep.blockerRef.number, 17);
  assert.equal(dep.blockerRef.url, `${WEB}/issues/17`);

  const lock = card(snap, 908).activity;
  assert.equal(lock.state, 'blocked');
  assert.equal(lock.reason, 'File lock: server.py (#26)');
  assert.equal(lock.blockerRef.kind, 'file_lock');
  assert.equal(lock.blockerRef.path, 'src/server.py');
  assert.equal(lock.blockerRef.owner, 26);
  assert.equal(lock.blockerRef.url, `${WEB}/pull/26`);

  const label = card(snap, 909).activity;
  assert.equal(label.state, 'blocked');
  assert.equal(label.reason, 'Missing label: ready');
  assert.equal(label.blockerRef.kind, 'label');
  assert.deepEqual(label.blockerRef.labels, ['ready']);

  assert.notEqual(card(snap, 913).activity.state, 'blocked', 'a lock the card holds itself does not block it');
  assert.equal(card(snap, 919).activity.state, 'active', 'a coding dev outranks a dependency blocker');
});

test('AC1: parked separates a healthy bot-settle countdown and short handoff from a stall', () => {
  const snap = snapshot({
    members: { 'dev-910': devMember(910), 'dev-911': devMember(911) },
    transitions: [
      tr(1, 916, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1916 }),
      tr(2, 910, 'PLAN_APPROVED', '2026-11-14T04:00:00Z'),
      tr(3, 911, 'PLAN_APPROVED', '2026-11-14T04:59:00Z'),
    ],
    prs: [openPr(1916, 916, { next_action: 'WAITING_5M_BOT_SETTLE', settle_seconds_remaining: 180, ci_settled_5m: false })],
  });

  const settle = card(snap, 916).activity;
  assert.equal(settle.state, 'parked');
  assert.equal(settle.label, 'Parked');
  assert.equal(settle.reason, 'Bot settle 3m left');
  assert.equal(settle.healthyWait, true);
  assert.equal(settle.stalled, false);
  assert.equal(settle.blockerRef.kind, 'settle');
  assert.equal(settle.blockerRef.remainingSec, 180);

  const stall = card(snap, 910);
  assert.equal(stall.batonBucket, 'idle_handoff', 'fixture precondition: nobody holds the baton');
  assert.equal(stall.activity.state, 'parked');
  assert.equal(stall.activity.label, 'Stalled');
  assert.equal(stall.activity.reason, 'Idle 1h 0m');
  assert.equal(stall.activity.healthyWait, false);
  assert.equal(stall.activity.stalled, true);
  assert.match(stall.activity.detail, /no active gate, CI or dependency blocker/i);

  const brief = card(snap, 911).activity;
  assert.equal(brief.state, 'parked');
  assert.equal(brief.label, 'Parked');
  assert.equal(brief.reason, 'Handoff 1m');
  assert.equal(brief.healthyWait, true);
  assert.equal(brief.stalled, false);
});

test('AC1: every card in /api/state carries one of the six states, plus a since timestamp', () => {
  const snap = snapshot({
    members: { 'dev-901': devMember(901, { wake_mode: 'working' }), 'dev-910': devMember(910) },
    transitions: [
      tr(1, 901, 'PLAN_APPROVED', '2026-11-14T04:40:00Z'),
      tr(2, 910, 'PLAN_APPROVED', '2026-11-14T04:00:00Z'),
      tr(3, 916, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1916 }),
    ],
    prs: [openPr(1916, 916, { next_action: 'WAITING_5M_BOT_SETTLE', settle_seconds_remaining: 180, ci_settled_5m: false })],
  });
  assert.ok(snap.tickets.length >= 3);
  for (const t of snap.tickets) {
    assert.ok(SIX_STATES.includes(t.activity?.state), `#${t.issue} has state ${t.activity?.state}`);
    for (const key of ['label', 'reason', 'since']) {
      assert.equal(typeof t.activity[key], 'string', `#${t.issue}.activity.${key}`);
    }
    assert.ok('blockerRef' in t.activity, `#${t.issue}.activity.blockerRef present (object or null)`);
    assert.ok(Number.isFinite(Date.parse(t.activity.since)), `#${t.issue}.activity.since is ISO`);
  }
});

test('AC1: Up Next rows carry activity for wave lane capacity and open blockers', () => {
  const snap = snapshot({
    repo: { hostCapacity: { recommendedWaveLanes: 2 } },
    backlog: {
      ready_labels: ['ready'],
      dispatchable_ready: [
        { number: 920, title: 'Lane one' },
        { number: 921, title: 'Lane two' },
        { number: 922, title: 'Over the lane cap' },
      ],
      soft_ready: [{ number: 923, title: 'Waits on #17', open_blockers: [17] }],
    },
  });
  const row = (n) => snap.upNext.items.find((it) => it.issue === n);
  assert.deepEqual(snap.upNext.waveDeferredIds, [922], 'fixture precondition');
  assert.ok(row(922).activity, 'Expected Up Next row #922 to carry activity');
  assert.equal(row(922).activity.state, 'queued');
  assert.equal(row(922).activity.reason, 'Wave lane cap (2 lanes)');
  assert.equal(row(922).activity.blockerRef.kind, 'wave_lanes');
  assert.equal(row(922).activity.blockerRef.lanes, 2);
  assert.ok(row(923).activity, 'Expected Up Next row #923 to carry activity');
  assert.equal(row(923).activity.state, 'blocked');
  assert.equal(row(923).activity.reason, 'Waiting on #17');
  assert.notEqual(row(920).activity?.state, 'queued', 'a row inside the lane cap is not queued');
});

test('AC1: deriveCardActivity covers verify-wave slots, operator pause, parent-PR waits and merged cards', () => {
  const { deriveCardActivity } = board;
  assert.equal(typeof deriveCardActivity, 'function', 'main.mjs re-exports deriveCardActivity');
  const base = {
    issue: 950,
    gate: 3,
    batonBucket: 'idle_handoff',
    batonElapsedSec: 30,
    stageEnteredAtMs: NOW - 30_000,
    workers: [],
    activeWorker: null,
    pr: null,
  };

  const wave = deriveCardActivity({
    ticket: { ...base },
    gateQueueEntry: { state: 'running', kind: 'verify-wave', startedAtMs: NOW - 90_000 },
    nowMs: NOW,
    webBaseUrl: WEB,
  });
  assert.equal(wave.state, 'running_checks');
  assert.equal(wave.reason, 'verify-wave running');
  assert.equal(wave.blockerRef.kind, 'verify_wave');
  assert.equal(wave.elapsedSec, 90);

  const paused = deriveCardActivity({
    ticket: { ...base, paused: true, batonBucket: 'human_wait' },
    nowMs: NOW,
    webBaseUrl: WEB,
  });
  assert.equal(paused.state, 'parked');
  assert.equal(paused.reason, 'Paused by operator');
  assert.equal(paused.healthyWait, true);
  assert.equal(paused.stalled, false);

  const parent = deriveCardActivity({
    ticket: { ...base, gate: 4, localPrePrReady: true, preStageParentPr: 480, batonBucket: 'human_wait' },
    nowMs: NOW,
    webBaseUrl: WEB,
  });
  assert.equal(parent.state, 'blocked');
  assert.equal(parent.reason, 'Waiting on PR #480');
  assert.equal(parent.blockerRef.kind, 'pr');
  assert.equal(parent.blockerRef.url, `${WEB}/pull/480`);

  const merged = deriveCardActivity({
    ticket: { ...base, gate: 6, terminal: true, batonBucket: 'merged', mergedAtMs: NOW - 600_000 },
    nowMs: NOW,
    webBaseUrl: WEB,
  });
  assert.equal(merged.state, 'parked');
  assert.equal(merged.label, 'Merged');
  assert.equal(merged.terminal, true);
});

test('AC1 & AC5: prototype-named backlog paths and sub-phases cannot crash or fake an activity', () => {
  const { buildActivityIndex, deriveCardActivity } = board;
  const index = buildActivityIndex({
    active_edit_files: { __proto__: [26], 'src/real.py': [27] },
    dispatchable_ready: [
      {
        number: 960,
        title: 'Names prototype keys as files',
        mentioned_active_edit_files: [{ path: 'constructor' }, { path: 'toString' }, { path: '__proto__' }],
      },
    ],
  });
  assert.equal(Object.getPrototypeOf(index.activeEditFiles), null, 'path map has no prototype');
  assert.equal({}.polluted, undefined);
  const idle = { issue: 960, gate: 2, batonBucket: 'idle_handoff', batonElapsedSec: 30, workers: [], pr: null };
  const fromLocks = deriveCardActivity({ ticket: idle, index, nowMs: NOW, webBaseUrl: WEB });
  assert.ok(SIX_STATES.includes(fromLocks.state));
  assert.notEqual(fromLocks.state, 'blocked', 'a prototype key is not a lock anyone holds');

  for (const subPhase of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const a = deriveCardActivity({ ticket: { ...idle, subPhase }, nowMs: NOW, webBaseUrl: WEB });
    assert.notEqual(a.state, 'needs_you', `subPhase ${subPhase} is not an operator action`);
    assert.equal(typeof a.reason, 'string');
  }

  const upNext = { items: [{ issue: 960, openBlockers: [] }], waveDeferredIds: [], recommendedWaveLanes: 0 };
  board.annotateUpNextActivity(upNext, index, { nowMs: NOW, webBaseUrl: WEB });
  assert.notEqual(upNext.items[0].activity?.state, 'blocked');
});

test('AC1: a working adv-rerev-* bounce re-reviewer makes the card active', () => {
  const { deriveCardActivity } = board;
  const a = deriveCardActivity({
    ticket: {
      issue: 961,
      gate: 4,
      batonBucket: 'reviewer',
      batonElapsedSec: 240,
      activeWorker: null,
      workers: [
        { name: 'dev-961', state: 'waiting', killed: false },
        { name: 'adv-rerev-961', state: 'working', killed: false },
      ],
      pr: { number: 1961, url: `${WEB}/pull/1961`, isStub: false },
    },
    nowMs: NOW,
    webBaseUrl: WEB,
  });
  assert.equal(a.state, 'active');
  assert.equal(a.reason, 'adv-rerev-961 reviewing');
  assert.equal(a.blockerRef.worker, 'adv-rerev-961');
  assert.equal(a.elapsedSec, 240);
});

test('AC1: a merge-ready Gate 5 PR while pr-mgr sleeps is a healthy wait, not a stall', () => {
  const snap = snapshot({
    members: { 'pr-mgr': { conversation_id: '22222222-0000-4000-8000-000000000001', role: 'pr-mgr', model: 'model-a' } },
    transitions: [tr(1, 962, 'TAKEOVER', '2026-11-14T04:50:00Z', { pr: 1962 })],
    prs: [
      openPr(1962, 962, {
        next_action: 'READY_TO_MERGE',
        ci_settled_5m: true,
        settle_seconds_remaining: 0,
        approved_by: ['reviewer-a'],
        review_decision: 'APPROVED',
      }),
    ],
  });
  const t = card(snap, 962);
  assert.equal(t.batonBucket, 'idle_handoff', 'fixture precondition: nobody holds the baton between pr-mgr polls');
  assert.ok(t.batonElapsedSec >= 180, 'fixture precondition: idle past the stall threshold');
  assert.equal(t.activity.state, 'parked');
  assert.equal(t.activity.label, 'Parked');
  assert.equal(t.activity.reason, 'Ready to merge');
  assert.equal(t.activity.healthyWait, true);
  assert.equal(t.activity.stalled, false);
  assert.equal(t.activity.blockerRef.kind, 'pr');
  assert.equal(t.activity.blockerRef.url, `${WEB}/pull/1962`);
});

test('AC1: demo mode cards carry activity too', () => {
  invalidateStateSnapshotCache();
  const demo = buildFullState({ demo: true });
  assert.ok(demo.tickets.length > 0);
  for (const t of demo.tickets) {
    assert.ok(SIX_STATES.includes(t.activity?.state), `demo #${t.issue} has state ${t.activity?.state}`);
  }
});

// ---------------------------------------------------------------------------
// UI: card strip, filter bar, Peek Drawer provenance, escaping
// ---------------------------------------------------------------------------

function extractFn(name) {
  const sig = `function ${name}(`;
  const start = UI_SRC.indexOf(sig);
  assert.ok(start >= 0, `Expected function ${name} in the board UI source`);
  const end = UI_SRC.indexOf('\n}\n', start);
  assert.ok(end > start, `Expected closing brace for ${name}`);
  return UI_SRC.slice(start, end + 2);
}

// New UI helpers may rely only on esc, tipAttr, safeHref and formatStageDuration.
function uiHelpers(extraNames = [], extraCtx = {}) {
  const ctx = vm.createContext({ ui: { lastData: { repo: { webBaseUrl: WEB } } }, ...extraCtx });
  const names = ['esc', 'tipAttr', 'safeHref', 'formatStageDuration', ...extraNames];
  vm.runInContext(
    `${names.map(extractFn).join('\n')}\n${names.map((n) => `this.${n} = ${n};`).join('\n')}`,
    ctx
  );
  return ctx;
}

const XSS = '<img src=x onerror=alert(1)>';

function sampleTickets() {
  return [
    { issue: 1, gate: 3, activity: { state: 'active', label: 'Active', reason: 'dev-1 coding', since: iso(NOW - 600_000), elapsedSec: 600, blockerRef: { kind: 'worker', worker: 'dev-1' } } },
    { issue: 2, gate: 3, activity: { state: 'running_checks', label: 'Running checks', reason: 'verify-gate slot 1/2', since: iso(NOW - 29_000), elapsedSec: 29, blockerRef: { kind: 'gate_slot', slot: 1, maxSlots: 2 } } },
    { issue: 3, gate: 3, activity: { state: 'queued', label: 'Queued', reason: 'Gate FIFO #2', since: iso(NOW - 120_000), elapsedSec: 120, blockerRef: { kind: 'gate_queue', position: 2 } } },
    { issue: 4, gate: 1, activity: { state: 'blocked', label: 'Blocked', reason: 'Waiting on #17', since: iso(NOW), elapsedSec: 0, blockerRef: { kind: 'issue', number: 17, ref: '#17', url: `${WEB}/issues/17` } } },
    { issue: 5, gate: 5, activity: { state: 'parked', label: 'Parked', reason: 'Bot settle 3m left', since: iso(NOW), elapsedSec: 0, healthyWait: true, stalled: false, blockerRef: { kind: 'settle', remainingSec: 180 } } },
    { issue: 6, gate: 5, activity: { state: 'needs_you', label: 'Needs you', reason: 'Ready for manual merge', since: iso(NOW), elapsedSec: 0, blockerRef: { kind: 'pr', number: 1914, ref: 'PR #1914', url: `${WEB}/pull/1914` } } },
    { issue: 7, gate: 6, activity: { state: 'parked', label: 'Merged', reason: 'Merged', since: iso(NOW), elapsedSec: 0, terminal: true, healthyWait: true, stalled: false, blockerRef: null } },
  ];
}

test('AC2 & AC5: the card strip shows a status pill, one reason chip and elapsed time, all escaped', () => {
  const ctx = uiHelpers(['renderCardActivityStrip']);
  const active = sampleTickets()[0];
  const html = ctx.renderCardActivityStrip(active);
  assert.match(html, /class="activity-strip[^"]*"/);
  assert.match(html, /class="[^"]*activity-pill[^"]*"[^>]*>Active</);
  assert.match(html, /class="[^"]*activity-reason[^"]*"[^>]*>dev-1 coding</);
  assert.match(html, /class="[^"]*activity-elapsed[^"]*"[^>]*>10m 00s</);

  const evil = {
    issue: 9,
    gate: 1,
    activity: {
      state: 'blocked',
      label: `Blocked ${XSS}`,
      reason: `File lock: ${XSS} (#26)`,
      detail: XSS,
      since: iso(NOW),
      elapsedSec: 0,
      blockerRef: { kind: 'file_lock', path: `src/${XSS}.py`, owner: 26, url: `${WEB}/pull/26` },
    },
  };
  const evilHtml = ctx.renderCardActivityStrip(evil);
  assert.doesNotMatch(evilHtml, /<img/i);
  assert.match(evilHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(ctx.renderCardActivityStrip({ issue: 10, gate: 2 }), '', 'no activity, no strip');
});

test('AC2: renderTicketCard adds an activity-<state> accent class and the strip to the card', () => {
  const ctx = vm.createContext({
    ui: { lastData: { repo: { settleSeconds: 300, webBaseUrl: WEB } } },
    renderIssueRefLink: ({ issue }) => `#${issue}`,
    renderEpicPill: () => '',
    ticketLabel: (t) => `#${t.issue}`,
    explainWorkerState: () => '',
    explainWorkerRole: () => '',
    explainSubPhase: () => '',
    prChecksBadge: () => '',
    renderReviewLoopBanner: () => '',
    formatSettleShortLabel: () => '5m',
    formatClock: () => '5:00',
  });
  const names = ['esc', 'tipAttr', 'safeHref', 'formatStageDuration', 'renderCardActivityStrip', 'renderTicketCard'];
  vm.runInContext(`${names.map(extractFn).join('\n')}\nthis.renderTicketCard = renderTicketCard;`, ctx);
  const t = {
    ...sampleTickets()[1],
    title: 'Gate slot card',
    issueUrl: `${WEB}/issues/2`,
    workers: [],
    events: [],
    stageElapsedSec: 60,
    stageTone: 'normal',
  };
  const html = ctx.renderTicketCard(t);
  assert.match(html, /<article class="ticket-card[^"]*\bactivity-running_checks\b[^"]*"/);
  assert.match(html, /class="activity-strip[^"]*"/);
  assert.match(html, />verify-gate slot 1\/2</);
});

test('AC4: cardMatchesActivityFilter maps All, Active, Waiting and Needs You', () => {
  const ctx = uiHelpers(['cardMatchesActivityFilter']);
  const tickets = sampleTickets();
  const pick = (f) => tickets.filter((t) => ctx.cardMatchesActivityFilter(t, f)).map((t) => t.issue);
  assert.deepEqual(pick('all'), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(pick('active'), [1, 2]);
  assert.deepEqual(pick('waiting'), [3, 4, 5], 'merged (terminal) cards are not waiting');
  assert.deepEqual(pick('needs_you'), [6]);
  assert.equal(ctx.cardMatchesActivityFilter({ issue: 8, gate: 2 }, 'active'), false);
  assert.equal(ctx.cardMatchesActivityFilter({ issue: 8, gate: 2 }, 'all'), true);
});

function runKanban(cardFilter) {
  const rootEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const counts = {};
  for (const f of ['all', 'active', 'waiting', 'needs_you']) counts[f] = { textContent: '' };
  const ctx = vm.createContext({
    document: {
      getElementById: (id) => {
        if (id === 'kanban-root') return rootEl;
        const m = /^card-filter-count-(.+)$/.exec(id);
        return m ? counts[m[1]] || null : null;
      },
    },
    ui: {
      activeView: 'pipeline',
      lastData: { swarm: { id: 'x' }, repo: { settleSeconds: 300 }, tickets: sampleTickets() },
      hideEmptyGates: false,
      showAllMerged: false,
      cardFilter,
    },
    esc: (s) => String(s ?? ''),
    tipAttr: () => '',
    getGatesForRepo: () =>
      [1, 2, 3, 4, 5, 6].map((id) => ({ id, short: `G${id}`, title: `Gate ${id}`, hint: '' })),
    renderTicketCard: (t) => `<article data-card="${t.issue}"></article>`,
    syncTooltipAtPointer: () => {},
    openDrawer: () => {},
    postOperatorAction: () => {},
    openConversationInHost: () => {},
    openFileInHost: () => {},
    applyActiveView: () => {},
  });
  vm.runInContext(
    `${extractFn('cardMatchesActivityFilter')}\n${extractFn('renderKanban')}\nthis.renderKanban = renderKanban;`,
    ctx
  );
  ctx.renderKanban();
  const shown = [...rootEl.innerHTML.matchAll(/data-card="(\d+)"/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
  return { shown, counts };
}

test('AC4: renderKanban filters cards by ui.cardFilter and fills the filter counts', () => {
  assert.deepEqual(runKanban('all').shown, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(runKanban(undefined).shown, [1, 2, 3, 4, 5, 6, 7], 'no filter set means All');
  assert.deepEqual(runKanban('active').shown, [1, 2]);
  assert.deepEqual(runKanban('waiting').shown, [3, 4, 5]);
  const needs = runKanban('needs_you');
  assert.deepEqual(needs.shown, [6]);
  assert.equal(needs.counts.all.textContent, '7');
  assert.equal(needs.counts.active.textContent, '2');
  assert.equal(needs.counts.waiting.textContent, '3');
  assert.equal(needs.counts.needs_you.textContent, '1');
});

test('AC4: the Board header has an All / Active / Waiting / Needs You filter bar wired to ui.cardFilter', () => {
  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /id="card-filter-bar"/);
  for (const [value, text] of [
    ['all', 'All'],
    ['active', 'Active'],
    ['waiting', 'Waiting'],
    ['needs_you', 'Needs You'],
  ]) {
    const btn = new RegExp(`<button[^>]*data-card-filter="${value}"[^>]*>\\s*${text}\\b[\\s\\S]*?id="card-filter-count-${value}"`);
    assert.match(header, btn, `filter button ${text}`);
  }
  const appJs = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');
  assert.match(appJs, /querySelectorAll\(['"]\[data-card-filter\]['"]\)/);
  assert.match(appJs, /ui\.cardFilter\s*=/);
  assert.match(appJs, /aria-pressed/);
  const helpers = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  assert.match(helpers, /cardFilter:\s*'all'/);
});

test('AC3 & AC5: the Peek Drawer provenance names the full reason and links the blocker', () => {
  const ctx = uiHelpers(['renderActivityProvenance']);
  const lock = {
    issue: 908,
    activity: {
      state: 'blocked',
      label: 'Blocked',
      reason: 'File lock: server.py (#26)',
      detail: 'Held back by a file lock: src/server.py is being edited by PR #26.',
      since: iso(NOW - 300_000),
      elapsedSec: 300,
      blockerRef: { kind: 'file_lock', path: 'src/server.py', owner: 26, ref: '#26', url: `${WEB}/pull/26` },
    },
  };
  const lockHtml = ctx.renderActivityProvenance(lock);
  assert.match(lockHtml, /data-activity-provenance/);
  assert.match(lockHtml, /Held back by a file lock: src\/server\.py is being edited by PR #26\./);
  assert.match(lockHtml, /class="[^"]*mono[^"]*"[^>]*>src\/server\.py</);
  assert.match(lockHtml, new RegExp(`href="${WEB.replace(/[/.]/g, '\\$&')}/pull/26"`));

  const slot = ctx.renderActivityProvenance(sampleTickets()[1]);
  assert.match(slot, /Slot 1 of 2/);
  const fifo = ctx.renderActivityProvenance(sampleTickets()[2]);
  assert.match(fifo, /Position 2 in the gate FIFO/);
  const checks = ctx.renderActivityProvenance({
    issue: 915,
    activity: {
      state: 'running_checks',
      label: 'Running checks',
      reason: 'CI: 2 pending',
      detail: 'Waiting on 2 pending CI checks on PR #1915.',
      since: iso(NOW),
      elapsedSec: 0,
      blockerRef: { kind: 'checks', checks: ['lint', 'unit-tests'], ref: 'PR #1915', url: `${WEB}/pull/1915` },
    },
  });
  assert.match(checks, />lint</);
  assert.match(checks, />unit-tests</);

  const evil = ctx.renderActivityProvenance({
    issue: 9,
    activity: {
      state: 'blocked',
      label: 'Blocked',
      reason: XSS,
      detail: XSS,
      since: iso(NOW),
      elapsedSec: 0,
      blockerRef: { kind: 'file_lock', path: XSS, owner: 26, url: `javascript:alert(1)` },
    },
  });
  assert.doesNotMatch(evil, /<img/i);
  assert.doesNotMatch(evil, /href="javascript:/i);
  assert.equal(ctx.renderActivityProvenance({ issue: 1 }), '', 'no activity, no section');
});

test('AC3: renderDrawer includes the provenance section for a live /api/state card', () => {
  const snap = snapshot({
    members: { 'dev-908': devMember(908) },
    transitions: [tr(1, 908, 'PLAN_APPROVED', '2026-11-14T04:30:00Z')],
    backlog: {
      active_edit_files: { 'src/server.py': [26] },
      dispatchable_ready: [
        { number: 908, title: 'Touches the server', mentioned_active_edit_files: [{ path: 'src/server.py', prs: [26] }] },
      ],
    },
  });
  const ticket = card(snap, 908);
  const escHtml = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const headerEl = { innerHTML: '', querySelectorAll: () => [] };
  const controlsEl = { innerHTML: '' };
  const bodyEl = { innerHTML: '', querySelectorAll: () => [] };
  const elements = {
    'drawer-header': headerEl,
    'drawer-controls': controlsEl,
    'drawer-live-body': bodyEl,
    'btn-close-drawer': { addEventListener: () => {} },
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => elements[id] || null },
    ui: {
      demoMode: false,
      drawerIssue: ticket.issue,
      controlsRenderedForKey: '',
      drawerTranscriptWorker: '',
      lastData: { repo: { webBaseUrl: WEB, settleSeconds: 300 }, availableModels: [], tickets: [ticket] },
    },
    esc: escHtml,
    tipAttr: (title, body) => `data-tip-title="${escHtml(title)}" data-tip="${escHtml(body)}"`,
    safeHref: (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#'),
    isFileUrl: (u) => /^file:\/\//i.test(String(u ?? '').trim()),
    linkifyRepoRefs: (txt) => txt,
    explainWorkerState: () => '',
    explainWorkerRole: () => '',
    explainSubPhase: () => '',
    getGatesForRepo: () => [{ id: 1, short: '1. Plan', title: '1. Plan', hint: '' }],
    postOperatorAction: async () => true,
    openFileInHost: () => {},
    openConversationInHost: () => {},
    closeDrawer: () => {},
    syncTooltipAtPointer: () => {},
  });
  const names = [
    'currentWebBaseUrl',
    'ticketLabel',
    'ticketDevHandle',
    'renderIssueRefLink',
    'renderEpicPill',
    'formatStageDuration',
    'formatSettleShortLabel',
    'formatClock',
    'prChecksBadge',
    'renderReviewLoopBanner',
    'renderStageWaterfall',
    'renderActivityProvenance',
    'renderDrawer',
  ];
  vm.runInContext(`${names.map(extractFn).join('\n')}\nthis.renderDrawer = renderDrawer;`, ctx);
  ctx.renderDrawer();
  assert.match(bodyEl.innerHTML, /data-activity-provenance/);
  assert.match(bodyEl.innerHTML, /src\/server\.py/);
  assert.match(bodyEl.innerHTML, new RegExp(`href="${WEB.replace(/[/.]/g, '\\$&')}/pull/26"`));
});

test('AC2: styles give each activity state an accent from host theme variables only', () => {
  const css = fs.readFileSync(path.join(BOARD_DIR, 'styles.css'), 'utf-8');
  for (const state of SIX_STATES) {
    const re = new RegExp(`\\.ticket-card\\.activity-${state}\\b[^{]*\\{([^}]*)\\}`);
    const m = re.exec(css);
    assert.ok(m, `Expected a .ticket-card.activity-${state} rule`);
    assert.match(m[1], /var\(--(?:tone-[a-z-]+|primary|foreground|card|background|border|muted-foreground)/);
    assert.doesNotMatch(m[1], /#[0-9a-f]{3,8}\b/i, `.activity-${state} must not hard-code colors`);
  }
  assert.match(css, /\.activity-strip\b/);
  assert.match(css, /\.activity-reason\b[^{]*\{[^}]*text-overflow:\s*ellipsis/);
});
