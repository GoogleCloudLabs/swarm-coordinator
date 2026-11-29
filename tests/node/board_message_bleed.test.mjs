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

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const { buildFullState, inferTicketFromSignals } = await import(
  path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
);

function makeMember(n, role) {
  return {
    conversation_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    role,
    model: role === 'dev' ? 'gemini-2.5-pro' : 'claude-sonnet-4-6',
    killed: false,
  };
}

function makeBoardFixture({
  nowMs,
  members = {},
  boardMsgs = [],
  transitions = [],
  prs = [],
  mergedPrs = {},
  issues = {},
}) {
  return {
    nowMs,
    swarm: {
      id: '00000000-1111-4000-8000-000000000073',
      isLocalBoard: false,
      isLive: true,
      isArchived: false,
      title: 'Board Message Scoping Suite',
      members: {
        coordinator: makeMember(900, 'coordinator'),
        'pr-mgr': makeMember(901, 'pr-mgr'),
        ...members,
      },
    },
    repo: {
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
    },
    boardMsgs,
    transitions,
    prs,
    prsUpdatedAt: nowMs,
    mergedPrs,
    issues,
  };
}

function ticketStateSummary(snap, issue) {
  const t = snap.tickets.find((x) => x.issue === issue);
  assert.ok(t, `Expected ticket #${issue} on board`);
  return {
    gate: t.gate,
    stageEnteredAtMs: t.stageEnteredAtMs,
    stageElapsedSec: t.stageElapsedSec,
    advRound: t.advRound,
    subPhaseMs: t.subPhaseMs,
  };
}

test('AC1: test-rev-4 TESTS_APPROVED mentioning Issue #1, #1, @dev-1, PR #10, or body [#1] never bleeds onto ticket #1', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const stale32hIso = '2026-11-28 04:00:00 UTC';
  const stale32hMs = Date.parse('2026-11-28T04:00:00Z');
  const t1StartIso = '2026-11-29 11:55:00 UTC';
  const t1StartMs = Date.parse('2026-11-29T11:55:00Z');

  // 1a. Ticket #1 in Gate 1 while 32h-old test-rev-4 post has [#4] and mentions "Issue #1", "#1", body "[#1]", "@dev-1", "PR #10"
  const gate1Shared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'dev-4': { ...makeMember(4, 'dev'), killed: true },
      'test-rev-4': { ...makeMember(14, 'test-rev'), killed: true },
    },
    issues: {
      1: { number: 1, title: 'Fresh ticket one', state: 'OPEN', labels: [] },
      4: { number: 4, title: 'Old ticket four', state: 'OPEN', labels: [] },
    },
  };
  const gate1T1OnlyMsg = {
    seq: 2,
    time: t1StartIso,
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const cleanGate1 = buildFullState(
    {},
    makeBoardFixture({ ...gate1Shared, boardMsgs: [gate1T1OnlyMsg] }),
    { nowMs }
  );
  const snapGate1 = buildFullState(
    {},
    makeBoardFixture({
      ...gate1Shared,
      boardMsgs: [
        {
          seq: 1,
          time: stale32hIso,
          agent: 'test-rev-4',
          kind: 'post',
          text: [
            '@coordinator [#4] TESTS_APPROVED — fixture tests pass.',
            'Verified test fixture "Issue #1" and "#1" edge cases.',
            '[#1] was the synthetic fixture name in test_parser.',
            'Compared approach with @dev-1 and PR #10.',
          ].join('\n'),
        },
        gate1T1OnlyMsg,
      ],
    }),
    { nowMs }
  );

  const t4Gate1 = snapGate1.tickets.find((t) => t.issue === 4);
  assert.ok(t4Gate1, 'Expected ticket #4 on board');
  assert.equal(t4Gate1.gate, 3, 'test-rev-4 TESTS_APPROVED must advance #4 to Gate 3');
  assert.equal(t4Gate1.stageEnteredAtMs, stale32hMs);

  const expectedGate1 = {
    gate: 1,
    stageEnteredAtMs: t1StartMs,
    stageElapsedSec: 300,
    advRound: 0,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.deepEqual(ticketStateSummary(cleanGate1, 1), expectedGate1);
  assert.deepEqual(
    ticketStateSummary(snapGate1, 1),
    ticketStateSummary(cleanGate1, 1),
    'Ticket #1 Gate 1 state must match clean-board oracle without test-rev-4 post'
  );

  // 1b. Ticket #1 in Gate 2 while 32h-old test-rev-4 post has NO leading [#4] tag and mentions "Issue #1" and @dev-1
  const planMs = Date.parse('2026-11-29T11:50:00Z');
  const gate2Shared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'test-rev-1': makeMember(11, 'test-rev'),
      'test-rev-4': { ...makeMember(14, 'test-rev'), killed: true },
    },
    issues: {
      1: { number: 1, title: 'Gate 2 ticket one', state: 'OPEN', labels: [] },
      4: { number: 4, title: 'Old ticket four', state: 'OPEN', labels: [] },
    },
  };
  const gate2T1Msgs = [
    {
      seq: 2,
      time: '2026-11-29 11:50:00 UTC',
      agent: 'coordinator',
      kind: 'post',
      text: '@dev-1 [#1] PLAN_APPROVED — write red tests.',
    },
    {
      seq: 3,
      time: '2026-11-29 11:55:00 UTC',
      agent: 'dev-1',
      kind: 'post',
      text: '@test-rev-1 [#1] RED_TESTS_READY — failing tests pushed.',
    },
  ];
  const cleanGate2 = buildFullState(
    {},
    makeBoardFixture({ ...gate2Shared, boardMsgs: gate2T1Msgs }),
    { nowMs }
  );
  const snapGate2 = buildFullState(
    {},
    makeBoardFixture({
      ...gate2Shared,
      boardMsgs: [
        {
          seq: 1,
          time: stale32hIso,
          agent: 'test-rev-4',
          kind: 'post',
          text: '@dev-4 TESTS_APPROVED\n\nFixture "Issue #1" and "#1" verified (unlike @dev-1).',
        },
        ...gate2T1Msgs,
      ],
    }),
    { nowMs }
  );

  const expectedGate2 = {
    gate: 2,
    stageEnteredAtMs: planMs,
    stageElapsedSec: 600,
    advRound: 0,
    subPhaseMs: { devMs: 300_000, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.deepEqual(ticketStateSummary(cleanGate2, 1), expectedGate2);
  assert.deepEqual(
    ticketStateSummary(snapGate2, 1),
    ticketStateSummary(cleanGate2, 1),
    'Ticket #1 Gate 2 state must match clean-board oracle without untagged test-rev-4 post'
  );

  // 1c. Ticket #1 has open PR #10 in Gate 4 while stale test-rev-4 mentions "PR #10" and "Round 4"
  const pr10OpenedMs = Date.parse('2026-11-29T11:50:00Z');
  const prShared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'test-rev-4': { ...makeMember(14, 'test-rev'), killed: true },
    },
    issues: {
      1: { number: 1, title: 'Ticket one with PR #10', state: 'OPEN', labels: [] },
      4: { number: 4, title: 'Ticket four', state: 'OPEN', labels: [] },
    },
    prs: [
      {
        number: 10,
        title: 'feat: ticket one (#1)',
        head_branch: 'fix/1-one',
        head_oid: '0000000000000001',
        is_draft: true,
        closing_issues: [1],
        pending_checks: [],
        failing_checks: [],
      },
    ],
  };
  const prT1Msg = {
    seq: 2,
    time: '2026-11-29 11:50:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] DRAFT_PR_OPEN PR #10.',
  };
  const cleanPr = buildFullState(
    {},
    makeBoardFixture({ ...prShared, boardMsgs: [prT1Msg] }),
    { nowMs }
  );
  const snapPrBleed = buildFullState(
    {},
    makeBoardFixture({
      ...prShared,
      boardMsgs: [
        {
          seq: 1,
          time: stale32hIso,
          agent: 'test-rev-4',
          kind: 'post',
          text: '@coordinator [#4] TESTS_APPROVED — Round 4 note comparing PR #10 and Issue #1.',
        },
        prT1Msg,
      ],
    }),
    { nowMs }
  );

  const expectedPr = {
    gate: 4,
    stageEnteredAtMs: pr10OpenedMs,
    stageElapsedSec: 600,
    advRound: 1,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.deepEqual(ticketStateSummary(cleanPr, 1), expectedPr);
  assert.deepEqual(
    ticketStateSummary(snapPrBleed, 1),
    ticketStateSummary(cleanPr, 1),
    'Ticket #1 Gate 4 state must match clean-board oracle without test-rev-4 PR #10 mention'
  );
});

test('AC2: compound dev-39-42 tagged [#39] [#42] mentioning nit #1 and Round 2 updates #39/#42 without touching #1', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const t1StartMs = Date.parse('2026-11-29T11:55:00Z');
  const pr10OpenedMs = Date.parse('2026-11-29T11:50:00Z');

  // 2a. Ticket #1 in Gate 1 while dev-39-42 posts [#39] [#42] Round 2 + nit #1 + Issue #1
  const g1Shared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'dev-39-42': makeMember(39, 'dev'),
    },
    issues: {
      1: { number: 1, title: 'Ticket one', state: 'OPEN', labels: [] },
      39: { number: 39, title: 'Bundle part A', state: 'OPEN', labels: [] },
      42: { number: 42, title: 'Bundle part B', state: 'OPEN', labels: [] },
    },
    prs: [
      {
        number: 200,
        title: 'feat: bundle 39+42',
        head_branch: 'feat/39-42-bundle',
        head_oid: '0000000000000200',
        is_draft: true,
        closing_issues: [39, 42],
        pending_checks: [],
        failing_checks: [],
      },
    ],
  };
  const t1Gate1Msg = {
    seq: 3,
    time: '2026-11-29 11:55:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const bundleMsgs = [
    {
      seq: 1,
      time: '2026-11-29 10:00:00 UTC',
      agent: 'coordinator',
      kind: 'brief',
      text: '@dev-39-42 [#39] [#42] Own bundle Closes #39, Closes #42.',
    },
    {
      seq: 2,
      time: '2026-11-29 10:30:00 UTC',
      agent: 'dev-39-42',
      kind: 'post',
      text: '@coordinator [#39] [#42] DRAFT_PR_OPEN PR #200 — Round 2 fix pushed (fixed nit #1 from Issue #1 feedback).',
    },
  ];
  const cleanG1 = buildFullState(
    {},
    makeBoardFixture({ ...g1Shared, boardMsgs: [t1Gate1Msg] }),
    { nowMs }
  );
  const snapG1 = buildFullState(
    {},
    makeBoardFixture({ ...g1Shared, boardMsgs: [...bundleMsgs, t1Gate1Msg] }),
    { nowMs }
  );

  for (const iss of [39, 42]) {
    const t = snapG1.tickets.find((x) => x.issue === iss);
    assert.equal(t?.gate, 4);
    assert.equal(t?.advRound, 2);
  }
  assert.deepEqual(ticketStateSummary(cleanG1, 1), {
    gate: 1,
    stageEnteredAtMs: t1StartMs,
    stageElapsedSec: 300,
    advRound: 0,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  });
  assert.deepEqual(
    ticketStateSummary(snapG1, 1),
    ticketStateSummary(cleanG1, 1),
    'Ticket #1 Gate 1 state and subPhaseMs must stay untouched by dev-39-42'
  );

  // 2b. Ticket #1 in Gate 4 (draft PR #10, DRAFT_PR_OPEN at 11:50) while dev-39-42 posts Round 2 + nit #1 + Issue #1
  const g4Shared = {
    ...g1Shared,
    prs: [
      ...g1Shared.prs,
      {
        number: 10,
        title: 'feat: ticket one (#1)',
        head_branch: 'fix/1-one',
        head_oid: '0000000000000010',
        is_draft: true,
        closing_issues: [1],
        pending_checks: [],
        failing_checks: [],
      },
    ],
  };
  const t1Gate4Msg = {
    seq: 3,
    time: '2026-11-29 11:50:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] DRAFT_PR_OPEN PR #10.',
  };
  const cleanG4 = buildFullState(
    {},
    makeBoardFixture({ ...g4Shared, boardMsgs: [t1Gate4Msg] }),
    { nowMs }
  );
  const snapG4 = buildFullState(
    {},
    makeBoardFixture({ ...g4Shared, boardMsgs: [...bundleMsgs, t1Gate4Msg] }),
    { nowMs }
  );

  const expectedG4 = {
    gate: 4,
    stageEnteredAtMs: pr10OpenedMs,
    stageElapsedSec: 600,
    advRound: 1,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.deepEqual(ticketStateSummary(cleanG4, 1), expectedG4);
  assert.deepEqual(
    ticketStateSummary(snapG4, 1),
    ticketStateSummary(cleanG4, 1),
    'Ticket #1 Gate 4 stageEnteredAtMs, advRound=1, and zero subPhaseMs must not bleed from dev-39-42'
  );
});

test('AC3: coordinator post with [#4] or msg.issue === 4 mentioning Blocked by #1, Issue #1, Part of #1, Related #1, or fixture #1 applies only to #4', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const coordMs = Date.parse('2026-11-29T08:00:00Z');
  const t1StartMs = Date.parse('2026-11-29T11:55:00Z');

  const shared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'dev-4': makeMember(4, 'dev'),
    },
    issues: {
      1: { number: 1, title: 'Ticket one', state: 'OPEN', labels: [] },
      4: { number: 4, title: 'Ticket four', state: 'OPEN', labels: [] },
    },
  };
  const t1Msg = {
    seq: 2,
    time: '2026-11-29 11:55:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const cleanBoard = buildFullState(
    {},
    makeBoardFixture({ ...shared, boardMsgs: [t1Msg] }),
    { nowMs }
  );
  const expectedT1Clean = {
    gate: 1,
    stageEnteredAtMs: t1StartMs,
    stageElapsedSec: 300,
    advRound: 0,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.deepEqual(ticketStateSummary(cleanBoard, 1), expectedT1Clean);

  // 3a. Leading [#4] tag on coordinator post with dependency prose referencing #1
  const snapTagged = buildFullState(
    {},
    makeBoardFixture({
      ...shared,
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 08:00:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: '[#4] @dev-4 PLAN_APPROVED — proceed to Gate 2.\n\nBlocked by #1. Related #1. Part of #1. fixture #1. Issue #1 is separate (cc @dev-1).',
        },
        t1Msg,
      ],
    }),
    { nowMs }
  );

  const t4Tagged = snapTagged.tickets.find((t) => t.issue === 4);
  assert.equal(t4Tagged?.gate, 2);
  assert.equal(t4Tagged?.stageEnteredAtMs, coordMs);
  assert.deepEqual(
    ticketStateSummary(snapTagged, 1),
    ticketStateSummary(cleanBoard, 1),
    'Tagged [#4] coordinator post must match clean-board oracle for #1'
  );

  // 3b. Structured msg.issue === 4 without [#4] tag in text
  const snapIssueField = buildFullState(
    {},
    makeBoardFixture({
      ...shared,
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 08:00:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          issue: 4,
          text: '@dev-4 TESTS_APPROVED — proceed to Gate 3.\n\nBlocked by #1 and Issue #1.',
        },
        t1Msg,
      ],
    }),
    { nowMs }
  );

  const t4Field = snapIssueField.tickets.find((t) => t.issue === 4);
  assert.equal(t4Field?.gate, 3);
  assert.equal(t4Field?.stageEnteredAtMs, coordMs);
  assert.deepEqual(
    ticketStateSummary(snapIssueField, 1),
    ticketStateSummary(cleanBoard, 1),
    'msg.issue === 4 coordinator post must match clean-board oracle for #1'
  );
});

test('AC4: positive baseline — compound dev-39-42 and untagged coordinator/pr-mgr single & multi-PR announcements update intended tickets', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const coordPlanMs = Date.parse('2026-11-29T10:00:00Z');

  // 4a. Untagged coordinator single-ticket announcement advances #4
  const snapUntaggedCoord = buildFullState(
    {},
    makeBoardFixture({
      nowMs,
      members: {
        'dev-4': makeMember(4, 'dev'),
      },
      issues: {
        4: { number: 4, title: 'Ticket four', state: 'OPEN', labels: [] },
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 10:00:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: 'PLAN_APPROVED for Issue #4 — proceed to Gate 2.',
        },
      ],
    }),
    { nowMs }
  );

  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 4)?.gate, 2);
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 4)?.stageEnteredAtMs, coordPlanMs);

  // 4b. Untagged pr-mgr single-ticket announcement (@coordinator MERGED PR #279 (Closes #10).)
  const snapSinglePr = buildFullState(
    {},
    makeBoardFixture({
      nowMs,
      members: {
        'dev-10': { ...makeMember(10, 'dev'), killed: true },
      },
      issues: {
        10: { number: 10, title: 'Ticket ten', state: 'OPEN', labels: [] },
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 09:00:00 UTC',
          agent: 'dev-10',
          kind: 'post',
          text: '@coordinator [#10] DRAFT_PR_OPEN PR #279.',
        },
        {
          seq: 2,
          time: '2026-11-29 10:30:00 UTC',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #279 (Closes #10).',
        },
      ],
    }),
    { nowMs }
  );

  assert.equal(snapSinglePr.tickets.find((t) => t.issue === 10)?.gate, 6);

  // 4b-2. Untagged pr-mgr announcements with prose containing "part of" / "related" before (Closes #10)
  for (const mergeText of [
    '@coordinator MERGED PR #279 as part of the release (Closes #10).',
    '@coordinator MERGED PR #279 fix: related-ticket links (Closes #10).',
  ]) {
    // Without prior dev-10 DRAFT_PR_OPEN and without mergedPrs (relies purely on Closes #10 indexing)
    const snapDirectMerge = buildFullState(
      {},
      makeBoardFixture({
        nowMs,
        members: {
          'dev-10': { ...makeMember(10, 'dev'), killed: true },
        },
        issues: {
          10: { number: 10, title: 'Ticket ten', state: 'OPEN', labels: [] },
        },
        boardMsgs: [
          {
            seq: 1,
            time: '2026-11-29 10:30:00 UTC',
            agent: 'pr-mgr',
            kind: 'post',
            text: mergeText,
          },
        ],
      }),
      { nowMs }
    );
    assert.equal(
      snapDirectMerge.tickets.find((t) => t.issue === 10)?.gate,
      6,
      `pr-mgr prose "${mergeText}" must index Closes #10 and move #10 to Gate 6`
    );

    // With prior dev-10 DRAFT_PR_OPEN PR #279
    const snapAfterDraft = buildFullState(
      {},
      makeBoardFixture({
        nowMs,
        members: {
          'dev-10': { ...makeMember(10, 'dev'), killed: true },
        },
        issues: {
          10: { number: 10, title: 'Ticket ten', state: 'OPEN', labels: [] },
        },
        boardMsgs: [
          {
            seq: 1,
            time: '2026-11-29 09:00:00 UTC',
            agent: 'dev-10',
            kind: 'post',
            text: '@coordinator [#10] DRAFT_PR_OPEN PR #279.',
          },
          {
            seq: 2,
            time: '2026-11-29 10:30:00 UTC',
            agent: 'pr-mgr',
            kind: 'post',
            text: mergeText,
          },
        ],
      }),
      { nowMs }
    );
    assert.equal(
      snapAfterDraft.tickets.find((t) => t.issue === 10)?.gate,
      6,
      `pr-mgr prose "${mergeText}" after DRAFT_PR_OPEN must advance #10 from Gate 4 to Gate 6`
    );
  }

  // 4c. Untagged pr-mgr multi-PR announcement (MERGED PR #279 & PR #283 / Closes #10, Closes #11)
  const snapMultiPr = buildFullState(
    {},
    makeBoardFixture({
      nowMs,
      members: {
        'dev-10': { ...makeMember(10, 'dev'), killed: true },
        'dev-11': { ...makeMember(11, 'dev'), killed: true },
      },
      issues: {
        10: { number: 10, title: 'Ticket ten', state: 'OPEN', labels: [] },
        11: { number: 11, title: 'Ticket eleven', state: 'OPEN', labels: [] },
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 09:00:00 UTC',
          agent: 'dev-10',
          kind: 'post',
          text: '@coordinator [#10] DRAFT_PR_OPEN PR #279.',
        },
        {
          seq: 2,
          time: '2026-11-29 09:05:00 UTC',
          agent: 'dev-11',
          kind: 'post',
          text: '@coordinator [#11] DRAFT_PR_OPEN PR #283.',
        },
        {
          seq: 3,
          time: '2026-11-29 10:30:00 UTC',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #279 (Closes #10) & PR #283 (Closes #11).',
        },
      ],
    }),
    { nowMs }
  );

  assert.equal(snapMultiPr.tickets.find((t) => t.issue === 10)?.gate, 6);
  assert.equal(snapMultiPr.tickets.find((t) => t.issue === 11)?.gate, 6);

  // 4d. Compound dev-39-42 / test-rev-39-42 full Gate 1 -> Gate 3 flow
  const bundleApproveMs = Date.parse('2026-11-29T10:20:00Z');
  const snapBundle = buildFullState(
    {},
    makeBoardFixture({
      nowMs,
      members: {
        'dev-39-42': makeMember(39, 'dev'),
        'test-rev-39-42': makeMember(40, 'test-rev'),
      },
      issues: {
        39: { number: 39, title: 'Bundle A', state: 'OPEN', labels: [] },
        42: { number: 42, title: 'Bundle B', state: 'OPEN', labels: [] },
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 10:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-39-42 [#39] [#42] Bundle Closes #39, Closes #42.',
        },
        {
          seq: 2,
          time: '2026-11-29 10:10:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: '@dev-39-42 [#39] [#42] PLAN_APPROVED — write red tests.',
        },
        {
          seq: 3,
          time: '2026-11-29 10:20:00 UTC',
          agent: 'test-rev-39-42',
          kind: 'post',
          text: '@dev-39-42 [#39] [#42] TESTS_APPROVED — red tests cover AC1..AC2.',
        },
      ],
    }),
    { nowMs }
  );

  for (const iss of [39, 42]) {
    const card = snapBundle.tickets.find((t) => t.issue === iss);
    assert.ok(card, `Expected bundle card #${iss}`);
    assert.equal(card.gate, 3, `Compound #${iss} must reach Gate 3`);
    assert.equal(card.stageEnteredAtMs, bundleApproveMs);
  }
});

test('AC4: untagged coordinator/pr-mgr dependency prose and copy-numbered adv-rev-129-1 do not bleed onto #1', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const coordPlanMs = Date.parse('2026-11-29T10:00:00Z');
  const t1StartMs = Date.parse('2026-11-29T11:55:00Z');

  // Untagged coordinator announcement with Blocked by / Related / Part of / fixture Issue #N in body
  const coordShared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'dev-4': makeMember(4, 'dev'),
    },
    issues: {
      1: { number: 1, title: 'Ticket one', state: 'OPEN', labels: [] },
      2: { number: 2, title: 'Ticket two', state: 'OPEN', labels: [] },
      3: { number: 3, title: 'Ticket three', state: 'OPEN', labels: [] },
      4: { number: 4, title: 'Ticket four', state: 'OPEN', labels: [] },
      5: { number: 5, title: 'Ticket five', state: 'OPEN', labels: [] },
    },
  };
  const t1Msg = {
    seq: 2,
    time: '2026-11-29 11:55:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const cleanCoord = buildFullState(
    {},
    makeBoardFixture({ ...coordShared, boardMsgs: [t1Msg] }),
    { nowMs }
  );
  const snapUntaggedCoord = buildFullState(
    {},
    makeBoardFixture({
      ...coordShared,
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 10:00:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: [
            'PLAN_APPROVED for Issue #4 — proceed to Gate 2.',
            'Blocked by Issue #1.',
            'Related Issue #2.',
            'Part of Issue #3.',
            'fixture Issue #5.',
          ].join('\n'),
        },
        t1Msg,
      ],
    }),
    { nowMs }
  );

  const expectedT1Clean = {
    gate: 1,
    stageEnteredAtMs: t1StartMs,
    stageElapsedSec: 300,
    advRound: 0,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  };
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 4)?.gate, 2);
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 4)?.stageEnteredAtMs, coordPlanMs);
  assert.deepEqual(ticketStateSummary(cleanCoord, 1), expectedT1Clean);
  assert.deepEqual(
    ticketStateSummary(snapUntaggedCoord, 1),
    ticketStateSummary(cleanCoord, 1),
    'Blocked by Issue #1 in untagged coordinator body must not bleed onto #1'
  );
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 2), undefined);
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 3), undefined);
  assert.equal(snapUntaggedCoord.tickets.find((t) => t.issue === 5), undefined);

  // Untagged pr-mgr multi-PR announcement with fixture Issue #1 / Blocked by Issue #1 in body
  const prMgrShared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'dev-10': { ...makeMember(10, 'dev'), killed: true },
      'dev-11': { ...makeMember(11, 'dev'), killed: true },
    },
    issues: {
      1: { number: 1, title: 'Ticket one', state: 'OPEN', labels: [] },
      10: { number: 10, title: 'Ticket ten', state: 'OPEN', labels: [] },
      11: { number: 11, title: 'Ticket eleven', state: 'OPEN', labels: [] },
    },
  };
  const prMgrT1Msg = {
    seq: 4,
    time: '2026-11-29 11:55:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const cleanPrMgr = buildFullState(
    {},
    makeBoardFixture({ ...prMgrShared, boardMsgs: [prMgrT1Msg] }),
    { nowMs }
  );
  const snapMultiPr = buildFullState(
    {},
    makeBoardFixture({
      ...prMgrShared,
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 09:00:00 UTC',
          agent: 'dev-10',
          kind: 'post',
          text: '@coordinator [#10] DRAFT_PR_OPEN PR #279.',
        },
        {
          seq: 2,
          time: '2026-11-29 09:05:00 UTC',
          agent: 'dev-11',
          kind: 'post',
          text: '@coordinator [#11] DRAFT_PR_OPEN PR #283.',
        },
        {
          seq: 3,
          time: '2026-11-29 10:30:00 UTC',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #279 (Closes #10) & PR #283 (Closes #11).\n\nNote: fixture Issue #1 and Blocked by Issue #1 left open.',
        },
        prMgrT1Msg,
      ],
    }),
    { nowMs }
  );

  assert.equal(snapMultiPr.tickets.find((t) => t.issue === 10)?.gate, 6);
  assert.equal(snapMultiPr.tickets.find((t) => t.issue === 11)?.gate, 6);
  assert.deepEqual(ticketStateSummary(cleanPrMgr, 1), expectedT1Clean);
  assert.deepEqual(
    ticketStateSummary(snapMultiPr, 1),
    ticketStateSummary(cleanPrMgr, 1),
    'fixture Issue #1 / Blocked by Issue #1 in pr-mgr post must not bleed onto #1'
  );

  // Copy-numbered adv-rev-129-1 must never bleed onto ticket #1
  const copyShared = {
    nowMs,
    members: {
      'dev-1': makeMember(1, 'dev'),
      'adv-rev-129-1': { ...makeMember(129, 'adv-rev'), killed: true },
    },
    issues: {
      1: { number: 1, title: 'Ticket one', state: 'OPEN', labels: [] },
      129: { number: 129, title: 'Ticket 129', state: 'OPEN', labels: [] },
    },
  };
  const copyT1Msg = {
    seq: 2,
    time: '2026-11-29 11:55:00 UTC',
    agent: 'dev-1',
    kind: 'post',
    text: '@coordinator [#1] PLAN_READY — scoping AC1.',
  };
  const cleanCopy = buildFullState(
    {},
    makeBoardFixture({ ...copyShared, boardMsgs: [copyT1Msg] }),
    { nowMs }
  );
  const snapCopySafe = buildFullState(
    {},
    makeBoardFixture({
      ...copyShared,
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-29 09:00:00 UTC',
          agent: 'adv-rev-129-1',
          kind: 'post',
          text: '@coordinator ADV_REVIEW_CLEAN — Round 3 clean (fixture Issue #1 note).',
        },
        copyT1Msg,
      ],
    }),
    { nowMs }
  );

  assert.deepEqual(ticketStateSummary(cleanCopy, 1), {
    gate: 1,
    stageEnteredAtMs: t1StartMs,
    stageElapsedSec: 300,
    advRound: 0,
    subPhaseMs: { devMs: 0, verifyGateMs: 0, reviewerMs: 0, ciSettleMs: 0 },
  });
  assert.deepEqual(
    ticketStateSummary(snapCopySafe, 1),
    ticketStateSummary(cleanCopy, 1),
    'Copy-numbered adv-rev-129-1 must never bleed gate, advRound, or clock onto #1'
  );
});

test('AC1/AC3 standalone inferTicketFromSignals guards against ticket-scoped foreign worker posts', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const res = inferTicketFromSignals({
    issue: 1,
    nowMs,
    issueWorkers: [{ name: 'dev-1', kind: 'dev', killed: false }],
    events: [
      {
        seq: 1,
        time: '04:00:00',
        rawTime: '2026-11-28 04:00:00 UTC',
        timeMs: Date.parse('2026-11-28T04:00:00Z'),
        agent: 'test-rev-4',
        kind: 'post',
        rawText: '@dev-4 TESTS_APPROVED\n\nVerified fixture "Issue #1" (Round 3).',
      },
      {
        seq: 2,
        time: '04:05:00',
        rawTime: '2026-11-28 04:05:00 UTC',
        timeMs: Date.parse('2026-11-28T04:05:00Z'),
        agent: 'test-rev-4',
        kind: 'post',
        rawText: '@dev-4 TESTS_APPROVED\n[#1] fixture note (Round 3).',
      },
      {
        seq: 3,
        time: '04:10:00',
        rawTime: '2026-11-28 04:10:00 UTC',
        timeMs: Date.parse('2026-11-28T04:10:00Z'),
        agent: 'test-rev-129-1',
        kind: 'post',
        rawText: '@coordinator TESTS_APPROVED — copy 1 of #129 (Round 3).',
      },
      {
        seq: 4,
        time: '11:55:00',
        rawTime: '2026-11-29 11:55:00 UTC',
        timeMs: Date.parse('2026-11-29T11:55:00Z'),
        agent: 'dev-1',
        kind: 'post',
        rawText: '@coordinator [#1] PLAN_READY — scoping AC1.',
      },
    ],
  });

  assert.equal(res.gate, 1, 'Standalone inferTicketFromSignals must ignore foreign test-rev-4 TESTS_APPROVED');
  assert.equal(res.advRound, 0, 'Standalone inferTicketFromSignals must not inherit Round 3 from test-rev-4');
});
