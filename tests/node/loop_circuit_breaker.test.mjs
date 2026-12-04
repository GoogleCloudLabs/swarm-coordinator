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
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');

function makeFixture({
  members = {},
  boardMsgs = [],
  transitions = [],
  prs = [],
  issues = {},
  nowMs = Date.parse('2026-11-10T04:00:00Z'),
} = {}) {
  return {
    nowMs,
    swarm: {
      id: '00000000-0000-4000-8000-000000000107',
      isLocalBoard: false,
      title: 'Loop Circuit Breaker Test Swarm',
      members,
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
    issues,
  };
}

function renderEscalationBanner(escalationPayload, tickets = []) {
  const uiSrc = readBoardUiSource();
  const helpersSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'sidecars', 'board', 'ui', 'helpers.js'),
    'utf-8'
  );
  const headerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'sidecars', 'board', 'ui', 'header.js'),
    'utf-8'
  );

  const escStart = headerSrc.indexOf('// Escalation Banner');
  const escEnd = headerSrc.indexOf('syncTooltipAtPointer();', escStart);
  assert.ok(escStart > 0 && escEnd > escStart, 'Expected Escalation Banner block in header.js');
  const escBlock = headerSrc.slice(escStart, escEnd);

  const escMatch = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(helpersSrc);
  const tipMatch = /function tipAttr\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(helpersSrc);
  const safeHrefMatch = /function safeHref\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(helpersSrc);
  const linkifyMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(helpersSrc);
  assert.ok(escMatch && tipMatch && safeHrefMatch && linkifyMatch && uiSrc.length > 0);

  const { esc, tipAttr, linkifyRepoRefs } = new Function(
    `${escMatch[0]}
    ${tipMatch[0]}
    ${safeHrefMatch[0]}
    function currentWebBaseUrl() { return 'https://github.com/acme-org/widget-api'; }
    ${linkifyMatch[0]}
    return { esc, tipAttr, linkifyRepoRefs };`
  )();

  const listeners = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    return {
      id,
      value: '',
      disabled: false,
      innerHTML: '',
      textContent: '',
      classes,
      classList: {
        add(c) {
          classes.add(c);
        },
        remove(c) {
          classes.delete(c);
        },
        toggle(c) {
          if (classes.has(c)) {
            classes.delete(c);
            return false;
          }
          classes.add(c);
          return true;
        },
        contains(c) {
          return classes.has(c);
        },
      },
      setAttribute() {},
      removeAttribute() {},
      focus() {},
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return byId['esc-submit-btn'];
      },
      addEventListener(ev, cb) {
        listeners.set(`${id}:${ev}`, cb);
      },
    };
  };

  const byId = {
    'escalation-container': makeEl('escalation-container'),
    'esc-reply-input': makeEl('esc-reply-input'),
    'esc-reply-form': makeEl('esc-reply-form'),
    'btn-dismiss-esc': makeEl('btn-dismiss-esc'),
    'btn-approve-rec': makeEl('btn-approve-rec'),
    'btn-toggle-esc-full': makeEl('btn-toggle-esc-full'),
    'esc-submit-btn': makeEl('esc-submit-btn'),
  };

  const bannerUi = {
    locallyDismissedKeys: new Set(),
    lastEscalationKey: '',
    expandedEscalationKey: '',
  };
  const actionCalls = [];
  const renderFn = new Function(
    'data',
    'document',
    'ui',
    'esc',
    'tipAttr',
    'linkifyRepoRefs',
    'openConversationInHost',
    'postOperatorAction',
    escBlock
  );
  renderFn(
    { escalation: escalationPayload, tickets },
    { getElementById: (id) => byId[id] || null },
    bannerUi,
    esc,
    tipAttr,
    linkifyRepoRefs,
    () => {},
    async (payload) => {
      actionCalls.push(payload);
      return true;
    }
  );

  return {
    html: byId['escalation-container'].innerHTML,
    listeners,
    actionCalls,
    bannerEl: byId['escalation-container'],
  };
}

test('107-AC1 & 107-AC6: synthesized Loop Circuit Breaker has concrete remainingBlocker and text-only recommendation (no Approve button) and no duplicate title', async () => {
  const { buildFullState } = await import(MAIN_MJS);
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: '00000000-0000-4000-8000-000000000001',
          role: 'coordinator',
          killed: false,
        },
        'dev-97': {
          conversation_id: '00000000-0000-4000-8000-000000000097',
          role: 'dev',
          killed: false,
        },
      },
      transitions: [
        { seq: 1, ts: '2026-11-10T03:40:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        {
          seq: 2,
          ts: '2026-11-10T03:42:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 1,
          origin: 'WEAK_TESTS',
          agent: 'test-rev-97',
          reason: 'Missing integration test on _enrich_open_pr_node fallback.',
        },
        {
          seq: 3,
          ts: '2026-11-10T03:45:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 2,
          origin: 'WEAK_TESTS',
          agent: 'test-rev-97',
          reason: 'Mocked _enrich_open_pr_node instead of exercising real JSON loader.',
        },
        {
          seq: 4,
          ts: '2026-11-10T03:48:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 3,
          origin: 'WEAK_TESTS',
          agent: 'test-rev-97',
          reason: 'Still asserts mock return rather than real disk PR metadata.',
        },
      ],
      issues: {
        97: { number: 97, title: 'Enrich open PR node integration coverage', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );

  assert.equal(snap.escalation?.kind, 'loop_cap');
  assert.ok(
    (snap.escalation?.remainingBlocker || '').trim().length > 0,
    'Synthesized loop_cap card must populate remainingBlocker'
  );
  assert.ok(
    (snap.escalation?.recommendation || '').trim().length > 0,
    'Synthesized loop_cap card must populate a concrete default recommendation'
  );
  assert.equal(
    snap.escalation?.recommendedOptionId || '',
    '',
    'Synthesized loop_cap card must not set recommendedOptionId'
  );

  const rendered = renderEscalationBanner(snap.escalation, snap.tickets);
  assert.match(rendered.html, /★ Recommendation/, 'Synthesized card must render Recommendation box text');
  assert.match(rendered.html, /esc-rec-box/, 'Synthesized card must render .esc-rec-box');
  assert.doesNotMatch(rendered.html, /✓ Approve Recommended/, 'Synthesized card must not render Approve Recommended');
  assert.doesNotMatch(rendered.html, /btn-approve-rec/);
  assert.match(rendered.html, /🛑 LOOP CIRCUIT BREAKER · (?:<[^>]+>)*#97\b/);
  assert.doesNotMatch(
    rendered.html,
    /LOOP CIRCUIT BREAKER\s*·\s*Loop Circuit Breaker/,
    'Header must never repeat Loop Circuit Breaker'
  );

  const directDupe = renderEscalationBanner(
    {
      key: 'sw:loopcap:97',
      kind: 'loop_cap',
      issue: 97,
      source: 'Loop Circuit Breaker · #97 (PR #101)',
      summary: 'Loop hit cap',
      options: [{ id: 'A', label: 'A) Retry', replyText: 'Option A' }],
      recommendation: '',
      recommendedOptionId: '',
    },
    [{ issue: 97 }]
  );
  assert.match(directDupe.html, /🛑 LOOP CIRCUIT BREAKER · #97 \(PR #101\)/);
  assert.doesNotMatch(directDupe.html, /LOOP CIRCUIT BREAKER\s*·\s*Loop Circuit Breaker/);
});

test('107-AC2: Coordinator escalation renders Recommendation box whenever present and Approve Recommended ONLY when recommendedOptionId matches options', async () => {
  const { buildFullState } = await import(MAIN_MJS);
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const coordConvId = '00000000-0000-4000-8000-000000000001';

  const makeDecisionSnap = (recLine) =>
    buildFullState(
      {},
      makeFixture({
        nowMs,
        members: {
          coordinator: { conversation_id: coordConvId, role: 'coordinator', killed: false },
        },
        boardMsgs: [
          {
            seq: 12,
            time: '2026-11-10 03:55:00',
            agent: 'coordinator',
            kind: 'post',
            text: [
              '[NEEDS_DECISION] #107 — Decide Gate 2 integration test scope',
              'Summary: Gate 2 hit 3/3 rounds on _enrich_open_pr_node test coverage.',
              'Options:',
              '- A) Allow 1 targeted test-fix pass for the remaining blocker',
              '- B) Pause #107 for manual inspection while other tickets keep moving',
              recLine,
            ].join('\n'),
          },
        ],
        issues: { 107: { number: 107, title: 'Circuit breaker UI', state: 'OPEN', labels: [] } },
      }),
      { nowMs }
    );

  const matchedSnap = makeDecisionSnap('Recommendation: Option B — pause while human reviews.');
  assert.equal(matchedSnap.escalation?.recommendedOptionId, 'B');
  const matchedRender = renderEscalationBanner(matchedSnap.escalation, matchedSnap.tickets);
  assert.match(matchedRender.html, /★ Recommendation/);
  assert.match(matchedRender.html, /✓ Approve Recommended/);
  await matchedRender.listeners.get('btn-approve-rec:click')();
  assert.equal(matchedRender.actionCalls.length, 1);
  assert.match(matchedRender.actionCalls[0].text, /^Option B: Pause #107/);

  const mismatchedSnap = makeDecisionSnap('Recommendation: Option Z — nonexistent option.');
  assert.equal(mismatchedSnap.escalation?.recommendedOptionId, '');
  const mismatchedRender = renderEscalationBanner(mismatchedSnap.escalation, mismatchedSnap.tickets);
  assert.match(
    mismatchedRender.html,
    /★ Recommendation/,
    'Mismatched recommendation option id still renders text-only Recommendation box'
  );
  assert.match(mismatchedRender.html, /Option Z — nonexistent option/);
  assert.doesNotMatch(
    mismatchedRender.html,
    /✓ Approve Recommended/,
    'Mismatched recommendation option id must not render Approve Recommended button'
  );
  assert.doesNotMatch(mismatchedRender.html, /btn-approve-rec/);
});

test('107-AC3: fallback options are Gate 2-specific vs Gate 4 and Bounce-specific', async () => {
  const { buildFullState } = await import(MAIN_MJS);
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const gate2Forbidden = /loop[- ]ruling|LOOP_RESOLVED|append-nits|pull[- ]request|SKILL\.md\s+section\s+5/i;

  // 1. Gate 2 trip (no PR, 3 TESTS_CHANGES_NEEDED rounds)
  const g2Snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:32:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 1, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Missing AC1 test' },
        { seq: 3, ts: '2026-11-10T03:34:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 2, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Mock drift on AC1' },
        { seq: 4, ts: '2026-11-10T03:36:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 3, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Still mock-coupled' },
      ],
      issues: { 97: { number: 97, title: 'Gate 2 loop', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(g2Snap.escalation?.kind, 'loop_cap');
  assert.equal(g2Snap.escalation?.options?.length, 3);
  assert.match(g2Snap.escalation.options[0].label, /^A\) Allow 1 targeted test-fix pass for the remaining blocker/);
  assert.match(g2Snap.escalation.options[1].label, /^B\) Pause #97 for manual inspection while other tickets keep moving/);
  assert.match(g2Snap.escalation.options[2].label, /^C\) Override and advance #97 to Gate 3 implementation/);
  for (const opt of g2Snap.escalation.options) {
    assert.doesNotMatch(
      `${opt.label}\n${opt.replyText}`,
      gate2Forbidden,
      'Gate 2 fallback options must never ask for a Gate 4 PR ruling comment'
    );
  }

  // 2. Gate 4 Draft trip (PR with adv_loop_cap_exceeded)
  const g4Snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 98, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:31:00Z', issue: 98, event: 'TESTS_APPROVED', agent: 'test-rev-98' },
        { seq: 3, ts: '2026-11-10T03:32:00Z', issue: 98, pr: 198, event: 'DRAFT_PR_OPEN', agent: 'dev-98' },
        { seq: 4, ts: '2026-11-10T03:35:00Z', issue: 98, pr: 198, event: 'ADV_CHANGES_NEEDED', round: 1, origin: 'CODE_BUG', agent: 'adv-rev-98', reason: 'Null check missing' },
        { seq: 5, ts: '2026-11-10T03:40:00Z', issue: 98, pr: 198, event: 'ADV_CHANGES_NEEDED', round: 2, origin: 'CODE_BUG', agent: 'adv-rev-98', reason: 'Fallback still returns undefined' },
        { seq: 6, ts: '2026-11-10T03:45:00Z', issue: 98, pr: 198, event: 'ADV_CHANGES_NEEDED', round: 3, origin: 'CODE_BUG', agent: 'adv-rev-98', reason: 'Throws on empty list' },
      ],
      prs: [
        {
          number: 198,
          title: 'feat: #98',
          head_branch: 'feat/98-test',
          head_oid: 'abc1234',
          is_draft: true,
          closing_issues: [98],
          adv_review_rounds: 3,
          adv_consecutive_failures: 3,
          adv_loop_cap: 3,
          adv_loop_cap_exceeded: true,
        },
      ],
      issues: { 98: { number: 98, title: 'Gate 4 loop', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(g4Snap.escalation?.kind, 'loop_cap');
  assert.equal(g4Snap.escalation?.options?.length, 3);
  assert.match(g4Snap.escalation.options[0].label, /^A\) Allow 1 targeted fix \+ delta re-review pass/);
  assert.match(g4Snap.escalation.options[1].label, /^B\) Pause #98 for manual inspection while other tickets keep moving/);
  assert.match(
    g4Snap.escalation.options[2].label,
    /^C\) Break loop — log non-P0 polish via append-nits and post the loop ruling/
  );
  assert.match(g4Snap.escalation.options[2].replyText, /append-nits/);
  assert.match(g4Snap.escalation.options[2].replyText, /LOOP_RESOLVED/);

  // 3. Post-Ready Bounce trip (bounceCycles >= 2 with unfixed bounce)
  const bounceSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:00:00Z', issue: 101, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:05:00Z', issue: 101, event: 'TESTS_APPROVED', agent: 'test-rev-101' },
        { seq: 3, ts: '2026-11-10T03:10:00Z', issue: 101, pr: 201, event: 'DRAFT_PR_OPEN', agent: 'dev-101' },
        { seq: 4, ts: '2026-11-10T03:15:00Z', issue: 101, pr: 201, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-101' },
        { seq: 5, ts: '2026-11-10T03:20:00Z', issue: 101, pr: 201, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 6, ts: '2026-11-10T03:25:00Z', issue: 101, pr: 201, event: 'BOUNCE', origin: 'INFRA', agent: 'pr-mgr', reason: 'CI check timed out on runner pool' },
        { seq: 7, ts: '2026-11-10T03:30:00Z', issue: 101, pr: 201, event: 'BOUNCE_FIXED', agent: 'dev-101' },
        { seq: 8, ts: '2026-11-10T03:35:00Z', issue: 101, pr: 201, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-101' },
        { seq: 9, ts: '2026-11-10T03:40:00Z', issue: 101, pr: 201, event: 'BOUNCE', origin: 'CODE_BUG', agent: 'pr-mgr', reason: 'Bot review caught unhandled 409 status' },
      ],
      prs: [
        {
          number: 201,
          title: 'feat: #101',
          head_branch: 'feat/101-bounce',
          head_oid: 'def5678',
          is_draft: false,
          closing_issues: [101],
          adv_review_rounds: 2,
          adv_consecutive_failures: 0,
          adv_loop_cap: 2,
          adv_loop_cap_exceeded: false,
        },
      ],
      issues: { 101: { number: 101, title: 'Bounce loop', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(bounceSnap.escalation?.kind, 'loop_cap');
  assert.equal(bounceSnap.escalation?.options?.length, 3);
  assert.match(bounceSnap.escalation.options[0].label, /^A\) Allow 1 targeted fix \+ delta re-review pass/);
  assert.match(bounceSnap.escalation.options[1].label, /^B\) Pause #101 for manual inspection while other tickets keep moving/);
  assert.match(
    bounceSnap.escalation.options[2].label,
    /^C\) Break loop — log non-P0 polish via append-nits and post the loop ruling/
  );
});

test('107-AC4: parseEscalationContent stops inline scan before markers, keeps defaultOptions when <2 options, handles mixed input and e.g./i.e., and protects buildFullState end-to-end', async () => {
  const { buildFullState, parseEscalationContent } = await import(MAIN_MJS);
  const defaults = [
    { id: 'A', label: 'A) Default A', replyText: 'Option A: Default A' },
    { id: 'B', label: 'B) Default B', replyText: 'Option B: Default B' },
    { id: 'C', label: 'C) Default C', replyText: 'Option C: Default C' },
  ];

  // Exact #107 prose case
  const proseAfterEvents = [
    'Red-test audit hit 3/3 change rounds without convergence.',
    '',
    'Recent ticket events:',
    "[#41 @test-rev-97] Needs (a) unit test on helper and (b) one check that '_enrich_open_pr_node' actually uses it (e.g. when the PR payload is missing). I recommend option A.",
  ].join('\n');

  const parsedEvents = parseEscalationContent(proseAfterEvents, {
    issue: 97,
    defaultOptions: defaults,
  });
  assert.deepEqual(
    parsedEvents.options,
    defaults,
    'Prose (a)/(b) under Recent ticket events: must never hijack defaultOptions'
  );
  assert.equal(
    parsedEvents.recommendation,
    '',
    'Worker "I recommend" prose under Recent ticket events: must never synthesize a recommendation'
  );

  // Stop markers: Full stack trace:, Context:, Details:
  for (const sectionHeader of ['Full stack trace:', 'Context:', 'Details:']) {
    const text = [
      'Gate 4 hit cap without convergence.',
      '',
      sectionHeader,
      'Note (a) first item and (b) second item (e.g. edge case).',
    ].join('\n');
    const res = parseEscalationContent(text, { issue: 99, defaultOptions: defaults });
    assert.deepEqual(res.options, defaults, `Prose under ${sectionHeader} must not hijack defaultOptions`);
  }

  // Discriminating mixed input: valid inline (a)/(b) BEFORE Recent ticket events:, plus (c) AFTER it -> exactly A and B, never C
  const mixedText = [
    'Need operator decision: (a) keep strict validation, or (b) allow legacy fallback.',
    '',
    'Recent ticket events:',
    '[#50 @dev-99] Also discussed (c) postponing migration until next release.',
  ].join('\n');
  const mixedRes = parseEscalationContent(mixedText, { issue: 99, defaultOptions: defaults });
  assert.deepEqual(
    mixedRes.options.map((o) => o.id),
    ['A', 'B'],
    'Inline scan must parse (a)/(b) before Recent ticket events: and stop before (c) after it'
  );
  assert.match(mixedRes.options[0].label, /^A\) keep strict validation/i);
  assert.match(mixedRes.options[1].label, /^B\) allow legacy fallback/i);

  // Fewer than 2 parsed options (only 1 inline option) keeps defaultOptions
  const onlyOneOption = 'Decision needed: choose (b) only one real option here.';
  const resOne = parseEscalationContent(onlyOneOption, { issue: 99, defaultOptions: defaults });
  assert.deepEqual(resOne.options, defaults, 'Single parsed option (<2) must keep defaultOptions');

  // Valid inline (a)/(b) options containing e.g. and i.e. must NOT truncate mid-abbreviation
  const inlineWithAbbrev =
    'Choose fix path: (a) check missing PR fallback (e.g. when API returns 404), or (b) return empty list (i.e. skip network lookup).';
  const resAbbrev = parseEscalationContent(inlineWithAbbrev, { issue: 99 });
  assert.equal(resAbbrev.options.length, 2);
  assert.match(resAbbrev.options[0].label, /when API returns 404\)/);
  assert.match(resAbbrev.options[1].label, /skip network lookup\)/);

  // End-to-end buildFullState: Gate 2-tripped ticket whose board event carries #97 prose keeps Gate 2 defaults and empty recommendation
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const e2eSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:32:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 1, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Need integration test' },
        { seq: 3, ts: '2026-11-10T03:34:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 2, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Still mocked' },
        { seq: 4, ts: '2026-11-10T03:36:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 3, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Unresolved integration gap' },
      ],
      boardMsgs: [
        {
          seq: 41,
          time: '2026-11-10 03:35:00',
          agent: 'test-rev-97',
          kind: 'post',
          text: "[#97] Needs (a) unit check on helper and (b) one check that '_enrich_open_pr_node' actually uses it (e.g. when PR payload is missing). I recommend option A.",
        },
      ],
      issues: { 97: { number: 97, title: 'Integration test gap', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(e2eSnap.escalation?.kind, 'loop_cap');
  assert.equal(e2eSnap.escalation?.options?.length, 3);
  assert.match(e2eSnap.escalation.options[0].label, /^A\) Allow 1 targeted test-fix pass for the remaining blocker/);
  assert.equal(e2eSnap.escalation?.recommendedOptionId || '', '');
  const benignG2Snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:32:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 1, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Missing integration test' },
        { seq: 3, ts: '2026-11-10T03:34:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 2, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Still mocked' },
        { seq: 4, ts: '2026-11-10T03:36:00Z', issue: 97, event: 'LOOP_CAP_REACHED', agent: 'test-rev-97', reason: 'Gate 2 cap reached.' },
      ],
      issues: { 97: { number: 97, title: 'Integration test gap', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  const benignG2Rec = benignG2Snap.escalation?.recommendation || '';

  // Round 1 B1 regression: non-Coordinator worker post with explicit Options: / Recommendation:
  // under Recent ticket events: must NEVER hijack options or synthesize recommendation/Approve button.
  const workerStructuredSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:32:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 1, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Need integration test' },
        { seq: 3, ts: '2026-11-10T03:34:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 2, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Still mocked' },
        { seq: 4, ts: '2026-11-10T03:36:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 3, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Unresolved integration gap' },
      ],
      boardMsgs: [
        {
          seq: 42,
          time: '2026-11-10 03:37:00',
          agent: 'test-rev-97',
          kind: 'post',
          text: [
            '[#97] TESTS_CHANGES_NEEDED round 3',
            'Options:',
            'A) log the missing integration test as a nit and advance',
            'B) add the test',
            'Recommendation: Option A',
          ].join('\n'),
        },
      ],
      issues: { 97: { number: 97, title: 'Integration test gap', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(workerStructuredSnap.escalation?.kind, 'loop_cap');
  assert.equal(
    workerStructuredSnap.escalation?.recommendation || '',
    e2eSnap.escalation?.recommendation || '',
    'Worker board post must never alter synthesized loop_cap recommendation'
  );
  assert.equal(workerStructuredSnap.escalation?.recommendedOptionId || '', '');
  assert.match(
    workerStructuredSnap.escalation?.options?.[0]?.label || '',
    /^A\) Allow 1 targeted test-fix pass for the remaining blocker/
  );
  const b1Render = renderEscalationBanner(
    workerStructuredSnap.escalation,
    workerStructuredSnap.tickets
  );
  assert.doesNotMatch(b1Render.html, /✓ Approve Recommended/);
  assert.doesNotMatch(b1Render.html, /btn-approve-rec/);

  // Round 2 B1 regression: worker-written LOOP_CAP_REACHED --reason containing Options:/(a)/(b)/Recommendation:
  // must NEVER replace loopDefaultOptions or fabricate a recommendation on a synthesized card.
  for (const trickyReason of [
    'Gate 2 cap. Options: (a) log as nit and advance, (b) one more pass. Recommendation: Option A.',
    'Recommend (a) logging the missing test as a nit. Choose between (a) log as nit and advance, or (b) one more pass.',
    'Gate 2 cap.\nOptions:\n- A) log as nit and advance\n- B) pause\nRecommendation: Option A',
  ]) {
    const reasonHijackSnap = buildFullState(
      {},
      makeFixture({
        nowMs,
        transitions: [
          { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
          { seq: 2, ts: '2026-11-10T03:32:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 1, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Missing integration test' },
          { seq: 3, ts: '2026-11-10T03:34:00Z', issue: 97, event: 'TESTS_CHANGES_NEEDED', round: 2, origin: 'WEAK_TESTS', agent: 'test-rev-97', reason: 'Still mocked' },
          { seq: 4, ts: '2026-11-10T03:36:00Z', issue: 97, event: 'LOOP_CAP_REACHED', agent: 'test-rev-97', reason: trickyReason },
        ],
        issues: { 97: { number: 97, title: 'Integration test gap', state: 'OPEN', labels: [] } },
      }),
      { nowMs }
    );
    assert.equal(reasonHijackSnap.escalation?.kind, 'loop_cap');
    assert.equal(
      reasonHijackSnap.escalation?.recommendation || '',
      benignG2Rec,
      'Worker-written LOOP_CAP_REACHED reason must never alter synthesized loop_cap recommendation'
    );
    assert.equal(reasonHijackSnap.escalation?.recommendedOptionId || '', '');
    assert.equal(reasonHijackSnap.escalation?.options?.length, 3);
    assert.match(
      reasonHijackSnap.escalation?.options?.[0]?.label || '',
      /^A\) Allow 1 targeted test-fix pass for the remaining blocker/
    );
    const reasonRender = renderEscalationBanner(
      reasonHijackSnap.escalation,
      reasonHijackSnap.tickets
    );
    assert.doesNotMatch(reasonRender.html, /✓ Approve Recommended/);
    assert.doesNotMatch(reasonRender.html, /btn-approve-rec/);
  }

  // Direct parseEscalationContent must stop structured header scan at Recent ticket events: / Full stack trace:
  for (const marker of ['Recent ticket events:', 'Full stack trace:']) {
    const directRes = parseEscalationContent(
      [
        'Red-test audit hit 3/3 change rounds without convergence.',
        '',
        marker,
        'Options:',
        'A) unsafe shortcut',
        'B) other shortcut',
        'Recommendation: Option A',
      ].join('\n'),
      { issue: 97, defaultOptions: defaults }
    );
    assert.deepEqual(directRes.options, defaults, `Structured scan must stop at ${marker}`);
    assert.equal(directRes.recommendation, '', `Recommendation under ${marker} must be ignored`);
  }
});

test('107-AC5: Loop Circuit Breaker card isolates per-ticket roundHistory for Gate 2 and Gate 4/Bounce and escapes HTML markup in place', async () => {
  const { buildFullState } = await import(MAIN_MJS);
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const xssReason = 'Missing validation on <img src=x onerror=alert(1)> payload & <script>alert(2)</script>';

  // Gate 2 history with interleaved sibling ticket #99 transitions
  const snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 97, event: 'PLAN_APPROVED', agent: 'coordinator' },
        {
          seq: 2,
          ts: '2026-11-10T03:31:00Z',
          issue: 99,
          event: 'TESTS_CHANGES_NEEDED',
          round: 1,
          origin: 'CODE_BUG',
          agent: 'test-rev-99',
          reason: 'Sibling ticket #99 transition that must NOT bleed into #97',
        },
        {
          seq: 3,
          ts: '2026-11-10T03:32:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 1,
          origin: 'WEAK_TESTS',
          agent: 'test-rev-97',
          reason: 'No integration test on _enrich_open_pr_node.',
        },
        {
          seq: 4,
          ts: '2026-11-10T03:34:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 2,
          origin: 'WEAK_TESTS',
          agent: 'test-rev-97',
          reason: xssReason,
        },
        {
          seq: 5,
          ts: '2026-11-10T03:35:00Z',
          issue: 99,
          pr: 199,
          event: 'ADV_CHANGES_NEEDED',
          round: 1,
          origin: 'PLAN',
          agent: 'adv-rev-99',
          reason: 'Another sibling #99 finding that must stay excluded',
        },
        {
          seq: 6,
          ts: '2026-11-10T03:36:00Z',
          issue: 97,
          event: 'TESTS_CHANGES_NEEDED',
          round: 3,
          origin: 'SPEC',
          agent: 'test-rev-97',
          reason: 'Spec leaves empty-PR behavior ambiguous.',
        },
      ],
      issues: {
        97: { number: 97, title: 'Escaping and round history', state: 'OPEN', labels: [] },
        99: { number: 99, title: 'Sibling ticket', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );

  assert.equal(snap.escalation?.kind, 'loop_cap');
  assert.ok(Array.isArray(snap.escalation?.roundHistory), 'Expected escalation.roundHistory array');
  assert.deepEqual(snap.escalation.roundHistory, [
    {
      event: 'TESTS_CHANGES_NEEDED',
      round: 1,
      origin: 'WEAK_TESTS',
      reason: 'No integration test on _enrich_open_pr_node.',
    },
    {
      event: 'TESTS_CHANGES_NEEDED',
      round: 2,
      origin: 'WEAK_TESTS',
      reason: xssReason,
    },
    {
      event: 'TESTS_CHANGES_NEEDED',
      round: 3,
      origin: 'SPEC',
      reason: 'Spec leaves empty-PR behavior ambiguous.',
    },
  ]);

  const rendered = renderEscalationBanner(snap.escalation, snap.tickets);
  const historyBlockMatch = /<div class="esc-round-history">([\s\S]*?)<\/div>\s*<\/div>/.exec(rendered.html);
  assert.ok(historyBlockMatch, 'Expected .esc-round-history container in rendered banner');
  const historyHtml = historyBlockMatch[1];
  assert.ok(historyHtml.includes('Round 1 [WEAK_TESTS]: No integration test on _enrich_open_pr_node.'));
  assert.ok(
    historyHtml.includes(
      'Round 2 [WEAK_TESTS]: Missing validation on &lt;img src=x onerror=alert(1)&gt; payload &amp; &lt;script&gt;alert(2)&lt;/script&gt;'
    ),
    'Round 2 history line must render escaped markup inline in exact sequence'
  );
  assert.ok(historyHtml.includes('Round 3 [SPEC]: Spec leaves empty-PR behavior ambiguous.'));
  assert.ok(!historyHtml.includes('#99'), 'Sibling ticket #99 history must not appear');
  assert.ok(!rendered.html.includes('<img src=x'), 'Raw <img> tag must never appear in banner HTML');
  assert.ok(!rendered.html.includes('<script>alert'), 'Raw <script> tag must never appear in banner HTML');

  // Gate 4 + Bounce history case
  const g4HistSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:10:00Z', issue: 102, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:12:00Z', issue: 102, event: 'TESTS_APPROVED', agent: 'test-rev-102' },
        { seq: 3, ts: '2026-11-10T03:15:00Z', issue: 102, pr: 202, event: 'DRAFT_PR_OPEN', agent: 'dev-102' },
        { seq: 4, ts: '2026-11-10T03:20:00Z', issue: 102, pr: 202, event: 'ADV_CHANGES_NEEDED', round: 1, origin: 'CODE_BUG', agent: 'adv-rev-102', reason: 'Drops negative cents' },
        { seq: 5, ts: '2026-11-10T03:25:00Z', issue: 102, pr: 202, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-102' },
        { seq: 6, ts: '2026-11-10T03:30:00Z', issue: 102, pr: 202, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 7, ts: '2026-11-10T03:35:00Z', issue: 102, pr: 202, event: 'BOUNCE', origin: 'INFRA', agent: 'pr-mgr', reason: 'Flaky integration runner' },
        { seq: 8, ts: '2026-11-10T03:40:00Z', issue: 102, pr: 202, event: 'BOUNCE_FIXED', agent: 'dev-102' },
        { seq: 9, ts: '2026-11-10T03:45:00Z', issue: 102, pr: 202, event: 'BOUNCE', origin: 'WEAK_TESTS', agent: 'pr-mgr', reason: 'Missing retry assertion' },
      ],
      prs: [
        {
          number: 202,
          title: 'feat: #102',
          head_branch: 'feat/102-history',
          head_oid: 'fed9876',
          is_draft: false,
          closing_issues: [102],
          adv_review_rounds: 2,
          adv_consecutive_failures: 0,
          adv_loop_cap: 2,
          adv_loop_cap_exceeded: false,
        },
      ],
      issues: { 102: { number: 102, title: 'Gate 4 + Bounce history', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(g4HistSnap.escalation?.kind, 'loop_cap');
  assert.deepEqual(g4HistSnap.escalation?.roundHistory, [
    { event: 'ADV_CHANGES_NEEDED', round: 1, origin: 'CODE_BUG', reason: 'Drops negative cents' },
    { event: 'BOUNCE', round: 0, origin: 'INFRA', reason: 'Flaky integration runner' },
    { event: 'BOUNCE', round: 0, origin: 'WEAK_TESTS', reason: 'Missing retry assertion' },
  ]);
  const g4Rendered = renderEscalationBanner(g4HistSnap.escalation, g4HistSnap.tickets);
  assert.match(g4Rendered.html, /Round 1 \[CODE_BUG\]: Drops negative cents/);
  assert.match(g4Rendered.html, /Bounce \[INFRA\]: Flaky integration runner/);
  assert.match(g4Rendered.html, /Bounce \[WEAK_TESTS\]: Missing retry assertion/);
});

test('108-AC2: gates.mjs warns at 2/3 Gate 2 rounds, trips at 3/3 and 4/3, and leaves Gate 4 and Bounce caps unchanged', async () => {
  const { buildFullState } = await import(MAIN_MJS);
  const nowMs = Date.parse('2026-11-10T04:00:00Z');

  const runWithRounds = (rounds) => {
    const transitions = [
      { seq: 1, ts: '2026-11-10T03:30:00Z', issue: 108, event: 'PLAN_APPROVED', agent: 'coordinator' },
    ];
    for (let r = 1; r <= rounds; r++) {
      transitions.push({
        seq: r + 1,
        ts: `2026-11-10T03:3${r}:00Z`,
        issue: 108,
        event: 'TESTS_CHANGES_NEEDED',
        round: r,
        origin: 'WEAK_TESTS',
        agent: 'test-rev-108',
        reason: `Round ${r} missing edge case`,
      });
    }
    return buildFullState(
      {},
      makeFixture({
        nowMs,
        transitions,
        issues: { 108: { number: 108, title: 'Gate 2 cap threshold', state: 'OPEN', labels: [] } },
      }),
      { nowMs }
    );
  };

  // Round 1/3: neither tripped nor warned
  const snap1 = runWithRounds(1);
  const t1 = snap1.tickets.find((t) => t.issue === 108);
  assert.equal(t1?.loopGuard?.tripped, false);
  assert.equal(t1?.loopGuard?.warn, false);
  assert.equal(snap1.escalation, null);

  // Round 2/3: warns amber (2/3), does NOT trip red banner
  const snap2 = runWithRounds(2);
  const t2 = snap2.tickets.find((t) => t.issue === 108);
  assert.equal(t2?.loopGuard?.tripped, false, '2 Gate 2 rounds must not trip red circuit breaker');
  assert.equal(t2?.loopGuard?.warn, true, '2 Gate 2 rounds must warn at 2/3');
  assert.equal(t2?.loopGuard?.badge, '⚠ Test Loop 2/3');
  assert.equal(snap2.escalation, null, 'Routine 2-round convergence must not raise escalation banner');

  // Round 3/3: trips circuit breaker at 3/3
  const snap3 = runWithRounds(3);
  const t3 = snap3.tickets.find((t) => t.issue === 108);
  assert.equal(t3?.loopGuard?.tripped, true, '3 Gate 2 rounds must trip circuit breaker');
  assert.equal(t3?.loopGuard?.badge, '🛑 Test Loop 3/3');
  assert.match(t3?.loopGuard?.reason || '', /3\/3/);
  assert.equal(snap3.escalation?.kind, 'loop_cap');

  // Round 4/3: still trips
  const snap4 = runWithRounds(4);
  const t4 = snap4.tickets.find((t) => t.issue === 108);
  assert.equal(t4?.loopGuard?.tripped, true, '4 Gate 2 rounds must still trip circuit breaker');
  assert.equal(t4?.loopGuard?.badge, '🛑 Test Loop 4/3');
  assert.equal(snap4.escalation?.kind, 'loop_cap');

  // Gate 4 Draft cap unchanged: 2 consecutive failures warn, 3 trip
  const g4Warn = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:00:00Z', issue: 109, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:02:00Z', issue: 109, event: 'TESTS_APPROVED', agent: 'test-rev-109' },
        { seq: 3, ts: '2026-11-10T03:05:00Z', issue: 109, pr: 209, event: 'DRAFT_PR_OPEN', agent: 'dev-109' },
      ],
      prs: [
        {
          number: 209,
          title: 'feat: #109',
          head_branch: 'feat/109',
          head_oid: 'aaa111',
          is_draft: true,
          closing_issues: [109],
          adv_review_rounds: 2,
          adv_consecutive_failures: 2,
          adv_loop_cap: 3,
          adv_loop_cap_exceeded: false,
        },
      ],
      issues: { 109: { number: 109, title: 'Gate 4 cap unchanged', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  const t109w = g4Warn.tickets.find((t) => t.issue === 109);
  assert.equal(t109w?.loopGuard?.tripped, false);
  assert.equal(t109w?.loopGuard?.warn, true);
  assert.match(t109w?.loopGuard?.badge || '', /⚠ Adv Loop 2\/3/);

  const g4Trip = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:00:00Z', issue: 109, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:02:00Z', issue: 109, event: 'TESTS_APPROVED', agent: 'test-rev-109' },
        { seq: 3, ts: '2026-11-10T03:05:00Z', issue: 109, pr: 209, event: 'DRAFT_PR_OPEN', agent: 'dev-109' },
      ],
      prs: [
        {
          number: 209,
          title: 'feat: #109',
          head_branch: 'feat/109',
          head_oid: 'aaa111',
          is_draft: true,
          closing_issues: [109],
          adv_review_rounds: 3,
          adv_consecutive_failures: 3,
          adv_loop_cap: 3,
          adv_loop_cap_exceeded: true,
        },
      ],
      issues: { 109: { number: 109, title: 'Gate 4 cap unchanged', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  const t109t = g4Trip.tickets.find((t) => t.issue === 109);
  assert.equal(t109t?.loopGuard?.tripped, true);
  assert.equal(t109t?.loopGuard?.badge, '🛑 Adv Loop 3/3');

  // Post-Ready bounce cap unchanged: 1 bounce does not trip; 2 with unfixed bounce trips
  const bounce1 = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:00:00Z', issue: 110, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:02:00Z', issue: 110, event: 'TESTS_APPROVED', agent: 'test-rev-110' },
        { seq: 3, ts: '2026-11-10T03:05:00Z', issue: 110, pr: 210, event: 'DRAFT_PR_OPEN', agent: 'dev-110' },
        { seq: 4, ts: '2026-11-10T03:08:00Z', issue: 110, pr: 210, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-110' },
        { seq: 5, ts: '2026-11-10T03:10:00Z', issue: 110, pr: 210, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 6, ts: '2026-11-10T03:12:00Z', issue: 110, pr: 210, event: 'BOUNCE', origin: 'CODE_BUG', agent: 'pr-mgr', reason: 'First bounce' },
      ],
      prs: [
        {
          number: 210,
          title: 'feat: #110',
          head_branch: 'feat/110',
          head_oid: 'bbb222',
          is_draft: false,
          closing_issues: [110],
          adv_review_rounds: 1,
          adv_consecutive_failures: 0,
          adv_loop_cap: 2,
          adv_loop_cap_exceeded: false,
        },
      ],
      issues: { 110: { number: 110, title: 'Bounce cap unchanged', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.equal(bounce1.tickets.find((t) => t.issue === 110)?.loopGuard?.tripped, false);

  const bounce2 = buildFullState(
    {},
    makeFixture({
      nowMs,
      transitions: [
        { seq: 1, ts: '2026-11-10T03:00:00Z', issue: 110, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-10T03:02:00Z', issue: 110, event: 'TESTS_APPROVED', agent: 'test-rev-110' },
        { seq: 3, ts: '2026-11-10T03:05:00Z', issue: 110, pr: 210, event: 'DRAFT_PR_OPEN', agent: 'dev-110' },
        { seq: 4, ts: '2026-11-10T03:08:00Z', issue: 110, pr: 210, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-110' },
        { seq: 5, ts: '2026-11-10T03:10:00Z', issue: 110, pr: 210, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 6, ts: '2026-11-10T03:12:00Z', issue: 110, pr: 210, event: 'BOUNCE', origin: 'CODE_BUG', agent: 'pr-mgr', reason: 'First bounce' },
        { seq: 7, ts: '2026-11-10T03:15:00Z', issue: 110, pr: 210, event: 'BOUNCE_FIXED', agent: 'dev-110' },
        { seq: 8, ts: '2026-11-10T03:18:00Z', issue: 110, pr: 210, event: 'BOUNCE', origin: 'CODE_BUG', agent: 'pr-mgr', reason: 'Second bounce' },
      ],
      prs: [
        {
          number: 210,
          title: 'feat: #110',
          head_branch: 'feat/110',
          head_oid: 'bbb222',
          is_draft: false,
          closing_issues: [110],
          adv_review_rounds: 1,
          adv_consecutive_failures: 0,
          adv_loop_cap: 2,
          adv_loop_cap_exceeded: false,
        },
      ],
      issues: { 110: { number: 110, title: 'Bounce cap unchanged', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  const t110t = bounce2.tickets.find((t) => t.issue === 110);
  assert.equal(t110t?.loopGuard?.tripped, true);
  assert.equal(t110t?.loopGuard?.badge, '🛑 Bounce Cap 2/2');
});

test('108-AC4: parseEscalationContent parses 4-part Coordinator escalation format cleanly without bleeding sections', async () => {
  const { parseEscalationContent } = await import(MAIN_MJS);
  const fourPart = [
    '[NEEDS_DECISION] #108 — Gate 2 convergence blocker on auth middleware',
    'Summary: Gate 2, round 3/3. Developer and test reviewer agree a check is missing, but the same gap repeated twice.',
    'Remaining blocker: WEAK_TESTS — `_enrich_open_pr_node` has no integration test verifying missing-PR fallback.',
    '- Round 1 [WEAK_TESTS]: Missing integration test for `_enrich_open_pr_node`.',
    '- Round 2 [WEAK_TESTS]: Added mocked unit check, still missing real disk loader assertion.',
    'Options:',
    '- A) Allow 1 targeted test-fix pass for the remaining blocker',
    '- B) Pause #108 for manual inspection while other tickets keep moving',
    '- C) Override and advance #108 to Gate 3 implementation (only if non-blocking)',
    'Recommendation: Option A — core WEAK_TESTS coverage on `_enrich_open_pr_node` is still missing.',
  ].join('\n');

  const parsed = parseEscalationContent(fourPart, { issue: 108 });
  assert.equal(parsed.issue, 108);
  assert.match(parsed.summary, /^Gate 2, round 3\/3\./);
  assert.ok(
    !parsed.summary.includes('Remaining blocker:') && !parsed.summary.includes('Round 1'),
    'Summary must stay separate from Remaining blocker'
  );
  assert.match(parsed.remainingBlocker || '', /WEAK_TESTS/);
  assert.match(parsed.remainingBlocker || '', /Round 1 \[WEAK_TESTS\]/);
  assert.match(parsed.remainingBlocker || '', /Round 2 \[WEAK_TESTS\]/);
  assert.ok(
    !parsed.remainingBlocker.includes('Options:') && !parsed.remainingBlocker.includes('A) Allow'),
    'Remaining blocker must stop before Options:'
  );
  assert.deepEqual(
    parsed.options.map((o) => o.id),
    ['A', 'B', 'C']
  );
  assert.match(parsed.options[0].label, /^A\) Allow 1 targeted test-fix pass for the remaining blocker/);
  assert.match(parsed.options[1].label, /^B\) Pause #108 for manual inspection while other tickets keep moving/);
  assert.match(parsed.options[2].label, /^C\) Override and advance #108 to Gate 3 implementation/);
  assert.match(
    parsed.recommendation,
    /^Option A — core WEAK_TESTS coverage on `_enrich_open_pr_node` is still missing\./
  );
  assert.equal(parsed.recommendedOptionId, 'A');

  const rendered = renderEscalationBanner(
    { key: 'sw:board:108', kind: 'decision', source: 'coordinator', ...parsed },
    [{ issue: 108 }]
  );
  assert.match(
    rendered.html,
    /<div class="esc-field-label">Remaining blocker<\/div>\s*<div class="esc-blocker-text">[\s\S]*?WEAK_TESTS[\s\S]*?<\/div>/
  );

  // Round 1 B2 regression: markdown bold labels with colon inside (**Summary:**, **Options:**, etc.)
  const boldFourPart = [
    '[NEEDS_DECISION] #108 — Bold labels format',
    '**Summary:** Gate 2, round 3/3, stuck on same defect.',
    '**Remaining blocker:** WEAK_TESTS — Missing disk loader assertion.',
    '**Options:**',
    '- A) Allow 1 targeted test-fix pass for the remaining blocker',
    '- B) Pause #108 for manual inspection while other tickets keep moving',
    '**Recommendation:** Option A — core WEAK_TESTS blocker remains.',
  ].join('\n');
  const boldParsed = parseEscalationContent(boldFourPart, { issue: 108 });
  assert.equal(boldParsed.summary, 'Gate 2, round 3/3, stuck on same defect.');
  assert.equal(boldParsed.remainingBlocker, 'WEAK_TESTS — Missing disk loader assertion.');
  assert.deepEqual(
    boldParsed.options.map((o) => o.id),
    ['A', 'B']
  );
  assert.equal(
    boldParsed.options[0].label,
    'A) Allow 1 targeted test-fix pass for the remaining blocker'
  );
  assert.equal(
    boldParsed.options[0].replyText,
    'Option A: Allow 1 targeted test-fix pass for the remaining blocker'
  );
  assert.equal(boldParsed.recommendation, 'Option A — core WEAK_TESTS blocker remains.');
  assert.equal(boldParsed.recommendedOptionId, 'A');
});
