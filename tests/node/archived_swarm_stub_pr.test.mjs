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
import { readBoardUiSource } from './_board_ui_src.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');

const { buildFullState, inferTicketFromSignals } = await import(
  path.join(BOARD_DIR, 'main.mjs')
);

const APP_JS = readBoardUiSource(BOARD_DIR);

function buildCardRenderer() {
  const escMatch = /function esc\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const tipMatch = /function tipAttr\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const fmtSettleMatch = /function formatSettleShortLabel\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const fmtDurMatch = /function formatStageDuration\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const fmtClockMatch = /function formatClock\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const ticketHelpers =
    /function ticketLabel\(t\) \{[\s\S]*?\n\}\n\nfunction ticketDevHandle\(t\) \{[\s\S]*?\n\}\n/.exec(
      APP_JS
    );
  const checksBadgeMatch = /function prChecksBadge\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const cardMatch = /function renderTicketCard\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(
    escMatch &&
      tipMatch &&
      fmtSettleMatch &&
      fmtDurMatch &&
      fmtClockMatch &&
      ticketHelpers &&
      checksBadgeMatch &&
      cardMatch,
    'Expected card rendering helpers in board UI source'
  );

  return new Function(
    'ui',
    'safeHref',
    'renderIssueRefLink',
    'renderEpicPill',
    'renderReviewLoopBanner',
    'explainWorkerState',
    'explainWorkerRole',
    'explainSubPhase',
    `${escMatch[0]}; ${tipMatch[0]}; ${fmtSettleMatch[0]}; ${fmtDurMatch[0]}; ${fmtClockMatch[0]}; ${ticketHelpers[0]}; ${checksBadgeMatch[0]}; ${cardMatch[0]}; return { renderTicketCard };`
  )(
    { lastData: { repo: { settleSeconds: 300 } } },
    (u) => u || '#',
    ({ issue }) => `#${issue}`,
    (ep) => (ep ? `<span>${ep}</span>` : ''),
    () => '',
    () => 'waiting',
    () => 'worker',
    (s) => s
  );
}

const { renderTicketCard } = buildCardRenderer();

function assertNoFakeStubTelemetryHtml(html, context) {
  assert.doesNotMatch(html, /Bot Settle/i, `${context}: must not render Bot Settle`);
  assert.doesNotMatch(html, /05:00 left/, `${context}: must not render 05:00 left`);
  assert.doesNotMatch(html, /Bot settle window/i, `${context}: must not render Bot settle window`);
  assert.doesNotMatch(
    html,
    /Decision:\s*<strong>\s*PENDING/i,
    `${context}: must not render Decision: PENDING`
  );
  assert.doesNotMatch(html, /Fast Merge/i, `${context}: must not render Fast Merge`);
  assert.doesNotMatch(html, /Trial Gate Needed/i, `${context}: must not render Trial Gate Needed`);
  assert.doesNotMatch(html, /Idle handoff/i, `${context}: must not render Idle handoff`);
}

test('AC1 & AC2: latest archived swarm (no live replacement) keeps matched open PR #120, skips earlier merged #100/#450, populates reviewQueue, and suppresses unrelated #510', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const archivedId = 'aaaa1111-2222-4333-8444-555566667777';
  const swarms = [
    {
      id: archivedId,
      shortId: 'aaaa1111',
      title: 'Wave E Sign-Off',
      isLocalBoard: false,
      isLive: false,
      isArchived: true,
      liveWorkerCount: 0,
      killedWorkerCount: 4,
      retiredReason: 'All 4 workers completed and reaped',
      repoRoot: '/workspace/widget-api',
      repoSlug: 'acme-org/widget-api',
      members: {
        'adv-rev-93': {
          conversation_id: '11111111-1111-4111-8111-111111111111',
          model: 'gemini-2.5-pro',
          killed: true,
        },
        coordinator: {
          conversation_id: archivedId,
          role: 'coordinator',
          killed: true,
        },
        'dev-401': {
          conversation_id: '44444444-4444-4444-8444-444444444444',
          model: 'claude-sonnet-4-6',
          killed: true,
        },
        'dev-93': {
          conversation_id: '22222222-2222-4222-8222-222222222222',
          model: 'claude-sonnet-4-6',
          killed: true,
        },
        'test-rev-93': {
          conversation_id: '33333333-3333-4333-8333-333333333333',
          model: 'gemini-2.5-pro',
          killed: true,
        },
      },
    },
  ];

  const snap = buildFullState(
    { swarmId: archivedId },
    {
      nowMs,
      swarms,
      swarm: swarms[0],
      repo: {
        repoRoot: '/workspace/widget-api',
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
        autoMerge: false,
      },
      boardMsgs: [
        {
          seq: 1,
          ts: '2026-11-14T09:00:00Z',
          agent: 'dev-401',
          issue: 401,
          text: '[#401] MERGED PR #450',
        },
        {
          seq: 2,
          ts: '2026-11-14T09:10:00Z',
          agent: 'coordinator',
          kind: 'brief',
          issue: 93,
          text: '@dev-93 [#93] Fix archived Ready PR card',
        },
        {
          seq: 3,
          ts: '2026-11-14T09:30:00Z',
          agent: 'dev-93',
          issue: 93,
          text: '[#93] DRAFT_PR_OPEN #100',
        },
        {
          seq: 4,
          ts: '2026-11-14T09:45:00Z',
          agent: 'coordinator',
          issue: 93,
          text: '[#93] MERGED PR #100',
        },
        {
          seq: 5,
          ts: '2026-11-14T10:15:00Z',
          agent: 'test-rev-93',
          issue: 93,
          text: '[#93] TESTS_APPROVED',
        },
        {
          seq: 6,
          ts: '2026-11-14T10:35:00Z',
          agent: 'dev-93',
          issue: 93,
          text: '[#93] DRAFT_PR_OPEN #120 head=abc1234',
        },
        {
          seq: 7,
          ts: '2026-11-14T10:45:00Z',
          agent: 'adv-rev-93',
          issue: 93,
          text: '[#93] ADV_REVIEW_CLEAN PR #120 head=abc1234',
        },
        {
          seq: 8,
          ts: '2026-11-14T10:50:00Z',
          agent: 'coordinator',
          issue: 93,
          text: '[#93] TAKEOVER PR #120 — Ready for human sign-off',
        },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-14T09:00:00Z', issue: 401, pr: 450, event: 'MERGED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-14T09:30:00Z', issue: 93, pr: 100, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
        { seq: 3, ts: '2026-11-14T09:45:00Z', issue: 93, pr: 100, event: 'MERGED', agent: 'coordinator' },
        { seq: 4, ts: '2026-11-14T10:00:00Z', issue: 93, event: 'REOPENED', agent: 'coordinator' },
        { seq: 5, ts: '2026-11-14T10:35:00Z', issue: 93, pr: 120, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
        { seq: 6, ts: '2026-11-14T10:45:00Z', issue: 93, pr: 120, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-93' },
        { seq: 7, ts: '2026-11-14T10:50:00Z', issue: 93, pr: 120, event: 'TAKEOVER', agent: 'coordinator' },
      ],
      mergedPrs: {
        100: { number: 100, title: 'fix: earlier merged attempt (#93)', mergedAt: '2026-11-14T09:45:00Z' },
        450: { number: 450, title: 'feat: sibling merged slice (#401)', mergedAt: '2026-11-14T09:00:00Z' },
      },
      prs: [
        {
          number: 120,
          title: 'fix: archived Ready PR card (#93)',
          is_draft: false,
          head_branch: 'fix/93-archived-ready',
          head_oid: '0000000000000000000000000000000000000001',
          closing_issues: [93],
          related_issues: [93],
          passing_checks_count: 4,
          pending_checks: [],
          failing_checks: [],
          adv_lgtm_on_head: true,
          ci_settled_5m: true,
          merge_fast_path: true,
          next_action: 'WAITING_HUMAN_REVIEW',
          requested_reviewers: ['alice'],
        },
        {
          number: 510,
          title: 'feat: unrelated open PR (#465)',
          is_draft: false,
          head_branch: 'feat/465-unrelated',
          head_oid: '0000000000000000000000000000000000000002',
          closing_issues: [465],
          related_issues: [465],
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-14T11:55:00Z'),
      issues: {
        93: { number: 93, title: 'Archived swarm with open Ready PRs', state: 'OPEN', labels: ['area:board'] },
        401: { number: 401, title: 'Sibling closed slice', state: 'CLOSED', closedAt: '2026-11-14T09:00:00Z', labels: ['area:board'] },
        465: { number: 465, title: 'Unrelated newer ticket', state: 'OPEN', labels: ['area:board'] },
      },
    },
    { nowMs }
  );

  assert.equal(snap.swarm.isArchived, true);
  assert.equal(snap.swarm.liveReplacementSwarmId, '');
  assert.equal(snap.swarm.suppressedOpenPrCount, 1, 'Only unrelated PR #510 should be suppressed');
  assert.deepEqual(
    snap.tickets.map((t) => t.issue),
    [93, 401],
    'Ticket #465 from unrelated PR #510 must not appear on archived swarm'
  );
  assert.deepEqual(
    snap.reviewQueue.map((q) => q.issue),
    [93],
    'Latest archived swarm with matched Ready PR #120 must populate reviewQueue with #93 only'
  );

  const t93 = snap.tickets.find((t) => t.issue === 93);
  assert.ok(t93);
  assert.equal(t93.gate, 5);
  assert.ok(t93.pr, 'Expected live PR object on #93');
  assert.equal(t93.pr.isStub, false);
  assert.equal(t93.pr.number, 120, '#93 must bind to open PR #120 rather than earlier merged #100');
  assert.equal(t93.pr.ciSettled5m, true);
  assert.equal(t93.pr.settleRemaining, 0);
  assert.equal(t93.batonBucket, 'human_wait');
  assert.equal(t93.batonLabel, '👤 Awaiting human review');
  assert.equal(t93.subPhase, 'WAITING_HUMAN_REVIEW');

  const t401 = snap.tickets.find((t) => t.issue === 401);
  assert.ok(t401);
  assert.equal(t401.gate, 6);
  assert.equal(t401.mergedPr, 450);
  assert.ok(!t401.pr || t401.pr.isStub === true, 'Closed sibling #401 must not receive an open/live PR');

  const cardHtml = renderTicketCard(t93);
  assert.match(cardHtml, /Settled ✓/);
  assert.doesNotMatch(cardHtml, /05:00 left/);
  assert.doesNotMatch(cardHtml, /Bot settle window/i);
  assert.doesNotMatch(cardHtml, /Idle handoff/i);
});

test('AC2: superseded archived swarm (with live replacement) keeps matched open PR, suppresses unrelated PR, and clears reviewQueue', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const archivedId = 'bbbb1111-2222-4333-8444-555566667777';
  const liveId = 'cccc1111-2222-4333-8444-555566667777';
  const swarms = [
    {
      id: archivedId,
      shortId: 'bbbb1111',
      title: 'Wave C Archived',
      isLocalBoard: false,
      isLive: false,
      isArchived: true,
      liveWorkerCount: 0,
      killedWorkerCount: 2,
      repoRoot: '/workspace/widget-api',
      repoSlug: 'acme-org/widget-api',
      members: {
        coordinator: { conversation_id: archivedId, role: 'coordinator', killed: true },
        'dev-93': { conversation_id: '22222222-2222-4222-8222-222222222222', killed: true },
      },
    },
    {
      id: liveId,
      shortId: 'cccc1111',
      title: 'Wave D Live',
      isLocalBoard: false,
      isLive: true,
      isArchived: false,
      liveWorkerCount: 1,
      killedWorkerCount: 0,
      repoRoot: '/workspace/widget-api',
      repoSlug: 'acme-org/widget-api',
      members: {
        coordinator: { conversation_id: liveId, role: 'coordinator', killed: false },
        'dev-465': { conversation_id: '44444444-4444-4444-8444-444444444444', killed: false },
      },
    },
  ];

  const snap = buildFullState(
    { swarmId: archivedId },
    {
      nowMs,
      swarms,
      swarm: swarms[0],
      repo: {
        repoRoot: '/workspace/widget-api',
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [
        { seq: 1, ts: '2026-11-14T10:00:00Z', agent: 'dev-93', issue: 93, text: '[#93] DRAFT_PR_OPEN #120' },
        { seq: 2, ts: '2026-11-14T10:10:00Z', agent: 'coordinator', issue: 93, text: '[#93] TAKEOVER PR #120' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-14T10:10:00Z', issue: 93, pr: 120, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-14T11:30:00Z', issue: 465, pr: 510, event: 'DRAFT_PR_OPEN', agent: 'dev-465' },
      ],
      prs: [
        {
          number: 120,
          title: 'fix: matched archived Ready PR (#93)',
          is_draft: false,
          head_branch: 'fix/93-matched',
          head_oid: '0000000000000000000000000000000000000001',
          closing_issues: [93],
          related_issues: [93],
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
        {
          number: 510,
          title: 'feat: unrelated Wave D PR (#465)',
          is_draft: false,
          head_branch: 'feat/465-wave-d',
          head_oid: '0000000000000000000000000000000000000002',
          closing_issues: [465],
          related_issues: [465],
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
      prsUpdatedAt: nowMs,
      issues: {
        93: { number: 93, title: 'Matched archived ticket', state: 'OPEN', labels: ['area:board'] },
        465: { number: 465, title: 'Unrelated newer ticket', state: 'OPEN', labels: ['area:board'] },
      },
    },
    { nowMs }
  );

  assert.equal(snap.swarm.liveReplacementSwarmId, liveId);
  assert.equal(snap.swarm.suppressedOpenPrCount, 1);
  assert.deepEqual(
    snap.tickets.map((t) => t.issue),
    [93],
    'Only matched ticket #93 should render; unrelated PR #510 / #465 must stay hidden'
  );
  assert.equal(snap.tickets[0].pr.isStub, false);
  assert.equal(snap.tickets[0].pr.number, 120);
  assert.deepEqual(snap.reviewQueue, [], 'Superseded archived swarm with live replacement keeps reviewQueue empty');
});

test('AC3: isStub: true placeholder PRs omit synthetic Bot Settle, Decision: PENDING, Fast Merge, and Idle handoff in state and UI', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const stubTicket = inferTicketFromSignals({
    issue: 93,
    nowMs,
    settleWindowSeconds: 300,
    linkedPrNum: 210,
    pr: null,
    events: [
      {
        seq: 1,
        time: '2026-11-14 10:00:00 UTC',
        rawTime: '2026-11-14T10:00:00Z',
        agent: 'dev-93',
        kind: 'post',
        rawText: '[#93] DRAFT_PR_OPEN #210',
        text: 'DRAFT_PR_OPEN #210',
      },
      {
        seq: 2,
        time: '2026-11-14 10:15:00 UTC',
        rawTime: '2026-11-14T10:15:00Z',
        agent: 'coordinator',
        kind: 'post',
        rawText: '[#93] TAKEOVER PR #210',
        text: 'TAKEOVER PR #210',
      },
    ],
    issueTransitions: [
      { seq: 1, ts: '2026-11-14T10:00:00Z', issue: 93, pr: 210, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
      { seq: 2, ts: '2026-11-14T10:15:00Z', issue: 93, pr: 210, event: 'TAKEOVER', agent: 'coordinator' },
    ],
    issueWorkers: [
      { name: 'adv-rev-93', kind: 'adv-rev', killed: true, state: 'killed' },
      { name: 'dev-93', kind: 'dev', killed: true, state: 'killed' },
      { name: 'test-rev-93', kind: 'test-rev', killed: true, state: 'killed' },
    ],
  });

  assert.equal(stubTicket.gate, 5);
  assert.ok(stubTicket.pr);
  assert.equal(stubTicket.pr.isStub, true);
  assert.ok(!(stubTicket.pr.settleRemaining > 0), 'isStub PR must not seed settleRemaining: 300');
  assert.notEqual(stubTicket.pr.mergeFastPath, true, 'isStub PR must not seed mergeFastPath: true');
  assert.notEqual(stubTicket.subPhase, 'Bot settle window');
  assert.notEqual(stubTicket.batonBucket, 'idle_handoff');
  assert.notEqual(stubTicket.batonLabel, '⚠ Idle handoff');
  assertNoFakeStubTelemetryHtml(renderTicketCard(stubTicket), 'unmodified inferTicketFromSignals stubTicket');

  // Real buildFullState path where archived swarm references PR #210 missing from `prs: []`.
  const archivedId = 'dddd1111-2222-4333-8444-555566667777';
  const stubSnap = buildFullState(
    { swarmId: archivedId },
    {
      nowMs,
      swarms: [
        {
          id: archivedId,
          shortId: 'dddd1111',
          title: 'Wave Stub Snapshot',
          isLocalBoard: false,
          isLive: false,
          isArchived: true,
          liveWorkerCount: 0,
          killedWorkerCount: 3,
          repoRoot: '/workspace/widget-api',
          repoSlug: 'acme-org/widget-api',
          members: {
            'adv-rev-93': { conversation_id: '11111111-1111-4111-8111-111111111111', killed: true },
            coordinator: { conversation_id: archivedId, role: 'coordinator', killed: true },
            'dev-93': { conversation_id: '22222222-2222-4222-8222-222222222222', killed: true },
            'test-rev-93': { conversation_id: '33333333-3333-4333-8333-333333333333', killed: true },
          },
        },
      ],
      repo: {
        repoRoot: '/workspace/widget-api',
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [
        { seq: 1, ts: '2026-11-14T10:00:00Z', agent: 'dev-93', issue: 93, text: '[#93] DRAFT_PR_OPEN #210' },
        { seq: 2, ts: '2026-11-14T10:15:00Z', agent: 'coordinator', issue: 93, text: '[#93] TAKEOVER PR #210' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-14T10:00:00Z', issue: 93, pr: 210, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
        { seq: 2, ts: '2026-11-14T10:15:00Z', issue: 93, pr: 210, event: 'TAKEOVER', agent: 'coordinator' },
      ],
      prs: [],
      prsUpdatedAt: nowMs,
      issues: {
        93: { number: 93, title: 'Missing live PR stub ticket', state: 'OPEN', labels: ['area:board'] },
      },
    },
    { nowMs }
  );
  const fullStateStubCard = stubSnap.tickets.find((t) => t.issue === 93);
  assert.ok(fullStateStubCard && fullStateStubCard.pr);
  assert.equal(fullStateStubCard.pr.isStub, true);
  assert.equal(fullStateStubCard.pr.number, 210);
  assert.notEqual(fullStateStubCard.batonBucket, 'idle_handoff');
  assert.notEqual(fullStateStubCard.subPhase, 'Bot settle window');
  assertNoFakeStubTelemetryHtml(renderTicketCard(fullStateStubCard), 'buildFullState missing-PR stub card');

  // Also test renderTicketCard directly against a hand-crafted override payload
  // containing synthetic fields to ensure pipeline.js never renders fake telemetry from isStub.
  const overrideHtml = renderTicketCard({
    ...stubTicket,
    batonBucket: 'idle_handoff',
    batonLabel: '⚠ Idle handoff',
    batonElapsedSec: 600,
    pr: {
      ...stubTicket.pr,
      isStub: true,
      settleRemaining: 300,
      mergeFastPath: true,
      reviewDecision: '',
    },
  });
  assertNoFakeStubTelemetryHtml(overrideHtml, 'hand-crafted isStub override card');
});

test('AC4: retired-ticket worker fallback selects most recently active or latest-stage worker over alphabetical test-rev-*', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const alphabeticalWorkers = [
    { name: 'adv-rev-93', kind: 'adv-rev', killed: true, state: 'killed' },
    { name: 'dev-93', kind: 'dev', killed: true, state: 'killed' },
    { name: 'test-rev-93', kind: 'test-rev', killed: true, state: 'killed' },
  ];

  // 1) Most recent activity timestamp/seq wins (dev-93 pushed a fix after adv-rev-93)
  const devLatest = inferTicketFromSignals({
    issue: 93,
    nowMs,
    issueWorkers: alphabeticalWorkers,
    events: [
      { seq: 1, rawTime: '2026-11-14T10:10:00Z', agent: 'test-rev-93', kind: 'post', rawText: '[#93] TESTS_APPROVED' },
      { seq: 2, rawTime: '2026-11-14T10:30:00Z', agent: 'adv-rev-93', kind: 'post', rawText: '[#93] ADV_CHANGES_NEEDED' },
      { seq: 3, rawTime: '2026-11-14T10:45:00Z', agent: 'dev-93', kind: 'post', rawText: '[#93] BOUNCE_FIXED' },
    ],
    issueTransitions: [
      { seq: 1, ts: '2026-11-14T10:10:00Z', issue: 93, event: 'TESTS_APPROVED', agent: 'test-rev-93' },
      { seq: 2, ts: '2026-11-14T10:30:00Z', issue: 93, event: 'ADV_CHANGES_NEEDED', agent: 'adv-rev-93' },
      { seq: 3, ts: '2026-11-14T10:45:00Z', issue: 93, event: 'BOUNCE_FIXED', agent: 'dev-93' },
    ],
  });
  assert.equal(devLatest.activeWorker?.name, 'dev-93');

  // 2) When adv-rev-93 posted most recently, adv-rev-93 wins over alphabetical test-rev-93
  const advLatest = inferTicketFromSignals({
    issue: 93,
    nowMs,
    issueWorkers: alphabeticalWorkers,
    events: [
      { seq: 1, rawTime: '2026-11-14T10:10:00Z', agent: 'test-rev-93', kind: 'post', rawText: '[#93] TESTS_APPROVED' },
      { seq: 2, rawTime: '2026-11-14T10:25:00Z', agent: 'dev-93', kind: 'post', rawText: '[#93] DRAFT_PR_OPEN #120' },
      { seq: 3, rawTime: '2026-11-14T10:40:00Z', agent: 'adv-rev-93', kind: 'post', rawText: '[#93] ADV_REVIEW_CLEAN PR #120' },
    ],
    issueTransitions: [
      { seq: 1, ts: '2026-11-14T10:40:00Z', issue: 93, pr: 120, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-93' },
    ],
  });
  assert.equal(advLatest.activeWorker?.name, 'adv-rev-93');

  // 3) Without worker-authored messages/timestamps, Gate 4/5 fallback picks latest-stage adv-rev-93 (never test-rev-93)
  const stageFallbackGate5 = inferTicketFromSignals({
    issue: 93,
    nowMs,
    issueWorkers: alphabeticalWorkers,
    pr: {
      number: 120,
      is_draft: false,
      head_branch: 'fix/93',
      head_oid: 'abc1234',
      pending_checks: [],
      failing_checks: [],
      ci_settled_5m: true,
      next_action: 'WAITING_HUMAN_REVIEW',
    },
    events: [],
    issueTransitions: [],
  });
  assert.equal(stageFallbackGate5.activeWorker?.name, 'adv-rev-93');

  // 4) Without worker-authored messages/timestamps, Gate 3 fallback picks dev-93 (never test-rev-93)
  const stageFallbackGate3 = inferTicketFromSignals({
    issue: 93,
    nowMs,
    issueWorkers: alphabeticalWorkers.filter((w) => w.kind !== 'adv-rev'),
    events: [
      { seq: 1, rawTime: '2026-11-14T10:10:00Z', agent: 'coordinator', kind: 'post', rawText: '[#93] TESTS_APPROVED' },
    ],
    issueTransitions: [
      { seq: 1, ts: '2026-11-14T10:10:00Z', issue: 93, event: 'TESTS_APPROVED', agent: 'coordinator' },
    ],
  });
  assert.equal(stageFallbackGate3.gate, 3);
  assert.equal(stageFallbackGate3.activeWorker?.name, 'dev-93');
});

test('AC2 regression (B1): re-dispatched issue PR in later swarm and extra closing_issues stay hidden on archived swarm', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const oldArchivedId = 'eeee1111-2222-4333-8444-555566667777';
  const liveWaveId = 'ffff1111-2222-4333-8444-555566667777';
  const oldSwarm = {
    id: oldArchivedId,
    shortId: 'eeee1111',
    title: 'Wave C Archived (No PR)',
    isLocalBoard: false,
    isLive: false,
    isArchived: true,
    liveWorkerCount: 0,
    killedWorkerCount: 2,
    updatedAt: Date.parse('2026-11-14T10:00:00Z'),
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: oldArchivedId, role: 'coordinator', killed: true },
      'dev-93': { conversation_id: '22222222-2222-4222-8222-222222222222', killed: true },
    },
  };
  const liveSwarm = {
    id: liveWaveId,
    shortId: 'ffff1111',
    title: 'Wave D Live',
    isLocalBoard: false,
    isLive: true,
    isArchived: false,
    liveWorkerCount: 1,
    killedWorkerCount: 0,
    updatedAt: Date.parse('2026-11-14T11:30:00Z'),
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: liveWaveId, role: 'coordinator', killed: false },
      'dev-93': { conversation_id: '55555555-5555-4555-8555-555555555555', killed: false },
    },
  };

  const baseFixture = (swarms) => ({
    nowMs,
    swarms,
    swarm: oldSwarm,
    repo: {
      repoRoot: '/workspace/widget-api',
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
    },
    boardMsgs: [
      { seq: 1, ts: '2026-11-14T09:50:00Z', agent: 'coordinator', kind: 'brief', issue: 93, text: '@dev-93 [#93] Initial attempt' },
    ],
    transitions: [
      { seq: 1, ts: '2026-11-14T11:20:00Z', issue: 93, pr: 200, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
      { seq: 2, ts: '2026-11-14T11:20:00Z', issue: 94, pr: 200, event: 'DRAFT_PR_OPEN', agent: 'dev-93' },
    ],
    prs: [
      {
        number: 200,
        title: 'feat: re-dispatched #93 and #94 (#93, #94)',
        is_draft: true,
        head_branch: 'feat/93-94-redispatch',
        head_oid: '0000000000000000000000000000000000000003',
        closing_issues: [93, 94],
        related_issues: [93, 94],
        pending_checks: ['ci'],
        failing_checks: [],
        next_action: 'DRAFT_INTERNAL_LOOP',
      },
    ],
    prsUpdatedAt: nowMs,
    issues: {
      93: { number: 93, title: 'Re-dispatched issue', state: 'OPEN', labels: ['area:board'] },
      94: { number: 94, title: 'Extra Wave D issue', state: 'OPEN', labels: ['area:board'] },
    },
  });

  // Both when superseded by live Wave D and when no live replacement exists, Wave C must hide #200 and #94
  for (const swarmList of [[oldSwarm, liveSwarm], [oldSwarm]]) {
    const snap = buildFullState({ swarmId: oldArchivedId }, baseFixture(swarmList), { nowMs });
    assert.equal(snap.swarm.suppressedOpenPrCount, 1);
    assert.deepEqual(snap.tickets.map((t) => t.issue), [93]);
    assert.equal(snap.tickets[0].pr, null, 'Wave C must not bind Wave D open PR #200 onto #93');
    assert.deepEqual(snap.reviewQueue, []);
  }

  // Also when archived Wave C did post PR #120 whose closing_issues include untouched #94, #94 must not appear
  const keptWithExtraSnap = buildFullState(
    { swarmId: oldArchivedId },
    {
      ...baseFixture([oldSwarm]),
      boardMsgs: [
        { seq: 1, ts: '2026-11-14T09:50:00Z', agent: 'dev-93', issue: 93, text: '[#93] DRAFT_PR_OPEN #120' },
      ],
      prs: [
        {
          number: 120,
          title: 'fix: matched #93 with extra closing ref (#93, #94)',
          is_draft: false,
          head_branch: 'fix/93-only',
          head_oid: '0000000000000000000000000000000000000004',
          closing_issues: [93, 94],
          related_issues: [93, 94],
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
    },
    { nowMs }
  );
  assert.deepEqual(keptWithExtraSnap.tickets.map((t) => t.issue), [93]);
  assert.equal(keptWithExtraSnap.tickets[0].pr?.number, 120);
});

test('AC1 & AC2 regression (B2): older archived swarm keeps reviewQueue empty when a newer archived swarm exists (no live swarm)', () => {
  const nowMs = Date.parse('2026-11-14T12:00:00Z');
  const olderId = '1111aaaa-2222-4333-8444-555566667777';
  const newerId = '2222bbbb-2222-4333-8444-555566667777';
  const olderArchived = {
    id: olderId,
    shortId: '1111aaaa',
    title: 'Wave C Older Archived',
    isLocalBoard: false,
    isLive: false,
    isArchived: true,
    liveWorkerCount: 0,
    killedWorkerCount: 2,
    updatedAt: Date.parse('2026-11-14T09:00:00Z'),
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: olderId, role: 'coordinator', killed: true },
      'dev-93': { conversation_id: '22222222-2222-4222-8222-222222222222', killed: true },
    },
  };
  const newerArchived = {
    id: newerId,
    shortId: '2222bbbb',
    title: 'Wave E Newer Archived',
    isLocalBoard: false,
    isLive: false,
    isArchived: true,
    liveWorkerCount: 0,
    killedWorkerCount: 2,
    updatedAt: Date.parse('2026-11-14T11:00:00Z'),
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: newerId, role: 'coordinator', killed: true },
      'dev-95': { conversation_id: '66666666-6666-4666-8666-666666666666', killed: true },
    },
  };

  const sharedRepo = {
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    webBaseUrl: 'https://github.com/acme-org/widget-api',
    mergedRetentionHours: 24,
    settleSeconds: 300,
  };
  const prs = [
    {
      number: 120,
      title: 'fix: older wave Ready PR (#93)',
      is_draft: false,
      head_branch: 'fix/93-old',
      head_oid: '0000000000000000000000000000000000000005',
      closing_issues: [93],
      pending_checks: [],
      failing_checks: [],
      ci_settled_5m: true,
      next_action: 'WAITING_HUMAN_REVIEW',
    },
    {
      number: 210,
      title: 'fix: newer wave Ready PR (#95)',
      is_draft: false,
      head_branch: 'fix/95-new',
      head_oid: '0000000000000000000000000000000000000006',
      closing_issues: [95],
      pending_checks: [],
      failing_checks: [],
      ci_settled_5m: true,
      next_action: 'WAITING_HUMAN_REVIEW',
    },
  ];
  const issues = {
    93: { number: 93, title: 'Older wave ticket', state: 'OPEN', labels: ['area:board'] },
    95: { number: 95, title: 'Newer wave ticket', state: 'OPEN', labels: ['area:board'] },
  };

  const olderSnap = buildFullState(
    { swarmId: olderId },
    {
      nowMs,
      swarms: [newerArchived, olderArchived],
      swarm: olderArchived,
      repo: sharedRepo,
      boardMsgs: [
        { seq: 1, ts: '2026-11-14T08:50:00Z', agent: 'coordinator', issue: 93, text: '[#93] TAKEOVER PR #120' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-14T08:50:00Z', issue: 93, pr: 120, event: 'TAKEOVER', agent: 'coordinator' },
      ],
      prs,
      prsUpdatedAt: nowMs,
      issues,
    },
    { nowMs }
  );
  assert.equal(olderSnap.swarm.liveReplacementSwarmId, '');
  assert.deepEqual(olderSnap.reviewQueue, [], 'Older archived swarm must not populate reviewQueue when a newer archived swarm exists');

  const newerSnap = buildFullState(
    { swarmId: newerId },
    {
      nowMs,
      swarms: [newerArchived, olderArchived],
      swarm: newerArchived,
      repo: sharedRepo,
      boardMsgs: [
        { seq: 1, ts: '2026-11-14T10:50:00Z', agent: 'coordinator', issue: 95, text: '[#95] TAKEOVER PR #210' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-14T10:50:00Z', issue: 95, pr: 210, event: 'TAKEOVER', agent: 'coordinator' },
      ],
      prs,
      prsUpdatedAt: nowMs,
      issues,
    },
    { nowMs }
  );
  assert.deepEqual(newerSnap.reviewQueue.map((q) => q.issue), [95]);
});

test('Ticket #144 AC6-AC10: Live repository view when zero live swarms, Archived Swarm banner punctuation & switch button, archived isolation, and live-swarm auto-select', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const LIVE_REPO_SWARM_ID = '__live_repo__';

  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const archivedId = 'aaaa1111-2222-4333-8444-555566667799';
  const liveId = 'bbbb1111-2222-4333-8444-555566667799';
  const archivedSwarm = {
    id: archivedId,
    shortId: 'aaaa1111',
    title: 'Wave F Archived',
    isLocalBoard: false,
    isLive: false,
    isArchived: true,
    liveWorkerCount: 0,
    killedWorkerCount: 4,
    retiredReason: 'All 4 workers completed and reaped',
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: archivedId, role: 'coordinator', killed: true },
      'dev-93': { conversation_id: '22222222-2222-4222-8222-222222222293', killed: true },
    },
  };
  const liveSwarm = {
    id: liveId,
    shortId: 'bbbb1111',
    title: 'Wave G Live',
    isLocalBoard: false,
    isLive: true,
    isArchived: false,
    liveWorkerCount: 1,
    killedWorkerCount: 0,
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    members: {
      coordinator: { conversation_id: liveId, role: 'coordinator', killed: false },
      'dev-512': { conversation_id: '33333333-3333-4333-8333-333333333512', killed: false },
    },
  };
  const sharedRepo = {
    repoRoot: '/workspace/widget-api',
    repoSlug: 'acme-org/widget-api',
    webBaseUrl: 'https://github.com/acme-org/widget-api',
    mergedRetentionHours: 24,
    settleSeconds: 300,
  };
  const openPr = {
    number: 510,
    title: 'feat: open repo PR (#465)',
    is_draft: false,
    head_branch: 'feat/465-live-repo',
    head_oid: '0000000000000000000000000000000000000011',
    closing_issues: [465],
    related_issues: [465],
    passing_checks_count: 3,
    pending_checks: [],
    failing_checks: [],
    ci_settled_5m: true,
    next_action: 'WAITING_HUMAN_REVIEW',
  };
  const backlog = {
    backlog_source: 'github',
    dispatchable_ready: [
      { number: 470, title: 'Up Next ticket #470', labels: ['area:board'] },
    ],
    soft_ready: [],
    in_flight_pr: [],
  };
  const issues = {
    93: { number: 93, title: 'Recent archived ticket', state: 'CLOSED', labels: ['area:board'] },
    465: { number: 465, title: 'Open PR ticket #465', state: 'OPEN', labels: ['area:board'] },
    470: { number: 470, title: 'Up Next ticket #470', state: 'OPEN', labels: ['area:board'] },
  };

  // AC6: On a project with >=1 open PRs and only archived swarms (zero live swarms),
  // explicit Live repository view shows current open PRs and Up Next backlog without mixing in reaped workers.
  const liveRepoSnap = buildFullState(
    { requestedSwarmId: LIVE_REPO_SWARM_ID, explicitRepoDir: '/workspace/widget-api' },
    {
      nowMs,
      swarms: [archivedSwarm],
      repo: sharedRepo,
      boardMsgs: [
        { seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'dev-93', issue: 93, text: '[#93] MERGED PR #100' },
      ],
      transitions: [
        { seq: 1, ts: '2026-12-01T10:00:00Z', issue: 93, pr: 100, event: 'MERGED', agent: 'coordinator' },
      ],
      prs: [openPr],
      prsUpdatedAt: nowMs,
      backlog,
      issues,
    },
    { nowMs }
  );
  assert.equal(liveRepoSnap.requestedSwarmMissing, false);
  assert.equal(liveRepoSnap.swarm?.id, LIVE_REPO_SWARM_ID);
  assert.equal(liveRepoSnap.swarm?.isLiveRepoView, true);
  assert.equal(liveRepoSnap.swarm?.isArchived, false);
  assert.equal(liveRepoSnap.swarm?.reapedCount, 0);
  assert.deepEqual(liveRepoSnap.tickets.map((t) => t.issue), [465]);
  assert.equal(liveRepoSnap.tickets[0].pr?.number, 510);
  assert.deepEqual(liveRepoSnap.tickets[0].workers, []);
  assert.deepEqual(liveRepoSnap.upNext?.items.map((it) => it.issue), [470]);

  // Also default to Live repository view when no swarmId is requested, zero live swarms exist, and open PRs exist.
  const autoLiveRepoSnap = buildFullState(
    { explicitRepoDir: '/workspace/widget-api' },
    {
      nowMs,
      swarms: [archivedSwarm],
      repo: sharedRepo,
      prs: [openPr],
      prsUpdatedAt: nowMs,
      backlog,
      issues,
    },
    { nowMs }
  );
  assert.equal(autoLiveRepoSnap.requestedSwarmMissing, false);
  assert.equal(autoLiveRepoSnap.swarm?.id, LIVE_REPO_SWARM_ID);
  assert.deepEqual(autoLiveRepoSnap.tickets.map((t) => t.issue), [465]);

  // AC6/AC10 real non-fixture path: on-disk archived swarm with requestedSwarmId: '__live_repo__'
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-live-repo-real-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const realRepo = path.join(tmpDir, 'widget-real');
  const realAppData = path.join(tmpDir, 'appdata');
  fs.mkdirSync(path.join(realRepo, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(realRepo, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/widget-real.git\n'
  );
  fs.mkdirSync(path.join(realRepo, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(realRepo, '.agents', 'coordinator', 'coordinator.json'), '{}');
  const realArchId = 'cccc1111-2222-4333-8444-555566667799';
  const realSwarmDir = path.join(realAppData, 'brain', realArchId, '.system_generated', 'swarm');
  fs.mkdirSync(realSwarmDir, { recursive: true });
  fs.writeFileSync(
    path.join(realSwarmDir, 'members.json'),
    JSON.stringify({
      title: 'Real Archived Wave',
      members: {
        coordinator: { conversation_id: realArchId, role: 'coordinator', killed: true },
        'dev-1': { conversation_id: '44444444-4444-4444-8444-444444444441', role: 'dev', killed: true },
      },
    })
  );
  fs.writeFileSync(
    path.join(realSwarmDir, 'board.jsonl'),
    `${JSON.stringify({
      seq: 1,
      ts: '2026-12-01T10:00:00Z',
      agent: 'coordinator',
      kind: 'brief',
      text: `@dev-1 WORKSPACE_PATH: ${realRepo}`,
    })}\n`
  );
  const realSnap = buildFullState(
    { requestedSwarmId: LIVE_REPO_SWARM_ID, explicitRepoDir: realRepo },
    null,
    { appDataDirs: [realAppData], noRefresh: true }
  );
  assert.equal(realSnap.swarm?.id, LIVE_REPO_SWARM_ID);
  assert.equal(realSnap.requestedSwarmMissing, false);

  // AC8: Explicitly selecting the archived swarm via requestedSwarmId still isolates and hides unrelated PR #510 (#465).
  const explicitArchivedSnap = buildFullState(
    { requestedSwarmId: archivedId, explicitRepoDir: '/workspace/widget-api' },
    {
      nowMs,
      swarms: [archivedSwarm],
      repo: sharedRepo,
      boardMsgs: [
        { seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'dev-93', issue: 93, text: '[#93] MERGED PR #100' },
      ],
      transitions: [
        { seq: 1, ts: '2026-12-01T10:00:00Z', issue: 93, pr: 100, event: 'MERGED', agent: 'coordinator' },
      ],
      prs: [openPr],
      prsUpdatedAt: nowMs,
      backlog,
      issues,
    },
    { nowMs }
  );
  assert.equal(explicitArchivedSnap.swarm?.id, archivedId);
  assert.equal(explicitArchivedSnap.swarm?.isArchived, true);
  assert.equal(explicitArchivedSnap.swarm?.suppressedOpenPrCount, 1);
  assert.deepEqual(explicitArchivedSnap.tickets.map((t) => t.issue), [93]);

  // AC9: When a live swarm is running, default selection picks the live swarm as before.
  const liveAutoSnap = buildFullState(
    { explicitRepoDir: '/workspace/widget-api' },
    {
      nowMs,
      swarms: [liveSwarm, archivedSwarm],
      repo: sharedRepo,
      prs: [openPr],
      prsUpdatedAt: nowMs,
      backlog,
      issues,
    },
    { nowMs }
  );
  assert.equal(liveAutoSnap.swarm?.id, liveId);

  // AC7: Archived Swarm banner punctuation ("...completed and reaped. Current open pull requests...")
  // and 1-click switch button to Live repository view.
  const escMatch = /function esc\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const bannerMatch = /function renderArchivedSwarmBanner\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(escMatch && bannerMatch, 'Expected esc and renderArchivedSwarmBanner in UI source');
  let bannerHtml = '';
  const listeners = {};
  let switchBtnEl = null;
  const bannerEl = {
    classList: { add() {}, remove() {} },
    get innerHTML() {
      return bannerHtml;
    },
    set innerHTML(v) {
      bannerHtml = String(v || '');
      const m = /data-switch-live-swarm="([^"]*)"/.exec(bannerHtml);
      switchBtnEl = m
        ? {
            getAttribute: (k) => (k === 'data-switch-live-swarm' ? m[1] : null),
            addEventListener: (ev, fn) => {
              listeners[ev] = fn;
            },
          }
        : null;
    },
    querySelector(sel) {
      if (sel === '[data-switch-live-swarm]') return switchBtnEl;
      return null;
    },
  };
  let synced = false;
  let polled = false;
  const uiState = { selectedSwarmId: archivedId, userPinnedSwarm: true };
  const runBanner = new Function(
    'document',
    'ui',
    'syncUrlQuery',
    'pollAll',
    `${escMatch[0]}; ${bannerMatch[0]}; return renderArchivedSwarmBanner;`
  )(
    { getElementById: (id) => (id === 'archived-swarm-banner' ? bannerEl : null) },
    uiState,
    () => {
      synced = true;
    },
    () => {
      polled = true;
    }
  );
  runBanner(explicitArchivedSnap);
  assert.match(
    bannerHtml,
    /All 4 workers completed and reaped\. Current open pull requests \(1\) are hidden/,
    'AC7: Archived Swarm banner must include period after reaped before Current open pull requests'
  );
  assert.ok(switchBtnEl, 'AC7: Expected switch-to-live-repo button when no live swarm exists');
  assert.equal(switchBtnEl.getAttribute('data-switch-live-swarm'), '__live_repo__');
  assert.ok(listeners.click, 'AC7: Expected click listener bound to switch button');
  listeners.click({ currentTarget: switchBtnEl });
  assert.equal(uiState.selectedSwarmId, '__live_repo__');
  assert.equal(synced, true);
  assert.equal(polled, true);

  // AC7 edge case: retiredReason that already ends with '.' must not produce '..'
  runBanner({
    ...explicitArchivedSnap,
    swarm: { ...explicitArchivedSnap.swarm, retiredReason: 'Session retired.' },
  });
  assert.match(bannerHtml, /Session retired\. Current open pull requests \(1\) are hidden/);
  assert.doesNotMatch(bannerHtml, /\.\./);
});
