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

import { inTestProject } from './node/_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// `ticketLabel` / `ticketDevHandle` from app.js, for tests that evaluate single render
// functions outside the page.
const TICKET_LABEL_HELPERS_SRC = (() => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const m = /function ticketLabel\(t\) \{[\s\S]*?\n\}\n\nfunction ticketDevHandle\(t\) \{[\s\S]*?\n\}\n/.exec(appSrc);
  assert.ok(m, 'Expected ticketLabel and ticketDevHandle helpers in app.js');
  return m[0];
})();

function formatLocalBoardTime(utcIsoOrMs) {
  const dt = new Date(typeof utcIsoOrMs === 'number' ? utcIsoOrMs : Date.parse(utcIsoOrMs));
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(
    dt.getHours()
  )}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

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
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      isLocalBoard: false,
      title: 'Escalation Verification Swarm',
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

test('suppresses false-positive escalations from worker briefs, @worker coordinator notes, conditional guardrails, and answered ask_question turns', async () => {
  const { buildFullState, isBoardMessageOperatorEscalation, summarizeTranscriptSteps } =
    await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  assert.equal(
    typeof isBoardMessageOperatorEscalation,
    'function',
    'Expected isBoardMessageOperatorEscalation export'
  );

  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  // Historical ask_question already answered by USER_INPUT + routine non-question reply
  const coordTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        status: 'DONE',
        content: 'Use Option A.',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Confirmed Option A and approved the Gate 1 plan for #88.',
      },
    ],
    nowMs
  );
  assert.equal(
    coordTr.askedQuestion,
    false,
    'Historical ask_question turn already answered by USER_INPUT must not keep askedQuestion=true'
  );

  // Unanswered latest ask_question turn MUST still set askedQuestion=true
  const liveAskTr = summarizeTranscriptSteps(
    [
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
      },
    ],
    nowMs
  );
  assert.equal(liveAskTr.askedQuestion, true);

  const snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: '11111111-2222-3333-4444-555555555555',
          role: 'coordinator',
          killed: false,
          tr: coordTr,
        },
        'dev-88': {
          conversation_id: '66666666-7777-8888-9999-000000000000',
          role: 'dev',
          killed: false,
          wake_mode: 'working',
        },
      },
      boardMsgs: [
        {
          seq: 10,
          time: '2026-11-10 03:20:00',
          agent: 'coordinator',
          kind: 'brief',
          text:
            '@dev-88 You are `dev-88` for issue #88: https://github.com/acme-org/widget-api/issues/88.\n' +
            '1. Never touch prod; document prod steps in a ready-for-human ticket.\n' +
            '2. Proceed unless the design conflicts with an ADR; in that case post REVIEW_CONFLICT and stop.',
        },
        {
          seq: 11,
          time: '2026-11-10 03:24:00',
          agent: 'coordinator',
          kind: 'post',
          text:
            '@dev-88 [#88] PLAN_APPROVED. If anything hits a spec conflict post REVIEW_CONFLICT; otherwise open a Draft PR so reviewers can approve.',
        },
        {
          seq: 12,
          time: '2026-11-10 03:26:00',
          agent: 'dev-88',
          kind: 'post',
          text: '[#88] NEEDS_USER: Clarify retry header casing?',
        },
        {
          seq: 13,
          time: '2026-11-10 03:27:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@dev-88 [#88] Use lowercase canonical header key per RFC.',
        },
      ],
      issues: {
        88: { number: 88, title: 'Normalize retry header handling', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );

  const t88 = snap.tickets.find((t) => t.issue === 88);
  assert.equal(
    t88?.loopGuard?.tripped,
    false,
    'Conditional guardrail prose ("if ... post REVIEW_CONFLICT") must never trip loopGuard'
  );
  assert.equal(
    snap.escalation,
    null,
    'Briefs, @worker instructions, answered worker escalations, and routine non-question replies must not trigger NEEDS DECISION'
  );
});

test('parseEscalationContent and buildFullState parse structured [NEEDS_DECISION], inline (a)/(b)/(c), loop_cap, and 503 recovery options without truncating fullText', async () => {
  const { buildFullState, parseEscalationContent, summarizeTranscriptSteps } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  assert.equal(typeof parseEscalationContent, 'function', 'Expected parseEscalationContent export');

  const longContext = Array.from(
    { length: 12 },
    (_, i) => `Diagnostic line ${i + 1}: worker container entrypoint trace from integration harness.`
  ).join('\n');

  const structuredMsg = [
    '[NEEDS_DECISION] #88 — Container runner image vs per-task image layer',
    'Summary: WarmExecutor passes runner CLI flags to base Ubuntu task images that lack the runner entrypoint, causing immediate startup exit.',
    'Options:',
    '- A) Pin task registry digests to the runner base image and fail fast if the entrypoint is missing',
    '- B) Override non-runner image digests at runtime with the default runner image',
    '- C) Build separate per-task images layered FROM the runner image',
    'Recommendation: Option A — preserves exact image digest provenance without silent runtime swaps.',
    '',
    'Context:',
    longContext,
  ].join('\n');

  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const coordConvId = '11111111-2222-3333-4444-555555555555';

  const snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: coordConvId,
          role: 'coordinator',
          killed: false,
        },
      },
      boardMsgs: [
        {
          seq: 25,
          time: '2026-11-10 03:50:00',
          agent: 'coordinator',
          kind: 'post',
          text: structuredMsg,
        },
      ],
      issues: {
        88: { number: 88, title: 'Warm runner image contract', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );

  assert.ok(snap.escalation, 'Expected structured [NEEDS_DECISION] board post to surface');
  assert.equal(snap.escalation.kind, 'decision');
  assert.equal(snap.escalation.issue, 88);
  assert.equal(snap.escalation.conversationId, coordConvId);
  assert.match(snap.escalation.headline, /#88 — Container runner image vs per-task image layer/);
  assert.match(snap.escalation.summary, /WarmExecutor passes runner CLI flags/);
  assert.ok(
    !snap.escalation.summary.includes('Diagnostic line 12'),
    'Summary must stay concise and omit deep Context trace lines'
  );
  assert.equal(snap.escalation.options.length, 3);
  assert.equal(snap.escalation.options[0].id, 'A');
  assert.match(snap.escalation.options[0].label, /^A\) Pin task registry digests/);
  assert.match(snap.escalation.options[0].replyText, /^Option A: Pin task registry digests/);
  assert.match(snap.escalation.recommendation, /^Option A — preserves exact image digest provenance/);
  assert.equal(snap.escalation.recommendedOptionId, 'A');
  assert.equal(snap.escalation.fullText, structuredMsg, 'fullText must stay 100% untruncated');
  assert.ok(snap.escalation.fullText.length > 600);

  // Fallback extraction for inline (a)/(b)/(c) choices + Recommend (a)
  const unstructured =
    '@coordinator [#91] NEEDS_USER: Runner image mismatch blocks pilot #91. Fixes need a decision: (a) run the standard runner container, (b) build per-task images FROM the runner, or (c) pass an explicit entrypoint flag. Recommend (a) to unblock #91 fastest.\n\nFull stack trace:\n' +
    longContext;
  const parsedInline = parseEscalationContent(unstructured, { issue: 91 });
  assert.equal(parsedInline.issue, 91);
  assert.match(parsedInline.summary, /Runner image mismatch blocks pilot #91/);
  assert.equal(parsedInline.options.length, 3);
  assert.equal(parsedInline.options[0].id, 'A');
  assert.match(parsedInline.options[0].label, /run the standard runner container/i);
  assert.match(parsedInline.recommendation, /Recommend \(a\)/i);
  assert.equal(parsedInline.recommendedOptionId, 'A');
  assert.equal(parsedInline.fullText, unstructured);

  // Loop-cap escalation provides structured default options A/B/C + conversationId + untruncated events
  const loopSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: { conversation_id: coordConvId, role: 'coordinator', killed: false },
        'dev-92': {
          conversation_id: '22222222-3333-4444-5555-666666666666',
          role: 'dev',
          killed: false,
        },
      },
      transitions: [
        {
          seq: 1,
          ts: '2026-11-10T03:55:00Z',
          issue: 92,
          pr: 192,
          event: 'LOOP_CAP_REACHED',
          origin: 'SPEC',
          agent: 'adv-rev-92',
          reason: 'Round 3 Draft cap reached on HTTP 409 vs clamp behavior',
        },
      ],
      boardMsgs: [
        {
          seq: 30,
          time: '2026-11-10 03:54:00',
          agent: 'adv-rev-92',
          kind: 'post',
          text: '[#92] Round 3 finding: clarify whether over-reversal returns 409 or clamps.',
        },
      ],
      issues: {
        92: { number: 92, title: 'Over-reversal handling', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );
  assert.equal(loopSnap.escalation?.kind, 'loop_cap');
  assert.equal(loopSnap.escalation?.conversationId, '22222222-3333-4444-5555-666666666666');
  assert.equal(loopSnap.escalation?.options?.length, 3);
  assert.equal(loopSnap.escalation?.recommendedOptionId, 'A');
  assert.match(loopSnap.escalation?.fullText || '', /Recent ticket events:/);

  // 503 / model error escalation provides recovery options A/B + recommendation + conversationId
  const errTr = summarizeTranscriptSteps(
    [
      {
        step_index: 5,
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        error: 'API error (attempt 3): UNAVAILABLE (code 503): No capacity available for model auto on the server',
      },
    ],
    nowMs
  );
  const errSnap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: coordConvId,
          role: 'coordinator',
          model: 'auto',
          killed: false,
          tr: errTr,
        },
      },
    }),
    { nowMs }
  );
  assert.equal(errSnap.escalation?.kind, 'runtime_error');
  assert.equal(errSnap.escalation?.conversationId, coordConvId);
  assert.ok((errSnap.escalation?.options?.length || 0) >= 2, 'Expected 503 recovery options');
  assert.equal(errSnap.escalation?.recommendedOptionId, 'A');
  assert.match(errSnap.escalation?.fullText || '', /UNAVAILABLE \(code 503\)/);
});

test('SKILL.md, app.js, styles.css, sidecar.json, and buildBoardHtml enforce structured NEEDS DECISION UI and inline asset rules', async () => {
  const { buildBoardHtml } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md'), 'utf8');
  assert.match(skillMd, /\[NEEDS_DECISION\] #<issue> — <short/);
  assert.match(skillMd, /Summary:/);
  assert.match(skillMd, /Options:\n- A\)/);
  assert.match(skillMd, /Recommendation:\s*Option/);
  assert.match(skillMd, /Context:/);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /expandedEscalationKey/);
  assert.match(appJs, /data-esc-opt-idx=/);
  assert.match(appJs, /★ Recommended/);
  assert.match(appJs, /✓ Approve Recommended/);
  assert.match(appJs, /▾ Show full message/);
  assert.match(appJs, /▴ Hide full message/);
  assert.match(appJs, /Open Chat ↗/);

  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'styles.css'), 'utf8');
  assert.match(stylesCss, /\.esc-option-btn/);
  assert.match(stylesCss, /\.esc-rec-box/);
  assert.match(stylesCss, /\.esc-fulltext-pre[\s\S]*?white-space:\s*pre-wrap/);

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="btn-demo-toggle"/);
  assert.doesNotMatch(
    indexHtml,
    /id="btn-demo-toggle"\s+class="[^"]*\bhidden\b/,
    'Demo Mode toggle button must remain visible in toolbar even when a live board is loaded'
  );
  assert.doesNotMatch(
    appJs,
    /toggle\(['"]hidden['"],\s*hasLiveSwarm\)/,
    'syncDemoButtonState must not hide Demo Mode when a live swarm is active'
  );
  assert.match(appJs, /🎭 Demo Mode/);

  const html = buildBoardHtml();
  assert.doesNotMatch(html, /<link[^>]+href=["']\/styles\.css["']/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']\/app\.js["']/i);
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(inlineScripts[0][1]));
});

test('non-flickering Approve Recommended: planner/error step keys, SYSTEM_MESSAGE wakeup, and optimistic locallyDismissedKeys', async () => {
  const { buildFullState, summarizeTranscriptSteps } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const nowMs = Date.parse('2026-11-10T19:40:00Z');
  const coordConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const decisionStep = {
    step_index: 6499,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-10T19:21:00Z',
    tool_calls: [],
    content: [
      '[NEEDS_DECISION] #285 — Grant WIF TokenCreator & principal bindings',
      'Summary: Merging PR #286 triggered deploy_test.yml, which hit 403 Permission denied.',
      'Options:',
      '- A) Authorize adding WIF bindings on deployer service account',
      '- B) Leave IAM unchanged and file a follow-up human ticket',
      'Recommendation: Option A — mirrors sibling WIF bindings so PR #291 auto-deploys.',
    ].join('\n'),
  };

  // 1. Before approval: banner surfaces with stable planner-step key
  const trBefore = summarizeTranscriptSteps([decisionStep], nowMs);
  assert.equal(trBefore.runState, 'waiting');
  assert.equal(trBefore.lastPlannerStepIdx, 6499);
  assert.equal(trBefore.lastErrorStepIdx, -1);

  const snapBefore = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: coordConvId,
          role: 'coordinator',
          killed: false,
          tr: trBefore,
        },
      },
    }),
    { nowMs }
  );
  assert.ok(snapBefore.escalation, 'Expected NEEDS_DECISION banner before approval');
  const dismissedKey = snapBefore.escalation.key;
  assert.equal(dismissedKey, `${coordConvId}:planner:6499`);

  // 2. SidecarApp.sendMessage / agentapi appends SYSTEM_MESSAGE step 6500 before step 6501 PLANNER_RESPONSE arrives
  const wakeupMsgStep = {
    step_index: 6500,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    created_at: '2026-11-10T19:35:18Z',
    content:
      '<SYSTEM_MESSAGE>[Message] sender=system content=[Operator UI · #285] Option A: Authorize adding WIF bindings</SYSTEM_MESSAGE>',
  };
  const trDuringWakeup = summarizeTranscriptSteps([decisionStep, wakeupMsgStep], nowMs);
  assert.equal(
    trDuringWakeup.runState,
    'working',
    'Post-turn SYSTEM_MESSAGE operator directive must flip coordinator state to working immediately'
  );

  // SYSTEM_MESSAGE also clears an unrecovered ERROR_MESSAGE turn and records lastErrorStepIdx before recovery
  const errStep = {
    step_index: 7004,
    type: 'ERROR_MESSAGE',
    status: 'ERROR',
    error: 'API error: UNAVAILABLE (code 503): No capacity available',
  };
  const trErr = summarizeTranscriptSteps([decisionStep, errStep], nowMs);
  assert.equal(trErr.runState, 'error');
  assert.equal(trErr.lastErrorStepIdx, 7004);
  const snapErr = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        coordinator: {
          conversation_id: coordConvId,
          role: 'coordinator',
          killed: false,
          tr: trErr,
        },
      },
    }),
    { nowMs }
  );
  assert.equal(snapErr.escalation?.key, `${coordConvId}:err:coordinator:7004`);

  const trErrRecovered = summarizeTranscriptSteps(
    [decisionStep, errStep, { ...wakeupMsgStep, step_index: 7005 }],
    nowMs
  );
  assert.equal(trErrRecovered.runState, 'working');
  assert.equal(trErrRecovered.errorReason, '');

  // 3. Even if an EPHEMERAL_MESSAGE bumps totalSteps without flipping runState, dismissedKey stays pinned to planner step 6499
  const ephemeralStep = {
    step_index: 6500,
    type: 'EPHEMERAL_MESSAGE',
    status: 'DONE',
    created_at: '2026-11-10T19:35:18Z',
    content: '',
  };
  const trWithEphemeral = summarizeTranscriptSteps([decisionStep, ephemeralStep], nowMs);
  const snapAfterDismiss = buildFullState(
    {},
    {
      ...makeFixture({
        nowMs,
        members: {
          coordinator: {
            conversation_id: coordConvId,
            role: 'coordinator',
            killed: false,
            tr: trWithEphemeral,
          },
        },
      }),
      dismissedEscalations: { [dismissedKey]: true },
    },
    { nowMs }
  );
  assert.equal(
    snapAfterDismiss.escalation,
    null,
    'Dismissed planner-step escalation must never reappear when non-planner steps increment totalSteps'
  );

  // 4. Frontend locallyDismissedKeys guard in app.js clears banner only after request succeeds
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /locallyDismissedKeys:\s*new Set\(\)/);
  assert.match(appJs, /if \(ok\) clearEscalationAfterSuccess\(\)/);
});

test('single-pass linkifyRepoRefs avoids nested PR/issue anchor corruption and stripSimpleMd cleans file:// links', async () => {
  const { parseEscalationContent } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const parsed = parseEscalationContent(
    [
      '[NEEDS_DECISION] #95 — Config schema migration',
      'Summary: Check [schema.yaml](file:///workspace/widget-api/src/schema.yaml) before merging.',
      'Options:',
      '- A) Update [schema.yaml](file:///workspace/widget-api/src/schema.yaml) in place',
      '- B) Add v2 file alongside [legacy.yaml](file:///workspace/widget-api/src/legacy.yaml)',
      'Recommendation: Option A — keeps [schema.yaml](file:///workspace/widget-api/src/schema.yaml) canonical.',
    ].join('\n')
  );
  assert.match(parsed.summary, /`schema\.yaml`/);
  assert.doesNotMatch(parsed.summary, /file:\/\//);
  assert.match(parsed.options[0].label, /`schema\.yaml`/);
  assert.doesNotMatch(parsed.options[0].label, /file:\/\//);
  assert.match(parsed.recommendation, /`schema\.yaml`/);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const fnMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(fnMatch, 'Expected linkifyRepoRefs in app.js');
  const linkify = new Function(
    'safeHref',
    'currentWebBaseUrl',
    'esc',
    `${fnMatch[0]}; return linkifyRepoRefs;`
  )(
    (u) => (/^https?:\/\//i.test(String(u || '')) ? u : '#'),
    () => 'https://github.com/acme-org/widget-api',
    (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
  );
  const rendered = linkify(
    'Merging PR #286 triggered deploy_test.yml for #285 before PR #291 merges.'
  );
  assert.equal(
    (rendered.match(/<a\b/g) || []).length,
    3,
    'Expected exactly 3 clean <a> tags (PR #286, #285, PR #291)'
  );
  assert.ok(
    !rendered.includes('Pull Request <a '),
    'Must never re-linkify #286 inside PR #286 data-tip attributes'
  );
});

test('merged sub-PR ground truth (MERGED:, &, multi-tag clauses, and mergedPrs poll) and strict Gate 5 settleActive countdown', async () => {
  const { buildFullState, executeOperatorAction, extractMergedPrNumbers } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const seq515 =
    '@coordinator [#210] [#247] MERGED PR #279 (head 40cda65b) and MERGED PR #283 (head c8fa4b07). PR #279 closes #210 and #247; PR #283 leaves #56 open.';
  const seq516 =
    '1. MERGED: PR #283 (c8fa4b0, leaves #56 open) & PR #279 (40cda65, closes #210 & #247).';

  assert.deepEqual(extractMergedPrNumbers(seq515), [279, 283]);
  assert.deepEqual(extractMergedPrNumbers(seq516), [283, 279]);

  const nowMs = Date.parse('2026-11-10T17:15:00Z');

  // 1. Multi-tag board clause naming PR #283 moves open Part-of issue #56 to Gate 6
  const snapFromBoard = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        'dev-56': { conversation_id: '11111111-2222-3333-4444-555555555555', killed: true },
        'pr-mgr': { conversation_id: '22222222-2222-2222-2222-222222222222', killed: false },
      },
      boardMsgs: [
        {
          seq: 421,
          time: '2026-11-10 00:02:09',
          agent: 'dev-56',
          kind: 'post',
          text: '@coordinator [#56] DRAFT_PR_OPEN PR #283 (head c8fa4b0). Part of #56.',
        },
        {
          seq: 424,
          time: '2026-11-10 00:08:02',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#56] TAKEOVER PR #283 (head c8fa4b0), "Part of #56".',
        },
        {
          seq: 515,
          time: '2026-11-10 17:03:20',
          agent: 'pr-mgr',
          kind: 'post',
          text: seq515,
        },
      ],
      prs: [],
      issues: {
        56: { number: 56, title: 'Baseline manifest rollout', state: 'OPEN', labels: ['area:core'] },
      },
    }),
    { nowMs }
  );
  assert.equal(
    snapFromBoard.tickets.find((t) => t.issue === 56)?.gate,
    6,
    'PR #283 merged in multi-tag clause must move open #56 to Gate 6'
  );

  // 2. GitHub mergedPrs ground truth moves open #56 to Gate 6 even without a board MERGED message
  const snapFromGhMerged = buildFullState(
    {},
    {
      ...makeFixture({
        nowMs,
        members: {
          'dev-56': { conversation_id: '11111111-2222-3333-4444-555555555555', killed: true },
        },
        boardMsgs: [
          {
            seq: 424,
            time: '2026-11-10 00:08:02',
            agent: 'coordinator',
            kind: 'post',
            text: '@pr-mgr [#56] TAKEOVER PR #283 (head c8fa4b0), "Part of #56".',
          },
        ],
        prs: [],
        issues: {
          56: { number: 56, title: 'Baseline manifest rollout', state: 'OPEN', labels: [] },
        },
      }),
      mergedPrs: {
        283: { number: 283, mergedAt: '2026-11-10T17:02:48Z' },
      },
    },
    { nowMs }
  );
  const t56Merged = snapFromGhMerged.tickets.find((t) => t.issue === 56);
  assert.equal(t56Merged?.gate, 6);
  assert.equal(t56Merged?.mergedAtMs, Date.parse('2026-11-10T17:02:48Z'));

  // 3. Verify live refreshMergedPrs CLI polling via a stub gh binary on a temp repo
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-mergedprs-'));
  try {
    const repoDir = path.join(tmpDir, 'repo');
    const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n',
      'utf8'
    );
    const stubGh = path.join(tmpDir, 'stub-gh');
    fs.writeFileSync(
      stubGh,
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == "api" && "$*" == *"/pulls?state=closed"* ]]; then',
        '  echo \'[{"number":283,"merged_at":"2026-11-10T17:02:48Z","title":"feat: part of #56","head":{"ref":"feat/56-p1"}}]\'',
        '  exit 0',
        'fi',
        'if [[ "$1" == "pr" && "$2" == "list" && "$*" == *"--state merged"* ]]; then',
        '  echo \'[{"number":283,"mergedAt":"2026-11-10T17:02:48Z","title":"feat: part of #56","headRefName":"feat/56-p1"}]\'',
        '  exit 0',
        'fi',
        'echo "[]"',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'),
      JSON.stringify({ gh_cli: stubGh }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(runtimeDir, 'transitions.jsonl'),
      JSON.stringify({
        seq: 1,
        ts: '2026-11-10T16:50:00Z',
        issue: 56,
        pr: 283,
        event: 'TAKEOVER',
        agent: 'coordinator',
      }) + '\n',
      'utf8'
    );
    await executeOperatorAction({
      action: 'refresh',
      workspaceUri: `file://${repoDir}`,
    });
    const liveSnap = buildFullState({ explicitRepoDir: repoDir }, null, { nowMs });
    assert.equal(
      liveSnap.tickets.find((t) => t.issue === 56)?.gate,
      6,
      'refreshMergedPrs must populate mergedPrs cache from <gh_cli> pr list --state merged'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Gate 5 settleActive is false on unloaded stubs and while pending_checks > 0, true only when green & <5m
  const liveNowMs = Date.now();
  const recentIso = new Date(liveNowMs - 45 * 1000).toISOString();
  const settleSnap = buildFullState(
    {},
    makeFixture({
      nowMs: liveNowMs,
      boardMsgs: [
        {
          seq: 10,
          time: '2026-11-10 17:40:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#401] TAKEOVER PR #901 (Closes #401).',
        },
      ],
      prs: [
        {
          number: 902,
          title: 'feat: #402 pending CI',
          head_branch: 'feat/402-pending',
          head_oid: 'aaa1111',
          is_draft: false,
          closing_issues: [402],
          passing_checks_count: 9,
          pending_checks: ['unit-tests'],
          failing_checks: [],
          latest_signal_utc: recentIso,
        },
        {
          number: 903,
          title: 'feat: #403 green CI settling',
          head_branch: 'feat/403-green',
          head_oid: 'bbb2222',
          is_draft: false,
          closing_issues: [403],
          passing_checks_count: 11,
          pending_checks: [],
          failing_checks: [],
          latest_signal_utc: recentIso,
        },
      ],
      issues: {
        401: { number: 401, title: 'Unloaded stub PR', state: 'OPEN', labels: [] },
        402: { number: 402, title: 'Pending CI PR', state: 'OPEN', labels: [] },
        403: { number: 403, title: 'Green settling PR', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs: liveNowMs }
  );

  const t401 = settleSnap.tickets.find((t) => t.issue === 401);
  const t402 = settleSnap.tickets.find((t) => t.issue === 402);
  const t403 = settleSnap.tickets.find((t) => t.issue === 403);

  assert.equal(t401?.gate, 5);
  assert.equal(t401?.pr?.isStub, true);
  assert.equal(t401?.pr?.settleActive, false, 'Unloaded PR stub must never start client countdown');

  assert.equal(t402?.gate, 5);
  assert.equal(t402?.pr?.isStub, false);
  assert.equal(t402?.pr?.settleActive, false, 'Pending CI checks must keep settleActive=false');

  assert.equal(t403?.gate, 5);
  assert.equal(t403?.pr?.isStub, false);
  assert.equal(t403?.pr?.settleActive, true, '0 pending/failing checks with <5m elapsed must set settleActive=true');
  assert.ok(t403.pr.settleRemaining > 200 && t403.pr.settleRemaining <= 260);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /t\.pr\.settleActive\s*&&\s*t\.pr\.settleRemaining\s*>\s*0/);
});

test('Scorecard surfaces ci_failures.jsonl flywheel and dispatches distill_ci_failure + file_ci_issue actions', async () => {
  const { readCiFailures, computeScorecard, executeOperatorAction, buildBoardHtml } = await import(
    '../sidecars/board/main.mjs'
  );
  assert.equal(typeof readCiFailures, 'function');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-ci-flywheel-'));
  try {
    const runtimeDir = path.join(tmpDir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const rows = [
      {
        id: '72:2222222:unit-suite',
        recorded_at: '2026-11-11T01:00:00Z',
        repo_slug: 'acme-org/widget-api',
        pr: 72,
        issue: 12,
        area: 'area:worker',
        check_name: 'Unit Suite',
        signature: 'test:tests/test_flaky.py::test_timeout',
        occurrences: 2,
        category: 'UNRELATED_REPO_BUG',
        recommended_action: 'FILE_ISSUE',
        log_snippet: 'FAILED tests/test_flaky.py::test_timeout',
        resolved: false,
      },
      {
        id: '73:3333333:secret-hygiene',
        recorded_at: '2026-11-11T02:00:00Z',
        repo_slug: 'acme-org/widget-api',
        pr: 73,
        issue: 13,
        area: 'area:auth',
        check_name: 'Secret & Settings Hygiene',
        signature: 'secret-scan:gitleaks',
        occurrences: 1,
        category: 'LOCAL_CI_GAP',
        recommended_action: 'ADD_GATE_OR_PITFALL',
        log_snippet: 'gitleaks: leaks found: 1',
        resolved: false,
      },
    ];
    fs.writeFileSync(
      path.join(runtimeDir, 'ci_failures.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    const parsed = readCiFailures(tmpDir, 'acme-org/widget-api');
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].pr, 73, 'newest CI failure should sort first');

    const sc = computeScorecard([], {
      repoSlug: 'acme-org/widget-api',
      ciFailures: parsed,
    });
    assert.equal(sc.ciFailures.length, 2);
    assert.equal(sc.kpis.unresolvedCiFailures, 2);

    const ciActionSnap = {
      swarm: { id: '11111111-1111-1111-1111-111111111111', mode: 'swarm' },
      repo: { repoRoot: tmpDir, repoSlug: 'acme-org/widget-api', ghCli: 'gh' },
      tickets: [],
      daemons: [],
      workers: [],
    };
    const sent = [];
    const rDistill = await executeOperatorAction(
      {
        action: 'distill_ci_failure',
        id: '73:3333333:secret-hygiene',
        pr: 73,
        issue: 13,
        area: 'area:auth',
        category: 'LOCAL_CI_GAP',
        signature: 'secret-scan:gitleaks',
        workspaceUri: `file://${tmpDir}`,
      },
      {
        snap: ciActionSnap,
        fallbackConvId: '11111111-1111-1111-1111-111111111111',
        sendToConversation: (convId, msg) => sent.push({ convId, msg }),
      }
    );
    assert.equal(rDistill.ok, true);
    assert.match(sent[0].msg, /ci-failures --mark-resolved/);

    const rIssue = await executeOperatorAction(
      {
        action: 'file_ci_issue',
        id: '72:2222222:unit-suite',
        pr: 72,
        issue: 12,
        checkName: 'Unit Suite',
        signature: 'test:tests/test_flaky.py::test_timeout',
        occurrences: 2,
        summary: 'FAILED tests/test_flaky.py::test_timeout',
        workspaceUri: `file://${tmpDir}`,
      },
      {
        snap: ciActionSnap,
        fallbackConvId: '11111111-1111-1111-1111-111111111111',
        sendToConversation: (convId, msg) => sent.push({ convId, msg }),
      }
    );
    assert.equal(rIssue.ok, true);
    assert.match(sent[1].msg, /issue create/);
    assert.match(sent[1].msg, /--resolution-kind issue/);

    const html = buildBoardHtml();
    assert.match(html, /data-distill-ci-failure/);
    assert.match(html, /data-file-ci-issue/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gate 5 Human Review Queue is collapsible, defaults collapsed, and keeps Copy Review Digest accessible', () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /reviewQueueExpanded:\s*false/);

  const fnMatch = /function renderReviewQueueBar\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(fnMatch, 'Expected renderReviewQueueBar in app.js');

  function makeFakeBar() {
    const listeners = new Map();
    const classSet = new Set(['review-queue-bar', 'hidden']);
    const el = {
      innerHTML: '',
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => {
          const shouldAdd = force === undefined ? !classSet.has(c) : Boolean(force);
          if (shouldAdd) classSet.add(c);
          else classSet.delete(c);
        },
        contains: (c) => classSet.has(c),
      },
      querySelectorAll(sel) {
        if (sel === '[data-toggle-review-queue]') {
          const count = (el.innerHTML.match(/data-toggle-review-queue=/g) || []).length;
          return Array.from({ length: count }, (_, idx) => ({
            addEventListener(ev, cb) {
              listeners.set(`toggle:${idx}:${ev}`, cb);
            },
          }));
        }
        return [];
      },
    };
    return { el, listeners };
  }

  const { el: bar, listeners } = makeFakeBar();
  const uiState = {
    activeView: 'pipeline',
    reviewQueueExpanded: false,
    lastData: {
      reviewDigestMarkdown: '- [ ] PR #302',
      reviewQueue: [
        {
          issue: 301,
          prNumber: 302,
          title: 'VertexFactCheckClient: retry transient responses',
          tier: 'READY_LEAF',
          tierLabel: '1 · Ready Leaf (Drain First)',
          url: 'https://github.com/acme-org/widget-api/pull/302',
          ciSettled5m: true,
          settleRemaining: 0,
        },
        {
          issue: 292,
          prNumber: 295,
          title: 'cursor-cli: cursor-agent on child PATH',
          tier: 'REVIEW_LEAF',
          tierLabel: '2 · Disjoint Leaf (Fast Unblocker)',
          url: 'https://github.com/acme-org/widget-api/pull/295',
          ciSettled5m: true,
          settleRemaining: 0,
        },
        {
          issue: 340,
          prNumber: 351,
          title: 'local_gate.sh and pre-push checks',
          tier: 'SHARED_CONTRACT',
          tierLabel: '3 · Shared Contract (Drain Last)',
          url: 'https://github.com/acme-org/widget-api/pull/351',
          ciSettled5m: false,
          settleRemaining: 125,
        },
      ],
    },
  };

  const doc = {
    getElementById(id) {
      if (id === 'review-queue-bar') return bar;
      if (id === 'btn-copy-review-digest') return { addEventListener() {} };
      return null;
    },
  };

  const renderFn = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'formatClock',
    'openDrawer',
    'copyTextToClipboard',
    'showToast',
    'syncTooltipAtPointer',
    `${TICKET_LABEL_HELPERS_SRC}; ${fnMatch[0]}; return renderReviewQueueBar;`
  )(
    doc,
    uiState,
    (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    (t, b) => `data-tip-title="${t}" data-tip="${b}"`,
    (u) => u || '#',
    (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
    () => {},
    async () => true,
    () => {},
    () => {}
  );

  // 1. Default collapsed render: header + Copy Review Digest visible, item rows hidden
  renderFn();
  assert.equal(bar.classList.contains('hidden'), false);
  assert.equal(bar.classList.contains('is-collapsed'), true);
  assert.match(bar.innerHTML, /Gate 5 Human Review Queue \(3\)/);
  assert.match(bar.innerHTML, /aria-expanded="false"/);
  assert.match(bar.innerHTML, /id="btn-copy-review-digest"/);
  assert.doesNotMatch(bar.innerHTML, /class="review-queue-items"/);
  assert.doesNotMatch(bar.innerHTML, /data-rq-issue="301"/);

  // 2. Click toggle -> expands all 3 PR rows
  const toggleHandler = listeners.get('toggle:0:click');
  assert.equal(typeof toggleHandler, 'function', 'Expected click handler on [data-toggle-review-queue]');
  toggleHandler();
  assert.equal(uiState.reviewQueueExpanded, true);
  assert.equal(bar.classList.contains('is-collapsed'), false);
  assert.match(bar.innerHTML, /aria-expanded="true"/);
  assert.match(bar.innerHTML, /class="review-queue-items"/);
  assert.match(bar.innerHTML, /data-rq-issue="301"/);
  assert.match(bar.innerHTML, /PR #302 ↗/);
  assert.match(bar.innerHTML, /2:05/);

  // 3. Click toggle again -> collapses cleanly
  listeners.get('toggle:0:click')();
  assert.equal(uiState.reviewQueueExpanded, false);
  assert.equal(bar.classList.contains('is-collapsed'), true);
  assert.doesNotMatch(bar.innerHTML, /class="review-queue-items"/);
});

test('light and dark theme contrast: adaptive --tone-* tokens, readable .escape-comment surface, and zero pastel inline hex text', () => {
  const stylesCss = fs.readFileSync(
    path.join(REPO_ROOT, 'sidecars', 'board', 'styles.css'),
    'utf8'
  );
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');

  for (const token of [
    '--tone-green',
    '--tone-amber',
    '--tone-red',
    '--tone-sky',
    '--tone-violet',
  ]) {
    assert.match(
      stylesCss,
      new RegExp(`${token}:\\s*color-mix\\(in srgb,[^;]+var\\(--foreground`),
      `Expected ${token} to mix with var(--foreground) for automatic light/dark contrast`
    );
  }

  const escapeCommentBlock = /\.escape-comment\s*\{[\s\S]*?\}/.exec(stylesCss);
  assert.ok(escapeCommentBlock, 'Expected .escape-comment rule in styles.css');
  assert.doesNotMatch(
    escapeCommentBlock[0],
    /rgba\(\s*15\s*,\s*23\s*,\s*42/,
    '.escape-comment must not hardcode a dark-slate background that becomes unreadable in light mode'
  );
  assert.match(escapeCommentBlock[0], /var\(--secondary/);
  assert.match(escapeCommentBlock[0], /color:\s*var\(--foreground/);
  assert.match(stylesCss, /\.escape-card\.distilled\s+\.escape-comment/);
  assert.match(stylesCss, /\.pill-violet\s*\{/);

  assert.doesNotMatch(
    stylesCss,
    /color:\s*#(?:34d399|fbbf24|f87171|7dd3fc|38bdf8)\b/i,
    'styles.css must use adaptive var(--tone-*) instead of hardcoded dark-only pastel text hexes'
  );
  assert.doesNotMatch(
    appJs,
    /#(?:34d399|fbbf24|f87171|7dd3fc|38bdf8)\b/i,
    'app.js must use adaptive var(--tone-*) instead of hardcoded dark-only pastel inline hexes'
  );
});

test('Board history keeps active time apart from human review wait, and Scorecard gate times come from the records', async () => {
  const { LedgerStore, computeScorecard } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-active-cycle-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const store = new LedgerStore({ ledgerPath });
    const repoSlug = 'acme-org/widget-api';
    const t0 = Date.parse('2026-11-11T00:00:00Z');

    // 1. Ticket #301 spends 10m in Gate 4, 5m in active Gate 5 BOT_SETTLE_5M, 12 HOURS (720m) in WAITING_HUMAN_REVIEW, and 1m in READY_TO_MERGE before Gate 6 merge
    store.recordSnapshot({
      repoSlug,
      nowMs: t0,
      tickets: [{ issue: 301, title: 'Retry transient responses', gate: 4, subPhase: 'ADV_REVIEW' }],
    });
    // +10m -> enters Gate 5 active bot settle
    const tEnterG5 = t0 + 10 * 60_000;
    store.recordSnapshot({
      repoSlug,
      nowMs: tEnterG5,
      tickets: [{ issue: 301, title: 'Retry transient responses', gate: 5, subPhase: 'BOT_SETTLE_5M' }],
    });
    // +5m -> bot settle finishes, enters WAITING_HUMAN_REVIEW
    const tSettled = tEnterG5 + 5 * 60_000;
    store.recordSnapshot({
      repoSlug,
      nowMs: tSettled,
      tickets: [
        { issue: 301, title: 'Retry transient responses', gate: 5, subPhase: 'WAITING_HUMAN_REVIEW' },
      ],
    });
    // Duplicate poll 6 hours into overnight wait must not append extra ledger lines
    const rMidWait = store.recordSnapshot({
      repoSlug,
      nowMs: tSettled + 360 * 60_000,
      tickets: [
        { issue: 301, title: 'Retry transient responses', gate: 5, subPhase: 'WAITING_HUMAN_REVIEW' },
      ],
    });
    assert.equal(rMidWait.appended, 0, 'Steady-state WAITING_HUMAN_REVIEW polls must not bloat ledger.jsonl');

    // +720m (12h) -> human approves, flips to READY_TO_MERGE
    const tApproved = tSettled + 720 * 60_000;
    store.recordSnapshot({
      repoSlug,
      nowMs: tApproved,
      tickets: [{ issue: 301, title: 'Retry transient responses', gate: 5, subPhase: 'READY_TO_MERGE' }],
    });
    // +1m -> @pr-mgr merges into Gate 6
    const tMerged = tApproved + 1 * 60_000;
    store.recordSnapshot({
      repoSlug,
      nowMs: tMerged,
      tickets: [{ issue: 301, title: 'Retry transient responses', gate: 6, merged: true }],
    });

    // 1. The history row keeps active time apart from the wait for a person.
    const liveRecords = store.getTicketRecords({ repoSlug });
    const row = liveRecords[0];
    const active = (g) => row.activeGateDurationsMs[g] ?? row.activeGateDurationsMs[String(g)];
    assert.equal(active(4), 10 * 60_000);
    assert.equal(active(5), 6 * 60_000, 'Gate 5 active time is 5m settle + 1m merge');
    assert.equal(row.humanWaitMs, 720 * 60_000);

    // 2. The Scorecard does not read those figures: they depend on when the board was
    // running. With no transition records there is nothing to measure.
    const scNoRecords = computeScorecard(liveRecords, { repoSlug, settleSeconds: 300 });
    for (const g of scNoRecords.gateCycleTimes) {
      assert.deepEqual([g.medianMinutes, g.p90Minutes, g.sampleCount], [0, 0, 0], `gate ${g.gate}`);
      assert.ok(!('avgMinutes' in g));
    }
    assert.deepEqual(scNoRecords.kpis.workingMinutes, { median: 0, p90: 0, n: 0 });
    assert.deepEqual(scNoRecords.kpis.humanWaitMinutes, { median: 0, p90: 0, n: 0 });
    for (const gone of ['avgCycleMinutes', 'avgHumanWaitMinutes', 'avgWorkerSteps']) {
      assert.ok(!(gone in scNoRecords.kpis), `${gone} must be gone`);
    }

    // 3. The same story told by the transition records: 10m of review work, then a
    // hand-over to a person who merges 12 hours later.
    const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
    const transitions = [
      { seq: 1, ts: iso(t0), issue: 301, event: 'DRAFT_PR_OPEN' },
      { seq: 2, ts: iso(t0 + 8 * 60_000), issue: 301, event: 'ADV_REVIEW_CLEAN' },
      { seq: 3, ts: iso(tEnterG5), issue: 301, event: 'TAKEOVER' },
      { seq: 4, ts: iso(tMerged), issue: 301, event: 'MERGED' },
    ];
    const scLive = computeScorecard(liveRecords, { repoSlug, settleSeconds: 300, transitions });
    const g4Live = scLive.gateCycleTimes.find((g) => g.gate === 4);
    const g5Live = scLive.gateCycleTimes.find((g) => g.gate === 5);
    assert.deepEqual([g4Live.medianMinutes, g4Live.p90Minutes, g4Live.sampleCount], [10, 10, 1]);
    assert.equal(g5Live.kind, 'human');
    assert.equal(g5Live.medianMinutes, 726, 'Gate 5 is the wait for a person: hand-over to merge');
    assert.deepEqual(scLive.kpis.workingMinutes, { median: 10, p90: 10, n: 1 });
    assert.deepEqual(scLive.kpis.pausedOrOfflineMinutes, { median: 0, p90: 0, n: 1 });
    assert.deepEqual(scLive.kpis.humanWaitMinutes, { median: 726, p90: 726, n: 1 });

    // 4. An older history row that bundled 750m of waiting into Gate 5 is not read either.
    const legacyRow = {
      key: `${repoSlug}#299`,
      repoSlug,
      issue: 299,
      gate: 6,
      merged: true,
      gateDurationsMs: {
        1: 8 * 60_000,
        2: 14 * 60_000,
        3: 13 * 60_000,
        4: 35 * 60_000,
        5: 750 * 60_000,
      },
      updatedAtMs: t0,
    };
    const scLegacy = computeScorecard([legacyRow], { repoSlug, settleSeconds: 300 });
    assert.equal(scLegacy.gateCycleTimes.find((g) => g.gate === 5).sampleCount, 0);
    assert.deepEqual(scLegacy.kpis.workingMinutes, { median: 0, p90: 0, n: 0 });
    assert.deepEqual(scLegacy.kpis.humanWaitMinutes, { median: 0, p90: 0, n: 0 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scorecard flywheel panels (ciFailures, humanEscapes, pitfalls) are collapsible and default collapsed', () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /scorePanelsExpanded:\s*\{/);

  const fnMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(fnMatch, 'Expected renderScorecard in app.js');

  const listeners = new Map();
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      if (sel === '[data-toggle-score-panel]') {
        const matches = [
          ...root.innerHTML.matchAll(/data-toggle-score-panel="([^"]+)"/g),
        ];
        return matches.map((m, idx) => ({
          getAttribute: (attr) => (attr === 'data-toggle-score-panel' ? m[1] : null),
          addEventListener: (ev, cb) => listeners.set(`${m[1]}:${idx}:${ev}`, cb),
        }));
      }
      return [];
    },
  };

  const uiState = {
    activeView: 'scorecard',
    scorecardWindow: 'all',
    scorePanelsExpanded: {
      ciFailures: false,
      humanEscapes: false,
      pitfalls: false,
    },
    lastScorecard: {
      repoSlug: 'acme-org/widget-api',
      window: 'all',
      totalTrackedAllTime: 10,
      kpis: {
        trackedTickets: 10,
        mergedTickets: 8,
        cleanPassRatePct: 80,
        bounceRatePct: 20,
        humanEscapeRatePct: 0,
        workingMinutes: { median: 42, p90: 61, n: 8 },
        pausedOrOfflineMinutes: { median: 0, p90: 240, n: 8 },
        humanWaitMinutes: { median: 180, p90: 600, n: 8 },
        workerSteps: { median: 18, p90: 30, n: 10 },
        totalQuota429s: 0,
      },
      ciFailures: [
        {
          id: '345:111:mypy',
          pr: 345,
          issue: 335,
          area: 'area:global',
          category: 'LOCAL_CI_GAP',
          occurrences: 2,
          check_name: 'Gate 2: Ruff & Mypy Strict',
          signature: 'ci-v2:gate-2-ruff-mypy-strict',
          log_snippet: 'Mypy strict type-check error',
          resolved: true,
          resolution_kind: 'pitfall',
          resolution_ref: 'review-pitfalls.md + #340',
        },
      ],
      humanEscapes: [
        {
          pr: 312,
          issue: 306,
          area: 'area:warehouse',
          title: 'Clone-to-test views',
          devFamily: 'Gemini',
          advFamily: 'Claude',
          distilled: false,
          reviewer_comments: [{ author: 'reviewer1', path: 'src/views.sql', line: 12, body: 'Guard null slot' }],
          fix_files: ['src/views.sql'],
        },
      ],
      pitfallCandidates: [
        {
          key: 'area:execution::INFRA::pr:393',
          area: 'area:execution',
          areaInferred: false,
          origin: 'INFRA',
          count: 2,
          prCount: 2,
          prs: [393, 439],
          issues: [293, 339],
          prFindings: [
            { pr: 393, issues: [293], text: 'The lockfile was not regenerated after the dependency bump', source: 'transition', joinedBy: 'first' },
            { pr: 439, issues: [339], text: 'Lockfile not regenerated after a dependency change', source: 'transition', joinedBy: 'files and words' },
          ],
          sharedFiles: ['pyproject.toml'],
          sharedWords: ['dependency', 'regenerated'],
          findingsAgree: true,
          lintable: true,
          checkKind: 'lockfile',
          checkLabel: 'Lockfile not updated',
          suggestedRule: 'In area:execution: Lockfile not regenerated after a dependency change (seen in PR #393, PR #439).',
        },
      ],
      byModelPairing: [],
      gateCycleTimes: [
        { gate: 2, label: '2. Red Tests & Audit', kind: 'worker', medianMinutes: 8, p90Minutes: 12, sampleCount: 10 },
      ],
      bounceOrigins: [{ origin: 'CODE_BUG', label: 'Logic defect', count: 2, pct: 100 }],
      byModelFamily: [],
      byArea: [],
    },
  };

  const doc = {
    getElementById: (id) => (id === 'scorecard-root' ? root : null),
  };

  const renderFn = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'linkifyRepoRefs',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${fnMatch[0]}; return renderScorecard;`
  )(
    doc,
    uiState,
    (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    (t, b) => `data-tip-title="${t}" data-tip="${b}"`,
    (u) => u || '#',
    () => 'https://github.com/acme-org/widget-api',
    (txt) => txt,
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async () => true,
    () => {}
  );

  // 1. Default collapsed render: headers visible, inner cards hidden
  renderFn();
  assert.match(root.innerHTML, /CI Failure &amp; Flake Flywheel/);
  assert.match(root.innerHTML, /Captured Human Review Escapes/);
  assert.match(root.innerHTML, /Repeat-Pitfall Candidates/);
  assert.doesNotMatch(root.innerHTML, /class="escape-card/);
  assert.doesNotMatch(root.innerHTML, /class="pitfall-card"/);

  // 2. Expand ciFailures only -> escape-card appears while pitfall-card stays collapsed
  const ciToggle = [...listeners.entries()].find(([k]) => k.startsWith('ciFailures:'))?.[1];
  assert.equal(typeof ciToggle, 'function', 'Expected click listener for ciFailures panel');
  ciToggle();
  assert.equal(uiState.scorePanelsExpanded.ciFailures, true);
  assert.equal(uiState.scorePanelsExpanded.pitfalls, false);
  assert.match(root.innerHTML, /Mypy strict type-check error/);
  assert.doesNotMatch(root.innerHTML, /class="pitfall-card"/);

  // 3. Expand pitfalls -> pitfall-card appears
  const pitToggle = [...listeners.entries()].find(([k]) => k.startsWith('pitfalls:'))?.[1];
  assert.equal(typeof pitToggle, 'function', 'Expected click listener for pitfalls panel');
  pitToggle();
  assert.equal(uiState.scorePanelsExpanded.pitfalls, true);
  assert.match(root.innerHTML, /class="pitfall-card"/);
  assert.match(root.innerHTML, /data-graduate-pitfall="0"/);
});

test('Stage timers, baton classification, and 5-bucket sub-phase attribution distinguish verify-gate, idle handoff, and direct @adv-rev wakeups', async () => {
  const { buildFullState } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  // Ticket #410: stalled in Gate 4 for 35m (warn tone), 0 workers working, 0 pending checks -> idle_handoff!
  // Timeline:
  // 10:00Z brief dev-410
  // 10:08Z PLAN_APPROVED
  // 10:18Z RED_TESTS_READY
  // 10:20Z @test-rev-410 woken (2m idle handoff)
  // 10:26Z TESTS_APPROVED (6m reviewer)
  // 10:40Z DRAFT_PR_OPEN #510 (14m total Gate 3, of which 4m = 240s was verify-gate!)
  // 10:45Z @adv-rev-410 woken (5m idle handoff)
  // 10:53Z ADV_CHANGES_NEEDED (8m reviewer)
  // 11:03Z BOUNCE_FIXED by dev-410 pinging @coordinator ONLY (10m total fix, of which 3m = 180s was verify-gate)
  // Now = 11:15Z (12m waiting in idle_handoff with neither dev-410 nor adv-rev-410 working!)
  // Total in Gate 4 since 10:40Z = 35m (2100s) -> stageTone === 'warn'
  const nowMs = Date.parse('2026-11-12T11:15:00Z');
  const fixture = {
    ...makeFixture({
      nowMs,
      members: {
        coordinator: { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'coordinator' },
        'dev-410': { conversation_id: '22222222-2222-2222-2222-222222222222', model: 'claude-sonnet-4-6' },
        'adv-rev-410': { conversation_id: '33333333-3333-3333-3333-333333333333', model: 'gemini-2.5-pro' },
        'dev-411': { conversation_id: '44444444-4444-4444-4444-444444444444', model: 'claude-sonnet-4-6', wake_mode: 'waiting' },
        'adv-rev-411': { conversation_id: '55555555-5555-5555-5555-555555555555', model: 'gemini-2.5-pro', wake_mode: 'working' },
      },
      boardMsgs: [
        { seq: 1, time: '2026-11-12 10:00:00 UTC', agent: 'coordinator', kind: 'brief', issue: 410, text: '[#410] @dev-410 Implement ticket #410' },
        { seq: 2, time: '2026-11-12 10:20:00 UTC', agent: 'coordinator', kind: 'post', issue: 410, text: '[#410] @test-rev-410 Audit red tests' },
        { seq: 3, time: '2026-11-12 10:45:00 UTC', agent: 'coordinator', kind: 'post', issue: 410, text: '[#410] @adv-rev-410 Run Round 1 adversarial audit on PR #510' },
        { seq: 4, time: '2026-11-12 11:03:00 UTC', agent: 'dev-410', kind: 'post', issue: 410, text: '[#410] @coordinator PR_FIXES_PUSHED PR #510 head=bbb2222' },
        // Ticket #411: direct @adv-rev-411 wakeup on BOUNCE_FIXED -> 0 idle handoff!
        { seq: 5, time: '2026-11-12 10:30:00 UTC', agent: 'coordinator', kind: 'brief', issue: 411, text: '[#411] @dev-411 Implement ticket #411' },
        { seq: 6, time: '2026-11-12 10:50:00 UTC', agent: 'dev-411', kind: 'post', issue: 411, text: '[#411] @adv-rev-411 @coordinator PR_FIXES_PUSHED PR #511 head=ccc3333' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-12T10:08:00Z', issue: 410, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-12T10:18:00Z', issue: 410, event: 'RED_TESTS_READY', agent: 'dev-410' },
        { seq: 3, ts: '2026-11-12T10:26:00Z', issue: 410, event: 'TESTS_APPROVED', agent: 'test-rev-410' },
        { seq: 4, ts: '2026-11-12T10:40:00Z', issue: 410, pr: 510, event: 'DRAFT_PR_OPEN', head_oid: 'aaa1111', agent: 'dev-410' },
        { seq: 5, ts: '2026-11-12T10:53:00Z', issue: 410, pr: 510, event: 'ADV_CHANGES_NEEDED', head_oid: 'aaa1111', origin: 'CODE_BUG', agent: 'adv-rev-410' },
        { seq: 6, ts: '2026-11-12T11:03:00Z', issue: 410, pr: 510, event: 'BOUNCE_FIXED', head_oid: 'bbb2222', agent: 'dev-410' },
        { seq: 7, ts: '2026-11-12T10:42:00Z', issue: 411, pr: 511, event: 'DRAFT_PR_OPEN', head_oid: 'ddd0000', agent: 'dev-411' },
        { seq: 8, ts: '2026-11-12T10:46:00Z', issue: 411, pr: 511, event: 'ADV_CHANGES_NEEDED', head_oid: 'ddd0000', origin: 'WEAK_TESTS', agent: 'adv-rev-411' },
        { seq: 9, ts: '2026-11-12T10:50:00Z', issue: 411, pr: 511, event: 'BOUNCE_FIXED', head_oid: 'ccc3333', agent: 'dev-411' },
      ],
      prs: [
        {
          number: 510,
          title: 'feat: frontend table filter (#410)',
          is_draft: true,
          head_branch: 'feat/410-filter',
          head_oid: 'bbb22229999',
          closing_issues: [410],
          changed_files: ['web/frontend/src/Filter.tsx'],
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          adv_review_rounds: 1,
          last_adv_review_oid: 'aaa1111',
          last_adv_review_verdict: 'CHANGES_NEEDED',
          next_action: 'DRAFT_INTERNAL_LOOP',
        },
        {
          number: 511,
          title: 'feat: frontend chart legend (#411)',
          is_draft: true,
          head_branch: 'feat/411-legend',
          head_oid: 'ccc33339999',
          closing_issues: [411],
          changed_files: ['web/frontend/src/Legend.tsx'],
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          adv_review_rounds: 1,
          last_adv_review_oid: 'ddd0000',
          last_adv_review_verdict: 'CHANGES_NEEDED',
          next_action: 'DRAFT_INTERNAL_LOOP',
        },
      ],
      issues: {
        410: { number: 410, title: 'Frontend table filter', state: 'OPEN', labels: ['area:frontend'] },
        411: { number: 411, title: 'Frontend chart legend', state: 'OPEN', labels: ['area:frontend'] },
      },
    }),
    gateReceipts: [
      {
        ts: '2026-11-12T10:39:50Z',
        issue: 410,
        head_oid: 'aaa11119999',
        passed: true,
        duration_seconds: 240,
        changed_files: ['web/frontend/src/Filter.tsx'],
      },
      {
        ts: '2026-11-12T11:02:50Z',
        issue: 410,
        head_oid: 'bbb22229999',
        passed: true,
        duration_seconds: 180,
        changed_files: ['web/frontend/src/Filter.tsx'],
      },
    ],
  };

  const snap = buildFullState({}, fixture, { nowMs });
  const t410 = snap.tickets.find((t) => t.issue === 410);
  const t411 = snap.tickets.find((t) => t.issue === 411);
  assert.ok(t410 && t411);

  assert.equal(t410.gate, 4);
  assert.equal(t410.stageElapsedSec, 35 * 60);
  assert.equal(t410.stageTone, 'warn', 'Gate 4 >= 30m must enter warn stageTone');
  assert.equal(t410.batonBucket, 'idle_handoff');
  assert.equal(t410.batonElapsedSec, 12 * 60);

  // Verify 4-bucket attribution on #410 (idle handoff time is not reported):
  // Raw dev spans: 8m (G1) + 10m (G2 red) + 14m (G3 build) + 10m (G4 fix) = 42m
  // verifyGateMs: 240s + 180s = 420s = 7m -> devMs net = 35m!
  // reviewerMs: 6m (test-rev) + 8m (adv-rev R1) = 14m
  assert.equal(Math.round(t410.subPhaseMs.verifyGateMs / 60000), 7);
  assert.equal(Math.round(t410.subPhaseMs.devMs / 60000), 35);
  assert.equal(Math.round(t410.subPhaseMs.reviewerMs / 60000), 14);
  assert.equal(Math.round(t410.subPhaseMs.ciSettleMs / 60000), 0);
  assert.equal('idleHandoffMs' in t410.subPhaseMs, false);

  // On #411: BOUNCE_FIXED at 10:50Z directly mentioned @adv-rev-411 and adv-rev-411 is working -> reviewer baton, no idleHandoffMs field!
  assert.equal(t411.batonBucket, 'reviewer');
  assert.equal('idleHandoffMs' in t411.subPhaseMs, false);
  assert.ok(t411.subPhaseMs.reviewerMs >= 25 * 60_000);
});

test('Latency Flywheel: computeScorecard detects SCOPED_VERIFY_GATE and MULTI_ROUND_GATE4_CHURN from the records and executeOperatorAction dispatches proposals', async () => {
  const { LedgerStore, computeScorecard, executeOperatorAction } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-latency-flywheel-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const store = new LedgerStore({ ledgerPath });
    const repoSlug = 'acme-org/widget-api';
    const t0 = Date.parse('2026-11-12T12:00:00Z');

    store.recordSnapshot({
      repoSlug,
      nowMs: t0,
      tickets: [
        {
          issue: 451,
          title: 'Update dashboard table sort',
          epic: 'area:frontend',
          gate: 6,
          merged: true,
          advRound: 3,
          bounceOrigins: ['CODE_BUG'],
          changedFiles: ['web/frontend/src/Table.tsx', 'web/frontend/src/Table.test.tsx'],
          subPhaseMs: {
            devMs: 14 * 60_000,
            verifyGateMs: 4.5 * 60_000,
            reviewerMs: 12 * 60_000,
            ciSettleMs: 5 * 60_000,
            idleHandoffMs: 14 * 60_000,
          },
        },
        {
          issue: 452,
          title: 'Add dashboard filter pill',
          epic: 'area:frontend',
          gate: 6,
          merged: true,
          advRound: 3,
          bounceOrigins: ['CODE_BUG'],
          changedFiles: ['web/frontend/src/FilterPill.tsx'],
          subPhaseMs: {
            devMs: 12 * 60_000,
            verifyGateMs: 4.0 * 60_000,
            reviewerMs: 11 * 60_000,
            ciSettleMs: 5 * 60_000,
            idleHandoffMs: 10 * 60_000,
          },
        },
      ],
    });

    const records = store.getTicketRecords({ repoSlug });
    // The history rows above still carry what the board timed with its own clock. The
    // Scorecard does not read it: with no runtime records there is nothing to measure.
    const fromRowsOnly = computeScorecard(records, { repoSlug, settleSeconds: 300 });
    assert.equal(fromRowsOnly.latencySummary.sampleCount, 0);
    assert.ok(!fromRowsOnly.latencyBottlenecks.some((b) => b.kind === 'SCOPED_VERIFY_GATE'));

    // Gate runs of 4.5 and 4 minutes, from the gate receipts, and three adversarial
    // rounds each: two change requests and the clean pass.
    const runtime = scGateRecords({ 451: 4.5, 452: 4 }, { 451: 2, 452: 2 });
    const sc = computeScorecard(records, { repoSlug, settleSeconds: 300, ...runtime });
    assert.ok(sc.latencySummary, 'Expected latencySummary on scorecard');
    assert.equal(sc.latencySummary.sampleCount, 2);
    assert.deepEqual(
      sc.latencySummary.buckets.map((b) => b.key),
      ['dev', 'verify_gate', 'reviewer', 'ci_settle']
    );
    assert.equal(sc.latencySummary.buckets.find((b) => b.key === 'verify_gate').medianMinutes, 4.3);

    const kinds = (sc.latencyBottlenecks || []).map((b) => b.kind);
    assert.ok(kinds.includes('SCOPED_VERIFY_GATE'), `Expected SCOPED_VERIFY_GATE in ${kinds}`);
    assert.ok(!kinds.includes('IDLE_HANDOFF_QUEUE'), 'idle handoff time cannot be measured from the records');
    assert.ok(kinds.includes('MULTI_ROUND_GATE4_CHURN'), `Expected MULTI_ROUND_GATE4_CHURN in ${kinds}`);

    const scopedItem = sc.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE');
    assert.match(scopedItem.prefix, /^web\/frontend/);
    assert.equal(scopedItem.action, 'propose_scoped_gate');
    assert.equal(scopedItem.actioned, false);

    const sent = [];
    const fakeSnap = {
      repo: { repoSlug, repoRoot: tmpDir, ghCli: 'gh' },
      swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
      tickets: [],
      daemons: [],
    };
    const actRes = await executeOperatorAction(
      {
        action: 'propose_scoped_gate',
        key: scopedItem.key,
        prefix: scopedItem.prefix,
        medianMinutes: scopedItem.medianMinutes,
        p90Minutes: scopedItem.p90Minutes,
        sampleCount: scopedItem.sampleCount,
        issues: scopedItem.issues,
      },
      {
        snap: fakeSnap,
        sendToConversation: (convId, msg) => sent.push({ convId, msg }),
      }
    );
    assert.equal(actRes.ok, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg, /coordinator\.json/);
    assert.match(sent[0].msg, /web\/frontend/);
    assert.match(sent[0].msg, /a median of \d+(\.\d)?m per local verify-gate run \(p90 \d+(\.\d)?m, n=\d+\)/);

    const scAfter = computeScorecard(records, {
      repoSlug,
      settleSeconds: 300,
      promotedKeys: [scopedItem.key],
      ...runtime,
    });
    const scopedAfter = scAfter.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE');
    assert.equal(scopedAfter.actioned, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI renders live Kanban stage clock + idle handoff pill, Peek Drawer 5-bucket waterfall, and collapsible Scorecard Stage Latency Flywheel', async () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'styles.css'), 'utf8');

  assert.match(appJs, /latency:\s*false/);
  assert.match(stylesCss, /\.stage-timer-normal\s*\{/);
  assert.match(stylesCss, /\.stage-timer-warn\s*\{/);
  assert.match(stylesCss, /\.stage-timer-alert\s*\{/);
  assert.match(stylesCss, /\.waterfall-track\s*\{/);
  assert.doesNotMatch(
    stylesCss,
    /color:\s*#(?:34d399|fbbf24|f87171|7dd3fc|38bdf8)\b/i,
    'styles.css must keep adaptive --tone-* tokens for Light and Dark modes'
  );

  const fmtMatch = /function formatStageDuration\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const wfMatch = /function renderStageWaterfall\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const cardMatch = /function renderTicketCard\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(fmtMatch && wfMatch && cardMatch && scMatch, 'Expected stage latency render helpers in app.js');

  const sampleTicket = {
    issue: 410,
    title: 'Frontend table filter',
    issueUrl: 'https://github.com/acme-org/widget-api/issues/410',
    epic: 'area:frontend',
    gate: 4,
    stageElapsedSec: 2100,
    stageTone: 'warn',
    batonBucket: 'idle_handoff',
    batonLabel: '⚠ Idle handoff',
    batonElapsedSec: 720,
    subPhase: 'Round 2 · Awaiting Coordinator',
    subPhaseMs: {
      devMs: 35 * 60_000,
      verifyGateMs: 7 * 60_000,
      reviewerMs: 14 * 60_000,
      ciSettleMs: 0,
      idleHandoffMs: 19 * 60_000,
    },
    gateDurationsMin: { 1: 8, 2: 18, 3: 14, 4: 35 },
    humanWaitMinutes: 0,
    fastTrack: false,
    acCount: 3,
    bounceOrigins: ['CODE_BUG'],
    humanEscape: false,
    paused: false,
    pr: {
      number: 510,
      url: 'https://github.com/acme-org/widget-api/pull/510',
      isDraft: true,
      branch: 'feat/410-filter',
      headOid: 'bbb2222',
      passingCount: 3,
      pendingCount: 0,
      failingCount: 0,
      settleRemaining: 300,
    },
    activeWorker: {
      name: 'dev-410',
      conversationId: 'conv-410',
      model: 'claude-sonnet-4-6',
      state: 'waiting',
      steps: 19,
      activity: 'Waiting on swarm board',
      quotaError: false,
    },
    workers: [],
    events: [],
    loopGuard: {
      tripped: false,
      warn: false,
      badge: 'Adv Loop 1/3',
      reason: '',
      testChangesRounds: 0,
      advTotalRounds: 1,
      advFailureStreak: 1,
      advStreakCap: 3,
      bounceCycles: 0,
    },
  };

  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const tipFn = (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`;

  const { renderTicketCard, renderStageWaterfall } = new Function(
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'renderIssueRefLink',
    'renderEpicPill',
    'prChecksBadge',
    'renderReviewLoopBanner',
    'explainWorkerState',
    'explainWorkerRole',
    'explainSubPhase',
    'formatSettleShortLabel',
    'formatClock',
    `${TICKET_LABEL_HELPERS_SRC}; ${fmtMatch[0]}; ${wfMatch[0]}; ${cardMatch[0]}; return { renderTicketCard, renderStageWaterfall };`
  )(
    { lastData: { repo: { settleSeconds: 300 } } },
    escFn,
    tipFn,
    (u) => u || '#',
    ({ issue }) => `#${issue}`,
    (ep) => `<span>${ep}</span>`,
    () => '',
    () => '',
    () => 'waiting',
    () => 'dev',
    (s) => s,
    () => '5m',
    () => '5:00'
  );

  const cardHtml = renderTicketCard(sampleTicket);
  assert.match(cardHtml, /data-stage-clock="410"/);
  assert.match(cardHtml, /stage-timer-warn/);
  assert.match(cardHtml, /35m 00s/);
  assert.match(cardHtml, /Idle handoff · 12m 00s/);

  const wfHtml = renderStageWaterfall(sampleTicket);
  assert.match(wfHtml, /waterfall-track/);
  assert.match(wfHtml, /verify-gate/);
  assert.doesNotMatch(wfHtml, /Idle Handoff/);
  assert.match(wfHtml, /G4:\s*35m/);

  // Test collapsible Scorecard latency panel + 1-click propose_scoped_gate button
  const listeners = new Map();
  const dispatched = [];
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      if (sel === '[data-toggle-score-panel]') {
        return [...root.innerHTML.matchAll(/data-toggle-score-panel="([^"]+)"/g)].map((m, idx) => ({
          getAttribute: (attr) => (attr === 'data-toggle-score-panel' ? m[1] : null),
          addEventListener: (ev, cb) => listeners.set(`toggle:${m[1]}:${idx}:${ev}`, cb),
        }));
      }
      if (sel === '[data-latency-action]') {
        return [...root.innerHTML.matchAll(/data-latency-action="(\d+)"/g)].map((m) => ({
          getAttribute: (attr) => (attr === 'data-latency-action' ? m[1] : null),
          addEventListener: (ev, cb) => listeners.set(`latact:${m[1]}:${ev}`, cb),
        }));
      }
      return [];
    },
  };
  const uiState = {
    activeView: 'scorecard',
    scorecardWindow: 'all',
    scorePanelsExpanded: {
      latency: false,
      ciFailures: false,
      humanEscapes: false,
      pitfalls: false,
    },
    lastScorecard: {
      repoSlug: 'acme-org/widget-api',
      window: 'all',
      totalTrackedAllTime: 6,
      kpis: {
        trackedTickets: 6,
        mergedTickets: 5,
        cleanPassRatePct: 80,
        bounceRatePct: 20,
        humanEscapeRatePct: 0,
        workingMinutes: { median: 44, p90: 70, n: 5 },
        pausedOrOfflineMinutes: { median: 0, p90: 0, n: 5 },
        humanWaitMinutes: { median: 90, p90: 300, n: 5 },
        workerSteps: { median: 16, p90: 22, n: 6 },
        totalQuota429s: 0,
      },
      latencySummary: {
        sampleCount: 6,
        totalMedianMinutes: 44,
        totalP90Minutes: 58,
        buckets: [
          { key: 'dev', label: 'Dev Coding & Tests', medianMinutes: 16, p90Minutes: 24, sampleCount: 6, sharePct: 36 },
          { key: 'verify_gate', label: 'Local verify-gate', medianMinutes: 4.5, p90Minutes: 6, sampleCount: 6, sharePct: 10 },
          { key: 'reviewer', label: 'Test & Adv Review', medianMinutes: 9.5, p90Minutes: 12, sampleCount: 6, sharePct: 22 },
          { key: 'ci_settle', label: 'Remote CI & Settle', medianMinutes: 5.0, p90Minutes: 6, sampleCount: 6, sharePct: 11 },
        ],
      },
      latencyBottlenecks: [
        {
          key: 'latency:scoped_gate:web/frontend',
          kind: 'SCOPED_VERIFY_GATE',
          severity: 'amber',
          prefix: 'web/frontend',
          medianMinutes: 4.5,
          p90Minutes: 5.2,
          sampleCount: 3,
          ticketCount: 3,
          issues: [410, 411],
          title: 'Narrow "web/frontend/" edits: median 4.5m in local verify-gate (p90 5.2m, n=3)',
          recommendation: 'Propose a path-scoped fast delta gate in coordinator.json.',
          action: 'propose_scoped_gate',
          actioned: false,
        },
      ],
      ciFailures: [],
      humanEscapes: [],
      pitfallCandidates: [],
      byModelPairing: [],
      gateCycleTimes: [],
      bounceOrigins: [],
      byModelFamily: [],
      byArea: [],
    },
  };
  const renderScorecardFn = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'linkifyRepoRefs',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${scMatch[0]}; return renderScorecard;`
  )(
    { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
    uiState,
    escFn,
    tipFn,
    (u) => u || '#',
    () => 'https://github.com/acme-org/widget-api',
    (txt) => txt,
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async (payload) => {
      dispatched.push(payload);
      return true;
    },
    () => {}
  );

  // Collapsed by default
  renderScorecardFn();
  assert.match(root.innerHTML, /Stage Latency &amp; Bottleneck Flywheel/);
  assert.doesNotMatch(root.innerHTML, /data-latency-action="0"/);

  // Expand latency panel
  const latToggle = [...listeners.entries()].find(([k]) => k.startsWith('toggle:latency:'))?.[1];
  assert.equal(typeof latToggle, 'function');
  latToggle();
  assert.equal(uiState.scorePanelsExpanded.latency, true);
  assert.match(root.innerHTML, /data-latency-action="0"/);
  assert.match(root.innerHTML, /Propose Scoped Gate/);

  // Click action button -> dispatches propose_scoped_gate
  await listeners.get('latact:0:click')();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].action, 'propose_scoped_gate');
  assert.equal(dispatched[0].prefix, 'web/frontend');
});

test('Production-scale chaos & replay suite: 260+ workers, 1,100+ messages, cold-start GraphQL blackout, tombstones, title preservation, and validateBoardState invariants', async () => {
  const {
    buildFullState,
    validateBoardState,
    LedgerStore,
    readGhMetaCache,
    writeGhMetaCache,
    normalizeRestIssueItem,
    normalizeRestMergedPrItem,
    buildGhRestApiArgs,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  assert.equal(typeof validateBoardState, 'function');
  assert.equal(typeof readGhMetaCache, 'function');
  assert.equal(typeof writeGhMetaCache, 'function');

  // Verify REST normalizers & gh api args
  assert.deepEqual(
    buildGhRestApiArgs('github.com', 'repos/acme-org/widget-api/issues?state=all&per_page=100'),
    ['api', 'repos/acme-org/widget-api/issues?state=all&per_page=100']
  );
  assert.deepEqual(
    buildGhRestApiArgs('ghe.example.com', 'repos/acme-org/widget-api/issues?state=all'),
    ['api', '--hostname', 'ghe.example.com', 'repos/acme-org/widget-api/issues?state=all']
  );
  assert.equal(
    normalizeRestIssueItem({ number: 900, title: 'PR item', pull_request: { url: 'x' } }),
    null,
    'REST issues endpoint items with pull_request field must be excluded from issues map'
  );
  const normIss = normalizeRestIssueItem({
    number: 316,
    title: 'Harden vertex streaming retry backoff',
    state: 'closed',
    closed_at: '2026-11-14T02:55:00Z',
    labels: [{ name: 'area:vertex' }, 'p1'],
    html_url: 'https://github.com/acme-org/widget-api/issues/316',
  });
  assert.deepEqual(normIss, {
    number: 316,
    title: 'Harden vertex streaming retry backoff',
    state: 'CLOSED',
    closedAt: '2026-11-14T02:55:00Z',
    labels: ['area:vertex', 'p1'],
    url: 'https://github.com/acme-org/widget-api/issues/316',
  });
  assert.equal(
    normalizeRestMergedPrItem({ number: 372, title: 'Unmerged closed PR', merged_at: null }),
    null
  );
  const normMp = normalizeRestMergedPrItem({
    number: 372,
    title: 'fix(vertex): harden retry backoff (#316)',
    merged_at: '2026-11-14T02:55:00Z',
    head: { ref: 'fix/316-vertex-retry' },
  });
  assert.deepEqual(normMp, {
    number: 372,
    title: 'fix(vertex): harden retry backoff (#316)',
    mergedAt: '2026-11-14T02:55:00Z',
    headRefName: 'fix/316-vertex-retry',
    author: '',
    isBotPr: false,
  });

  // Scenario A: Cold-start during a total GitHub/GraphQL outage (`issues = {}`, `mergedPrs = {}`, `prs = []`)
  // with 50 archived MERGED transitions (#301..#350 including #316 -> PR #372),
  // 260+ reaped/active workers, 1,100+ board messages including:
  // - Post-merge multi-PR status prose: `PR #370 (#316): wake after 03:01:30Z, never shell sleep`
  // - Pre-PR compound bundle `#461 + #462` with `dev-462` running `verify-gate` and `adv-rev-462` parked
  // - Open compound PR `#488` closing `#465..#470` with `dev-465-470`
  // - PR-numbered reviewers `adv-rev-472-r3` (for PR #472 -> #455) and `adv-rev-476` (epic-only PR #476)
  // - Orphaned Gate 2 ticket `#480` where 100% of attached workers (`dev-480`, `test-rev-480`) are killed
  const nowMs = Date.parse('2026-11-14T05:00:00Z');
  const members = {
    coordinator: {
      conversation_id: '10000000-0000-0000-0000-000000000001',
      role: 'coordinator',
      model: 'claude-opus-4-6',
      killed: false,
    },
    'pr-mgr': {
      conversation_id: '10000000-0000-0000-0000-000000000002',
      role: 'pr-mgr',
      model: 'gemini-2.5-flash',
      killed: false,
    },
  };
  const archivedTransitions = [];
  const boardMsgs = [];
  let seq = 1;

  for (let i = 301; i <= 350; i++) {
    const prNum = i === 316 ? 372 : i + 500;
    for (const prefix of ['dev', 'test-rev', 'adv-rev', 'adv-rev-r2', 'fix']) {
      members[`${prefix}-${i}`] = {
        conversation_id: `00000000-0000-0000-0000-${String(i * 10 + prefix.length).padStart(12, '0')}`,
        role: prefix.startsWith('adv') ? 'adv-rev' : prefix.startsWith('test') ? 'test-rev' : 'dev',
        model: 'gemini-3.1-pro-high',
        killed: true,
      };
    }
    archivedTransitions.push(
      {
        seq: seq++,
        ts: '2026-11-14T01:00:00Z',
        issue: i,
        event: 'PLAN_APPROVED',
        agent: 'coordinator',
      },
      {
        seq: seq++,
        ts: '2026-11-14T01:20:00Z',
        issue: i,
        event: 'TESTS_APPROVED',
        agent: `test-rev-${i}`,
      },
      {
        seq: seq++,
        ts: '2026-11-14T01:45:00Z',
        issue: i,
        pr: prNum,
        event: 'DRAFT_PR_OPEN',
        agent: `dev-${i}`,
      },
      {
        seq: seq++,
        ts: '2026-11-14T02:10:00Z',
        issue: i,
        pr: prNum,
        event: 'TAKEOVER',
        agent: 'coordinator',
      },
      {
        seq: seq++,
        ts: '2026-11-14T02:55:00Z',
        issue: i,
        pr: prNum,
        event: 'MERGED',
        agent: 'pr-mgr',
      }
    );
    for (let m = 0; m < 20; m++) {
      boardMsgs.push({
        seq: seq++,
        time: formatLocalBoardTime('2026-11-14T02:00:00Z'),
        agent: m % 2 === 0 ? `dev-${i}` : 'coordinator',
        kind: 'post',
        text: `[#${i}] Progress update ${m + 1} on PR #${prNum}: AC1 and AC2 verified.`,
      });
    }
  }

  // Post-merge multi-PR status message that previously corrupted #316's linkedPrNum to 370
  // and turned #316's title into "wake after 03:01:30Z, never shell sleep"!
  boardMsgs.push({
    seq: seq++,
    time: formatLocalBoardTime('2026-11-14T03:00:10Z'),
    agent: 'pr-mgr',
    kind: 'post',
    text:
      'Settle queue status: PR #370 (#316: wake after 03:01:30Z, never shell sleep); ' +
      'PR #372 (#316) already squash-merged; PLAN_APPROVED on active wave.',
  });

  // Pre-PR bundle #461 + #462 where dev-462 is running verify-gate and adv-rev-462 is parked
  members['dev-462'] = {
    conversation_id: '20000000-0000-0000-0000-000000000462',
    role: 'dev',
    model: 'gemini-2.5-pro',
    killed: false,
    wake_mode: 'working',
    tr: {
      runState: 'working',
      mtime: nowMs,
      totalSteps: 18,
      lastActivity: 'Running coord_cli.py verify-gate',
      tail: [],
    },
  };
  members['adv-rev-462'] = {
    conversation_id: '20000000-0000-0000-0000-000000009462',
    role: 'adv-rev',
    model: 'claude-opus-4-6',
    killed: false,
    tr: {
      runState: 'waiting',
      mtime: nowMs - 60_000,
      totalSteps: 2,
      lastActivity: 'Waiting on swarm board',
      tail: [],
    },
  };
  boardMsgs.push({
    seq: seq++,
    time: formatLocalBoardTime('2026-11-14T04:10:00Z'),
    agent: 'coordinator',
    kind: 'brief',
    text: '@dev-462 [#461] [#462] Implement cohesive bundle for Closes #461, Closes #462.',
  });

  // PR-numbered workers (`adv-rev-472-r3` for PR #472 -> #455, and `adv-rev-476` for epic-only PR #476)
  members['adv-rev-472-r3'] = {
    conversation_id: '20000000-0000-0000-0000-000000000472',
    role: 'adv-rev',
    model: 'claude-opus-4-6',
    killed: true,
  };
  members['adv-rev-476'] = {
    conversation_id: '20000000-0000-0000-0000-000000000476',
    role: 'adv-rev',
    model: 'claude-opus-4-6',
    killed: true,
  };
  archivedTransitions.push(
    {
      seq: seq++,
      ts: '2026-11-14T03:10:00Z',
      issue: 455,
      pr: 472,
      event: 'MERGED',
      agent: 'pr-mgr',
    },
    {
      seq: seq++,
      ts: '2026-11-14T03:20:00Z',
      issue: 476,
      pr: 476,
      event: 'MERGED',
      agent: 'pr-mgr',
    }
  );
  boardMsgs.push({
    seq: seq++,
    time: formatLocalBoardTime('2026-11-14T03:15:00Z'),
    agent: 'coordinator',
    kind: 'post',
    text: 'PR #472 (Closes #455) and PR #476 (Part of #57) squash-merged cleanly.',
  });

  // Orphaned Gate 2 ticket #480 where 100% of workers are killed and no worktree/PR exists
  members['dev-480'] = {
    conversation_id: '20000000-0000-0000-0000-000000000480',
    role: 'dev',
    model: 'gemini-2.5-pro',
    killed: true,
  };
  members['test-rev-480'] = {
    conversation_id: '20000000-0000-0000-0000-000000009480',
    role: 'test-rev',
    model: 'claude-opus-4-6',
    killed: true,
  };
  const liveTransitions = [
    {
      seq: seq++,
      ts: '2026-11-14T04:12:00Z',
      issue: 462,
      event: 'PLAN_APPROVED',
      agent: 'coordinator',
    },
    {
      seq: seq++,
      ts: '2026-11-14T04:20:00Z',
      issue: 462,
      event: 'TESTS_APPROVED',
      agent: 'test-rev-462',
    },
    {
      seq: seq++,
      ts: '2026-11-14T03:30:00Z',
      issue: 480,
      event: 'PLAN_APPROVED',
      agent: 'coordinator',
    },
    {
      seq: seq++,
      ts: '2026-11-14T03:35:00Z',
      issue: 480,
      event: 'RED_TESTS_READY',
      agent: 'dev-480',
    },
  ];

  assert.ok(Object.keys(members).length >= 255, `Expected 255+ workers, got ${Object.keys(members).length}`);
  assert.ok(boardMsgs.length >= 1000, `Expected 1000+ board messages, got ${boardMsgs.length}`);

  const coldStartSnap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: 'fd8d2f19-d48a-485b-ae30-6a386875ec42',
        isLocalBoard: false,
        title: 'Chaos Replay Swarm',
        members,
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
        trackerIssueNumbers: [57],
      },
      archive: {
        transitions: archivedTransitions,
        boardMsgs: [],
      },
      transitions: liveTransitions,
      boardMsgs,
      prs: [],
      mergedPrs: {},
      issues: {},
      gateQueue: {
        max_parallel_gates: 6,
        entries: [
          {
            seq: 1,
            issue: 462,
            pid: process.pid,
            agent: 'dev-462',
            state: 'running',
            slot: 0,
            max_parallel_gates: 6,
            active_running_gates: 1,
            workers_allocated: 28,
            enqueued_at: '2026-11-14T04:59:45Z',
            started_at: '2026-11-14T04:59:50Z',
          },
        ],
      },
    },
    { nowMs }
  );

  // Assert zero integrity warnings on the full chaos replay
  assert.deepEqual(
    coldStartSnap.integrityWarnings,
    [],
    `Expected zero integrityWarnings, got: ${JSON.stringify(coldStartSnap.integrityWarnings)}`
  );

  // None of the 50 archived MERGED tickets (#301..#350) or #455/#476 may appear in Gates 1-5!
  const activeGateTickets = coldStartSnap.tickets.filter((t) => t.gate >= 1 && t.gate <= 5);
  for (const t of activeGateTickets) {
    assert.ok(
      t.issue < 301 || t.issue > 350,
      `Archived merged ticket #${t.issue} resurrected into Gate ${t.gate}`
    );
    assert.notEqual(t.issue, 455, 'Merged ticket #455 must stay in Gate 6');
    assert.notEqual(t.issue, 472, 'PR #472 must never appear as a phantom issue card');
  }

  // Specifically check #316: must remain in Gate 6 (Merged), linked to PR #372 (NOT overwritten to #370),
  // and its title must NEVER be "wake after 03:01:30Z, never shell sleep"!
  const t316 = coldStartSnap.tickets.find((t) => t.issue === 316);
  assert.ok(t316, 'Expected #316 in tickets');
  assert.equal(t316.gate, 6, '#316 must remain sealed in Gate 6 (Merged)');
  assert.equal(t316.terminal, true);
  assert.equal(t316.pr?.number, 372, '#316 linkedPrNum must stay pinned to typed transition PR #372');
  assert.equal(t316.title, 'Issue #316', '#316 must not adopt colon-split chat prose as its title');

  // Check bundle #461 + #462: running verify-gate, and activeWorker is dev-462 (NOT parked adv-rev-462)
  const t461 = coldStartSnap.tickets.find((t) => t.issue === 461);
  const t462 = coldStartSnap.tickets.find((t) => t.issue === 462);
  assert.equal(t461?.gate, 3);
  assert.equal(t462?.gate, 4);
  assert.equal(t461?.activeWorker?.name, 'dev-462');
  assert.equal(t462?.activeWorker?.name, 'dev-462');
  assert.match(t461?.subPhase || '', /slot 1\/6 · 28w/);

  // Check orphaned Gate 2 ticket #480: all workers killed -> surfaces ⚠ Orphaned (all workers reaped)
  const t480 = coldStartSnap.tickets.find((t) => t.issue === 480);
  assert.equal(t480?.gate, 2);
  assert.equal(t480?.subPhase, '⚠ Orphaned (all workers reaped)');
  assert.equal(t480?.batonLabel, '⚠ Orphaned (all workers reaped)');

  // Scenario B: Warm cache (`gh_meta_cache.json` + `LedgerStore`) -> sudden GraphQL rate limit (`issues = {}`)
  // Real titles from `gh_meta_cache.json` and `LedgerStore` must stay intact and never downgrade to `Issue #<N>`.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-meta-cache-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    const ledgerStore = new LedgerStore(path.join(tmpDir, 'outcomes.jsonl'));

    writeGhMetaCache(tmpDir, {
      issues: {
        316: {
          number: 316,
          title: 'Harden vertex streaming retry backoff',
          state: 'CLOSED',
          closedAt: '2026-11-14T02:55:00Z',
          labels: ['area:vertex'],
          url: 'https://github.com/acme-org/widget-api/issues/316',
        },
        461: {
          number: 461,
          title: 'Add batch vertex quota telemetry',
          state: 'OPEN',
          labels: ['area:vertex'],
          url: 'https://github.com/acme-org/widget-api/issues/461',
        },
        462: {
          number: 462,
          title: 'Export per-slot worker utilization metrics',
          state: 'OPEN',
          labels: ['area:vertex'],
          url: 'https://github.com/acme-org/widget-api/issues/462',
        },
      },
      mergedPrs: {
        372: {
          number: 372,
          title: 'fix(vertex): harden retry backoff (#316)',
          mergedAt: '2026-11-14T02:55:00Z',
          headRefName: 'fix/316-vertex-retry',
        },
      },
      tombstones: {
        316: {
          terminal: true,
          merged_pr: 372,
          merged_at: '2026-11-14T02:55:00Z',
          seq: 180,
        },
      },
      lastGoodSyncUtc: '2026-11-14T04:58:00Z',
      syncWarning: 'GraphQL rate limit exceeded; serving cached metadata',
    });

    const diskRead = readGhMetaCache(tmpDir);
    assert.equal(diskRead.issues[316].title, 'Harden vertex streaming retry backoff');
    assert.equal(diskRead.tombstones[316].terminal, true);
    assert.equal(diskRead.lastGoodSyncUtc, '2026-11-14T04:58:00Z');

    // First poll with warm cache populates LedgerStore with real titles
    const warmSnap = buildFullState(
      {},
      {
        nowMs,
        repoRoot: tmpDir,
        swarm: {
          id: 'fd8d2f19-d48a-485b-ae30-6a386875ec42',
          isLocalBoard: false,
          title: 'Warm Cache Swarm',
          members,
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
          trackerIssueNumbers: [57],
        },
        archive: { transitions: archivedTransitions, boardMsgs: [] },
        transitions: liveTransitions,
        boardMsgs,
        prs: [],
        mergedPrs: {},
        issues: {},
      },
      { nowMs, ledgerStore }
    );

    assert.equal(warmSnap.githubSync.stale, true);
    assert.equal(warmSnap.githubSync.lastSuccessAt, '2026-11-14T04:58:00Z');
    assert.match(warmSnap.githubSync.warning, /GraphQL rate limit exceeded/);
    assert.deepEqual(warmSnap.integrityWarnings, []);
    assert.equal(
      warmSnap.tickets.find((t) => t.issue === 316)?.title,
      'Harden vertex streaming retry backoff'
    );
    assert.equal(
      warmSnap.tickets.find((t) => t.issue === 461)?.title,
      'Add batch vertex quota telemetry'
    );

    // Even if in-memory & disk `issues` are completely empty on a subsequent poll, LedgerStore preserves the real title!
    const blackoutSnap = buildFullState(
      {},
      {
        nowMs: nowMs + 5000,
        swarm: {
          id: 'fd8d2f19-d48a-485b-ae30-6a386875ec42',
          isLocalBoard: false,
          title: 'Warm Cache Swarm',
          members,
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
          trackerIssueNumbers: [57],
        },
        archive: { transitions: archivedTransitions, boardMsgs: [] },
        transitions: liveTransitions,
        boardMsgs,
        prs: [],
        mergedPrs: {},
        issues: {},
        ghMetaCache: { issues: {}, mergedPrs: {}, tombstones: {} },
      },
      { nowMs: nowMs + 5000, ledgerStore }
    );

    assert.deepEqual(blackoutSnap.integrityWarnings, []);
    assert.equal(
      blackoutSnap.tickets.find((t) => t.issue === 461)?.title,
      'Add batch vertex quota telemetry',
      'LedgerStore must prevent real titles from regressing to Issue #<N> during an outage'
    );

    // Verify validateBoardState catches all 4 classes of invariant violations when injected
    const checkViolations = validateBoardState(
      {
        tickets: [
          {
            issue: 316,
            title: 'wake after 03:01:30Z, never shell sleep',
            gate: 2,
            isPrBackedTicket: false,
            workers: [{ name: 'dev-316', killed: true }],
            subPhase: 'Writing red tests',
          },
          {
            issue: 461,
            title: 'Issue #461',
            gate: 3,
            isPrBackedTicket: false,
            workers: [{ name: 'dev-461', killed: false }],
            subPhase: 'Implementation in progress',
          },
          {
            issue: 472,
            title: 'Issue #472',
            gate: 1,
            isPrBackedTicket: false,
            workers: [],
            subPhase: '',
          },
        ],
      },
      {
        transitions: [{ seq: 10, issue: 316, pr: 372, event: 'MERGED', ts: '2026-11-14T02:55:00Z' }],
        knownPrNumbers: new Set([472]),
        cachedTitles: { 461: 'Add batch vertex quota telemetry' },
      }
    );
    assert.equal(checkViolations.ok, false);
    const codes = new Set(checkViolations.warnings.map((w) => w.code));
    assert.ok(codes.has('TERMINAL_MERGED_IN_ACTIVE_GATE'));
    assert.ok(codes.has('CORRUPT_CHAT_TIMESTAMP_TITLE'));
    assert.ok(codes.has('REGRESSED_CACHED_TITLE'));
    assert.ok(codes.has('PR_NUMBER_LEAKED_AS_ISSUE_CARD'));
    assert.ok(codes.has('ORPHANED_ALL_KILLED_ACTIVE_SUBPHASE'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prose and backticked gate tokens in Gate 1 plans never jump cards across stages, and untyped LOCAL_PRE_PR_READY requires TESTS_APPROVED', async () => {
  const { buildFullState, matchBoardSignalTokens } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const nowMs = Date.parse('2026-11-15T04:00:00Z');

  // Direct helper assertions: backticks, body lines, and wrong-role senders are ignored.
  assert.equal(
    matchBoardSignalTokens(
      '@coordinator [#22] Gate 1 Plan ready.\n' +
        'Worktree left untouched at e25c299 until `PLAN_APPROVED` + #6 settles (`LOCAL_PRE_PR_READY` staging; will not open a GitHub PR until instructed).',
      'dev-22'
    ).size,
    0
  );
  assert.equal(
    matchBoardSignalTokens(
      '@coordinator [#29] Gate 1 Plan: eligible for `FAST_TRACK_APPROVED` and will hold `pr create` for Depth-1 `LOCAL_PRE_PR_READY` staging.',
      'dev-29'
    ).size,
    0
  );
  assert.equal(
    matchBoardSignalTokens(
      '@coordinator [#30] Gate 1 Plan: will post RED_TESTS_READY then DRAFT_PR_OPEN and LOCAL_PRE_PR_READY once approved.',
      'dev-30'
    ).size,
    0
  );
  // Real announcements from the right sender role match cleanly.
  assert.ok(matchBoardSignalTokens('@dev-22 [#22] PLAN_APPROVED — proceed to Gate 2.', 'coordinator').has('PLAN_APPROVED'));
  assert.ok(matchBoardSignalTokens('@coordinator [#22] LOCAL_PRE_PR_READY on PR #6 — 12/12 green.', 'dev-22').has('LOCAL_PRE_PR_READY'));

  const snap = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        'dev-22': { conversation_id: '30000000-0000-0000-0000-000000000022', role: 'dev', killed: false, wake_mode: 'working' },
        'dev-29': { conversation_id: '30000000-0000-0000-0000-000000000029', role: 'dev', killed: false, wake_mode: 'working' },
        'dev-30': { conversation_id: '30000000-0000-0000-0000-000000000030', role: 'dev', killed: false, wake_mode: 'working' },
        'dev-31': { conversation_id: '30000000-0000-0000-0000-000000000031', role: 'dev', killed: false, wake_mode: 'working' },
        'dev-32': { conversation_id: '30000000-0000-0000-0000-000000000032', role: 'dev', killed: false, wake_mode: 'working' },
      },
      boardMsgs: [
        {
          seq: 1,
          time: formatLocalBoardTime('2026-11-15T03:50:00Z'),
          agent: 'dev-22',
          kind: 'post',
          text:
            '@coordinator [#22] Gate 1 Plan for issue #22 (AC1, AC2).\n' +
            'Worktree left untouched at e25c299 until `PLAN_APPROVED` + #6 settles (`LOCAL_PRE_PR_READY` staging; will not open a GitHub PR until instructed).',
        },
        {
          seq: 2,
          time: formatLocalBoardTime('2026-11-15T03:51:00Z'),
          agent: 'dev-29',
          kind: 'post',
          text:
            '@coordinator [#29] Gate 1 Plan: eligible for `FAST_TRACK_APPROVED`.\n' +
            'will hold `pr create` for Depth-1 `LOCAL_PRE_PR_READY` staging; will not send `RED_TESTS_READY` or `DRAFT_PR_OPEN` yet.',
        },
        {
          seq: 3,
          time: formatLocalBoardTime('2026-11-15T03:52:00Z'),
          agent: 'dev-30',
          kind: 'post',
          text:
            '@coordinator [#30] Gate 1 Plan: waiting on PLAN_APPROVED before RED_TESTS_READY, DRAFT_PR_OPEN, or LOCAL_PRE_PR_READY.',
        },
        // #31 posts a real headline LOCAL_PRE_PR_READY before TESTS_APPROVED / FAST_TRACK_APPROVED -> must NOT jump to Gate 4!
        {
          seq: 4,
          time: formatLocalBoardTime('2026-11-15T03:53:00Z'),
          agent: 'dev-31',
          kind: 'post',
          text: '@coordinator [#31] LOCAL_PRE_PR_READY on PR #6.',
        },
        // #32 has TESTS_APPROVED + real headline LOCAL_PRE_PR_READY -> promotes to Gate 4 cleanly!
        {
          seq: 5,
          time: formatLocalBoardTime('2026-11-15T03:50:00Z'),
          agent: 'coordinator',
          kind: 'post',
          text: '@dev-32 [#32] PLAN_APPROVED — proceed to Gate 2.',
        },
        {
          seq: 6,
          time: formatLocalBoardTime('2026-11-15T03:52:00Z'),
          agent: 'test-rev-32',
          kind: 'post',
          text: '@dev-32 [#32] TESTS_APPROVED — all red tests verified.',
        },
        {
          seq: 7,
          time: formatLocalBoardTime('2026-11-15T03:55:00Z'),
          agent: 'dev-32',
          kind: 'post',
          text: '@coordinator [#32] LOCAL_PRE_PR_READY on PR #6 — local gate green.',
        },
      ],
      issues: {
        22: { number: 22, title: 'Feature #22', state: 'OPEN', labels: [] },
        29: { number: 29, title: 'Feature #29', state: 'OPEN', labels: [] },
        30: { number: 30, title: 'Feature #30', state: 'OPEN', labels: [] },
        31: { number: 31, title: 'Feature #31', state: 'OPEN', labels: [] },
        32: { number: 32, title: 'Feature #32', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );

  for (const num of [22, 29, 30, 31]) {
    const t = snap.tickets.find((x) => x.issue === num);
    assert.ok(t, `Expected issue #${num} on board`);
    assert.equal(t.gate, 1, `Issue #${num} must stay in Gate 1 (got Gate ${t.gate}, subPhase=${t.subPhase})`);
    assert.equal(t.fastTrack, false, `Issue #${num} must not have fastTrack=true`);
    assert.equal(t.localPrePrReady, false, `Issue #${num} must not be marked localPrePrReady`);
  }

  const t32 = snap.tickets.find((x) => x.issue === 32);
  assert.equal(t32?.gate, 4);
  assert.equal(t32?.localPrePrReady, true);
});

test('refreshIssues preserves active GraphQL fallback / low-budget sync_warning instead of clearing it', async () => {
  const { refreshIssues, readGhMetaCache, writeGhMetaCache, getRepoCache } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-refresh-issues-warn-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    const warnMsg =
      'GraphQL budget low (840/5000 remaining) — using REST fallback until 04:15 UTC (resets in 22m)';
    writeGhMetaCache(tmpDir, { syncWarning: warnMsg });

    const rc = getRepoCache(tmpDir);
    rc.info.data = {
      ghCli: 'gh',
      host: 'github.com',
      owner: 'acme-org',
      name: 'widget-api',
      repoSlug: 'acme-org/widget-api',
      backlogSource: 'github',
    };
    rc.prs.error = null;
    rc.sync.stale = true;
    rc.sync.warning = warnMsg;

    const fakeExecJson = async () => [
      {
        number: 10,
        title: 'REST issue #10',
        state: 'open',
        labels: [],
        html_url: 'https://github.com/acme-org/widget-api/issues/10',
      },
    ];

    await refreshIssues(tmpDir, true, fakeExecJson);
    assert.equal(rc.sync.stale, true, 'refreshIssues must keep rc.sync.stale=true while GraphQL fallback warning is active');
    assert.equal(rc.sync.warning, warnMsg, 'refreshIssues must preserve active GraphQL fallback warning');
    assert.equal(
      readGhMetaCache(tmpDir).syncWarning,
      warnMsg,
      'refreshIssues must not overwrite gh_meta_cache.json sync_warning with null'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v0.3.5: weekly + five-hour quota windows, shared pools, cross-model reserve state,
// live GitHub REST mode, and the cleared-warning echo
// ---------------------------------------------------------------------------

function quotaWindowFixture(nowMs) {
  const iso = (hours) => new Date(nowMs + hours * 3600 * 1000).toISOString().replace('.000Z', 'Z');
  const gem5h = iso(2.8);
  const gemWeek = iso(145);
  const thirdWeek = iso(68);
  const third5h = iso(5);
  const configs = [
    {
      label: 'Gemini 2.5 Pro (High)',
      modelOrAlias: { model: 'gemini-2.5-pro-high' },
      quotaInfo: { remainingFraction: 0.85, resetTime: gem5h },
    },
    {
      label: 'Gemini 2.5 Flash',
      modelOrAlias: { model: 'gemini-2.5-flash' },
      quotaInfo: { remainingFraction: 0.85, resetTime: gem5h },
    },
    {
      label: 'Claude Opus 4.6 (High)',
      modelOrAlias: { model: 'claude-opus-4-6-high' },
      quotaInfo: { remainingFraction: 0.14, resetTime: thirdWeek },
    },
    {
      label: 'GPT-4o (High)',
      modelOrAlias: { model: 'gpt-4o-high' },
      quotaInfo: { remainingFraction: 0.14, resetTime: thirdWeek },
    },
  ];
  const summary = {
    response: {
      groups: [
        { displayName: 'About quotas', description: 'No buckets here.' },
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 2.5 Pro (High), Gemini 2.5 Flash',
          buckets: [
            { bucketId: 'gem-week', window: '7d', remainingFraction: 0.37, resetTime: gemWeek },
            { bucketId: 'gem-5h', window: '5h', remainingFraction: 0.85, resetTime: gem5h },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 4.6 (High), GPT-4o (High)',
          buckets: [
            { bucketId: '3p-week', window: '7d', remainingFraction: 0.14, resetTime: thirdWeek },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: third5h },
          ],
        },
      ],
    },
  };
  return { configs, summary, gem5h, gemWeek, thirdWeek, third5h };
}

test('groupQuotaPools exposes weekly + 5h windows, routes on the lower one, and merges shared pools', async () => {
  const { groupQuotaPools, classifyQuotaWindowKind } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const nowMs = Date.parse('2026-11-15T12:00:00Z');
  const fx = quotaWindowFixture(nowMs);

  // 1. Quota summary available: two shared pools, each with both windows.
  const { pools, models } = groupQuotaPools(fx.configs, null, fx.summary, nowMs);
  assert.deepEqual(
    pools.map((p) => p.title),
    ['Gemini Models', 'Claude and GPT models']
  );
  const gem = pools[0];
  assert.equal(gem.weeklyPct, 37);
  assert.equal(gem.fiveHourPct, 85);
  assert.equal(gem.pct, 37, 'a fresh 5h window must not hide the lower weekly cap');
  assert.equal(gem.windowKind, '7d');
  assert.equal(gem.windowLabel, 'Weekly');
  assert.equal(gem.resetTime, fx.gemWeek, 'reset time follows the window that sets the limit');
  assert.equal(gem.weeklyResetTime, fx.gemWeek);
  assert.equal(gem.fiveHourResetTime, fx.gem5h);
  assert.equal(gem.shared, true);
  assert.equal(gem.family, 'Gemini');
  assert.deepEqual(gem.members, ['Gemini 2.5 Pro (High)', 'Gemini 2.5 Flash']);
  const third = pools[1];
  assert.equal(third.pct, 14);
  assert.equal(third.weeklyPct, 14);
  assert.equal(third.fiveHourPct, 100);
  assert.equal(third.shared, true);
  assert.deepEqual(third.families, ['Claude', 'OpenAI']);
  assert.equal(third.family, 'Claude + GPT');
  const gemModel = models.find((m) => m.slug === 'gemini-2.5-pro-high');
  assert.equal(gemModel.pct, 37);
  assert.equal(gemModel.weeklyPct, 37);
  assert.equal(gemModel.fiveHourPct, 85);
  assert.equal(gemModel.poolId, gem.id);
  assert.equal(models.find((m) => m.slug === 'gpt-4o-high').pct, 14);

  // 2. No quota summary: models on one bucket still merge into shared pools (2 cards, not 4),
  //    and the single window each one reports is labeled 5h or 7d.
  const single = groupQuotaPools(fx.configs, null, null, nowMs);
  assert.deepEqual(
    single.pools.map((p) => p.title),
    ['Gemini Pool', 'Claude + GPT Pool']
  );
  assert.equal(single.pools[0].windowKind, '5h');
  assert.equal(single.pools[0].fiveHourPct, 85);
  assert.equal(single.pools[0].weeklyPct, null);
  assert.equal(single.pools[1].windowKind, '7d');
  assert.equal(single.pools[1].weeklyPct, 14);
  assert.equal(single.pools[1].shared, true);
  assert.match(single.pools[1].hint, /Shared quota pool/);

  // 3. Untouched pools (100%) with the same reset time stay separate across families.
  const sameReset = new Date(nowMs + 4 * 3600 * 1000).toISOString();
  const fresh = groupQuotaPools(
    [
      {
        label: 'Claude Opus 4.6',
        modelOrAlias: { model: 'claude-opus-4-6' },
        quotaInfo: { remainingFraction: 1, resetTime: sameReset },
      },
      {
        label: 'Gemini 2.5 Pro',
        modelOrAlias: { model: 'gemini-2.5-pro' },
        quotaInfo: { remainingFraction: 1, resetTime: sameReset },
      },
    ],
    null,
    null,
    nowMs
  );
  assert.equal(fresh.pools.length, 2);
  assert.ok(fresh.pools.every((p) => p.shared === false));

  assert.equal(classifyQuotaWindowKind('20h', '', null, nowMs), '20h');
  assert.equal(classifyQuotaWindowKind('168h', '', null, nowMs), '7d');
  assert.equal(classifyQuotaWindowKind('', 'Five Hour Limit Remaining', null, nowMs), '5h');
  assert.equal(classifyQuotaWindowKind('', '', fx.thirdWeek, nowMs), '7d');
  assert.equal(classifyQuotaWindowKind('', '', fx.gem5h, nowMs), '5h');
});

test('cross-model reserve state: computeCrossFamilyStatus, snapshot field, and amber toolbar button', async () => {
  const { groupQuotaPools, computeCrossFamilyStatus, buildFullState } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const nowMs = Date.parse('2026-11-15T12:00:00Z');
  const fx = quotaWindowFixture(nowMs);
  const { pools, models } = groupQuotaPools(fx.configs, null, fx.summary, nowMs);

  const reserve = computeCrossFamilyStatus({
    crossFamilyReview: true,
    minCrossFamilyQuotaPct: 15,
    models,
    pools,
  });
  assert.equal(reserve.state, 'reserve');
  assert.deepEqual(reserve.familiesBelowFloor, ['Claude', 'OpenAI']);
  assert.deepEqual(reserve.healthyFamilies, ['Gemini']);
  assert.equal(reserve.familyPct.Claude, 14);
  assert.equal(reserve.nextResetTime, fx.thirdWeek);

  assert.equal(
    computeCrossFamilyStatus({ crossFamilyReview: false, minCrossFamilyQuotaPct: 15, models, pools })
      .state,
    'off'
  );
  assert.equal(
    computeCrossFamilyStatus({ crossFamilyReview: true, minCrossFamilyQuotaPct: 10, models, pools })
      .state,
    'on'
  );
  // Gemini models are review-tier models ("gemini" must not read as a "mini" tier), so a
  // Gemini family under the floor is reported instead of being skipped.
  assert.equal(models.find((m) => m.slug === 'gemini-2.5-pro-high').tier, 'frontier');
  const geminiLow = computeCrossFamilyStatus({
    crossFamilyReview: true,
    minCrossFamilyQuotaPct: 40,
    models,
    pools,
  });
  assert.deepEqual(geminiLow.familiesBelowFloor, ['Claude', 'Gemini', 'OpenAI']);
  assert.equal(geminiLow.familyPct.Gemini, 37);

  // Pools alone (no model list) are enough to detect the reserve state.
  assert.equal(
    computeCrossFamilyStatus({ crossFamilyReview: true, minCrossFamilyQuotaPct: 15, models: [], pools })
      .state,
    'reserve'
  );

  const fixture = makeFixture({ nowMs });
  fixture.quotaPools = pools;
  fixture.availableModels = models;
  const snap = buildFullState({}, fixture, { nowMs });
  assert.equal(snap.crossFamilyStatus.state, 'reserve');
  assert.equal(snap.quotaPools.length, 2);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /status\?\.state === 'reserve'/);
  assert.match(appJs, /Cross-Model: Reserve \(<\$\{floorPct\}%\)/);
  assert.match(appJs, /btn\.classList\.toggle\('btn-warn', !enabled \|\| reserve\)/);
  assert.match(appJs, /The cross-model policy is still ON\./);
  assert.match(appJs, /action: 'set_cross_family', enabled: nextEnabled/);
  assert.match(appJs, /Weekly: \$\{p\.weeklyPct\}% · 5h: \$\{p\.fiveHourPct\}%/);
  assert.match(appJs, /pool-shared-badge/);
  assert.match(appJs, /function describeQuotaWindows\(/);
});

test('githubSync mode separates live REST fallback from stale cached state', async () => {
  const { classifyGithubSyncMode, buildGithubSyncStatus, buildFullState } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const paused =
    'GraphQL paused at 370/5000 remaining — live via REST until 04:26 UTC (resets in 30m)';
  assert.equal(classifyGithubSyncMode({ warning: '' }), 'live');
  assert.equal(classifyGithubSyncMode({ stale: true, warning: paused }), 'rest_fallback');
  assert.equal(
    classifyGithubSyncMode({
      warning: 'GraphQL budget low (840/5000 remaining) — using REST fallback until 04:15 UTC',
    }),
    'rest_fallback',
    'warnings written by older versions still count as REST fallback'
  );
  assert.equal(
    classifyGithubSyncMode({ warning: 'gh GraphQL rate limit exceeded (api graphql -f): HTTP 403' }),
    'cached_stale'
  );
  assert.equal(
    classifyGithubSyncMode({ warning: `${paused}; GitHub REST issues sync failed` }),
    'cached_stale'
  );
  assert.equal(classifyGithubSyncMode({ warning: paused, error: 'PR sync failed' }), 'cached_stale');

  const rest = buildGithubSyncStatus({ lastSuccessAt: '2026-11-15T04:00:00Z', stale: true, warning: paused });
  assert.deepEqual(rest, {
    lastSuccessAt: '2026-11-15T04:00:00Z',
    mode: 'rest_fallback',
    stale: false,
    warning: paused,
  });

  const nowMs = Date.parse('2026-11-15T04:05:00Z');
  const fixture = makeFixture({ nowMs });
  fixture.githubSync = { lastSuccessAt: '2026-11-15T04:00:00Z', stale: true, warning: paused };
  const snap = buildFullState({}, fixture, { nowMs });
  assert.equal(snap.githubSync.mode, 'rest_fallback');
  assert.equal(snap.githubSync.stale, false);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /ghMode === 'rest_fallback'/);
  assert.match(appJs, /⚡ GitHub REST/);
  assert.match(appJs, /⚡ Cached GitHub/);
});

test('a GraphQL warning the CLI already cleared is not written back by refreshBacklog + refreshIssues', async () => {
  const { refreshIssues, refreshBacklog, readGhMetaCache, writeGhMetaCache, getRepoCache } =
    await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-warning-echo-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    const warnMsg =
      'GraphQL paused at 370/5000 remaining — live via REST until 04:26 UTC (resets in 30m)';
    const rc = getRepoCache(tmpDir);
    rc.info.data = {
      ghCli: 'gh',
      host: 'github.com',
      owner: 'acme-org',
      name: 'widget-api',
      repoSlug: 'acme-org/widget-api',
      backlogSource: 'github',
    };
    rc.prs.error = null;
    const restIssues = async () => [
      { number: 10, title: 'REST issue #10', state: 'open', labels: [], html_url: '' },
    ];

    // 1. Cooldown is over: the CLI cleared the disk warning, memory still holds the old one.
    writeGhMetaCache(tmpDir, { syncWarning: null });
    rc.sync.stale = true;
    rc.sync.warning = warnMsg;
    await refreshIssues(tmpDir, true, restIssues);
    assert.equal(readGhMetaCache(tmpDir).syncWarning, '', 'disk must stay clear');
    assert.equal(rc.sync.warning, '');
    assert.equal(rc.sync.stale, false);

    // 2. A clean backlog run clears the in-memory copy on its own.
    rc.sync.stale = true;
    rc.sync.warning = warnMsg;
    await refreshBacklog(tmpDir, true, {
      execJsonFn: async () => ({ dispatchable_ready: [], board_warning: null }),
    });
    assert.equal(rc.sync.warning, '');
    assert.equal(rc.sync.stale, false);

    // 3. A backlog run that reports the pause keeps it.
    await refreshBacklog(tmpDir, true, {
      execJsonFn: async () => ({ dispatchable_ready: [], board_warning: warnMsg }),
    });
    assert.equal(rc.sync.warning, warnMsg);

    // 4. A disk warning whose cooldown has expired is not carried forward.
    const cachePath = path.join(tmpDir, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json');
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    raw.sync_warning = warnMsg;
    raw.graphql_cooldown_until = Date.now() / 1000 - 30;
    fs.writeFileSync(cachePath, JSON.stringify(raw));
    await refreshIssues(tmpDir, true, restIssues);
    assert.equal(readGhMetaCache(tmpDir).syncWarning, '');
    assert.equal(rc.sync.warning, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v0.3.6: named workstreams (`dev-nit-analyst`, `test-rev-nit-analyst`, ...)
// ---------------------------------------------------------------------------

test('parseWorkerNameWorkstream maps slugged worker handles to one workstream and ignores numbered and daemon names', async () => {
  const { parseWorkerNameWorkstream, parseWorkerNameIssues, workstreamTicketId } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  assert.deepEqual(parseWorkerNameWorkstream('dev-nit-analyst'), { kind: 'dev', slug: 'nit-analyst' });
  assert.deepEqual(parseWorkerNameWorkstream('test-rev-nit-analyst'), {
    kind: 'test-rev',
    slug: 'nit-analyst',
  });
  assert.deepEqual(parseWorkerNameWorkstream('adv-rev-nit-analyst-r2'), {
    kind: 'adv-rev',
    slug: 'nit-analyst',
  });
  assert.deepEqual(parseWorkerNameWorkstream('adv-rerev-nit-grading-bq'), {
    kind: 'adv-rev',
    slug: 'nit-grading-bq',
  });
  // Clone directory names carry a `swarm-` prefix and an 8-hex hash.
  assert.deepEqual(parseWorkerNameWorkstream('swarm-dev-nit-dashboard-21393007'), {
    kind: 'dev',
    slug: 'nit-dashboard',
  });
  assert.deepEqual(parseWorkerNameWorkstream('dev-nit-corp-d955cc2b'), { kind: 'dev', slug: 'nit-corp' });
  // Numbered handles stay with the issue parser.
  assert.equal(parseWorkerNameWorkstream('dev-479'), null);
  assert.equal(parseWorkerNameWorkstream('dev-210-247'), null);
  assert.deepEqual(parseWorkerNameIssues('dev-479'), { kind: 'dev', issues: [479] });
  assert.equal(parseWorkerNameIssues('dev-nit-analyst'), null);
  // A copy of a numbered worker is still a numbered worker, on one issue.
  assert.equal(parseWorkerNameWorkstream('adv-rev-129-1'), null);
  assert.equal(parseWorkerNameWorkstream('test-rev-7-2'), null);
  assert.deepEqual(parseWorkerNameIssues('adv-rev-129-1'), { kind: 'adv-rev', issues: [129] });
  assert.deepEqual(parseWorkerNameIssues('dev-210-247', new Set([247])), { kind: 'dev', issues: [210, 247] });
  for (const daemon of ['monitor', 'pr-mgr', 'coordinator', 'pr-mgr-2', 'operator-ui', 'helper-nit']) {
    assert.equal(parseWorkerNameWorkstream(daemon), null, `${daemon} is not a workstream worker`);
  }
  assert.equal(workstreamTicketId('nit-analyst'), workstreamTicketId('nit-analyst'));
  assert.ok(workstreamTicketId('nit-analyst') >= 9_000_000);
  assert.notEqual(workstreamTicketId('nit-analyst'), workstreamTicketId('nit-grading'));
});

test('named workstream nit-analyst (Part of #127) shows one card from Gate 1 through Gate 6 and absorbs PR #505', async () => {
  const { buildFullState, executeOperatorAction, relabelWorkstreamRefs } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const nowMs = Date.parse('2026-11-15T20:00:00Z');
  const wtTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-workstream-'));
  const wtDir = path.join(wtTmpDir, 'swarm-dev-nit-analyst-4be19c07');
  fs.mkdirSync(wtDir, { recursive: true });
  const branch = 'chore/epic3-analyst-hardening';
  const web = 'https://github.com/acme-org/widget-api';

  // Reviewers join as the lane advances, the same way `test-rev-<N>` and `adv-rev-<N>` do.
  const members = (killedAll = false, withAdv = false, withTestRev = true) => ({
    coordinator: { conversation_id: 'aaaaaaaa-0000-4000-8000-000000000001', role: 'coordinator', killed: false },
    'pr-mgr': { conversation_id: 'aaaaaaaa-0000-4000-8000-000000000002', role: 'pr-mgr', killed: false },
    monitor: { conversation_id: 'aaaaaaaa-0000-4000-8000-000000000003', role: 'monitor', killed: false },
    'dev-nit-analyst': {
      conversation_id: 'bbbbbbbb-0000-4000-8000-000000000001',
      role: 'dev',
      model: 'gemini-2.5-pro',
      killed: killedAll,
      wake_mode: 'working',
    },
    ...(withTestRev
      ? {
          'test-rev-nit-analyst': {
            conversation_id: 'bbbbbbbb-0000-4000-8000-000000000002',
            role: 'test-rev',
            model: 'claude-sonnet-4-6',
            killed: killedAll,
          },
        }
      : {}),
    ...(withAdv
      ? {
          'adv-rev-nit-analyst': {
            conversation_id: 'bbbbbbbb-0000-4000-8000-000000000003',
            role: 'adv-rev',
            model: 'claude-opus-4-6',
            killed: killedAll,
          },
          // A reviewer named after the PR number still belongs to the lane's card.
          'adv-rev-505-r2': {
            conversation_id: 'bbbbbbbb-0000-4000-8000-000000000004',
            role: 'adv-rev',
            model: 'claude-opus-4-6',
            killed: killedAll,
          },
        }
      : {}),
  });

  const msg = (seq, hhmm, agent, text, kind = 'post') => ({
    seq,
    time: `2026-11-15 ${hhmm}:00 UTC`,
    agent,
    kind,
    text,
  });
  const gate1 = [
    msg(
      1,
      '18:00',
      'coordinator',
      '@dev-nit-analyst You are `dev-nit-analyst` owning **Epic 3 Analyst & Backend Hardening Nit-Cleanup Bundle** (`Part of #127`). Post a Gate 1 plan and hold until `PLAN_APPROVED`; do not open a PR before `TESTS_APPROVED`.',
      'brief'
    ),
    msg(2, '18:05', 'dev-nit-analyst', '[#127] @coordinator Gate 1 plan for nit-analyst: 4 analyst nits, 2 backend hardening nits.'),
  ];
  const gate2 = [
    ...gate1,
    msg(3, '18:08', 'coordinator', '[#127] @dev-nit-analyst PLAN_APPROVED — write the failing tests next.'),
    msg(4, '18:20', 'dev-nit-analyst', '[#127] @test-rev-nit-analyst RED_TESTS_READY — 6 failing behavioral tests pushed.'),
  ];
  const gate2NeedsWork = [
    ...gate2,
    msg(5, '18:27', 'test-rev-nit-analyst', '[#127] @dev-nit-analyst TESTS_NEED_WORK — add a case for an empty analyst payload.'),
  ];
  const gate3 = [
    ...gate2NeedsWork,
    msg(6, '18:35', 'dev-nit-analyst', '[#127] @test-rev-nit-analyst RED_TESTS_READY — round 2 with the empty payload case.'),
    msg(7, '18:41', 'test-rev-nit-analyst', '[#127] @dev-nit-analyst @coordinator TESTS_APPROVED — red tests cover every nit.'),
  ];
  const gate4 = [
    ...gate3,
    msg(8, '19:10', 'dev-nit-analyst', '[#127] @coordinator DRAFT_PR_OPEN PR #505 (Part of #127) — local gate green on HEAD.'),
    msg(9, '19:12', 'coordinator', '@adv-rev-nit-analyst Run the Gate 4 adversarial review on Draft `PR #505` for nit-analyst.', 'brief'),
  ];
  const gate6 = [
    ...gate4,
    msg(10, '19:40', 'adv-rev-nit-analyst', '[#127] @coordinator ADV_REVIEW_CLEAN on PR #505 — LGTM.'),
    msg(11, '19:55', 'pr-mgr', '@coordinator MERGED PR #505 (Part of #127) — board & worktrees synced.'),
  ];

  const openPr505 = {
    number: 505,
    title: 'chore(analyst): Epic 3 analyst and backend hardening nit cleanup (#127)',
    url: `${web}/pull/505`,
    is_draft: true,
    head_branch: branch,
    base_branch: 'main',
    head_oid: '1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e',
    closing_issues: [],
    related_issues: [127],
    pending_checks: [],
    failing_checks: [],
    passing_checks_count: 6,
    next_action: 'DRAFT_INTERNAL_LOOP',
  };

  const build = ({ boardMsgs, prs = [], mergedPrs = {}, transitions = [], killedAll = false, withAdv = false, withTestRev = true, withWorktree = false, gateQueue = null }) =>
    buildFullState(
      {},
      {
        nowMs,
        swarm: {
          id: 'cccccccc-2222-4222-8222-222222222222',
          isLocalBoard: false,
          isLive: true,
          isArchived: false,
          title: 'Nit Cleanup Wave',
          members: members(killedAll, withAdv, withTestRev),
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: web,
          mergedRetentionHours: 24,
          settleSeconds: 300,
          nitCollectorIssues: { analyst: 127, corp: 126 },
          trackerIssueNumbers: [132],
        },
        boardMsgs,
        transitions,
        issues: {
          127: { number: 127, title: 'Epic 3 nit collector', state: 'OPEN', labels: ['nits'] },
        },
        prs,
        mergedPrs,
        prsUpdatedAt: nowMs,
        gateQueue,
        worktrees: withWorktree ? { items: [{ path: wtDir, branch }] } : { items: [] },
        worktreeFilesByPath: {
          [wtDir]: [{ status: 'M', relPath: 'analyst/payload.py', fileUri: `file://${wtDir}/analyst/payload.py` }],
        },
      },
      { nowMs }
    );
  const only = (snap) => {
    assert.equal(snap.tickets.length, 1, `expected exactly one card, got ${snap.tickets.map((t) => t.displayId || t.issue)}`);
    assert.deepEqual(snap.integrityWarnings, []);
    return snap.tickets[0];
  };

  try {
    // Gate 1: visible before any PR exists, titled from the bold text in the brief.
    const t1 = only(build({ boardMsgs: gate1, withTestRev: false }));
    assert.equal(t1.isWorkstreamTicket, true);
    assert.equal(t1.displayId, 'nit-analyst');
    assert.equal(t1.workstreamSlug, 'nit-analyst');
    assert.equal(t1.ticketKey, 'workstream:nit-analyst');
    assert.equal(t1.title, 'Epic 3 Analyst & Backend Hardening Nit-Cleanup Bundle');
    assert.equal(t1.gate, 1);
    assert.deepEqual(t1.trackerIssues, [127]);
    assert.equal(t1.issueUrl, `${web}/issues/127`, 'links to the collector issue until a PR opens');
    assert.equal(t1.isPrBackedTicket, false);
    assert.deepEqual(t1.workers.map((w) => w.name), ['dev-nit-analyst']);
    assert.ok(Number.isInteger(t1.issue) && t1.issue >= 9_000_000);
    const cardId = t1.issue;

    // Gate 2: PLAN_APPROVED, then RED_TESTS_READY, then TESTS_NEED_WORK keeps it in Gate 2.
    const t2 = only(build({ boardMsgs: gate2 }));
    assert.equal(t2.gate, 2);
    assert.equal(t2.issue, cardId, 'the card keeps one stable id across polls');
    assert.deepEqual(t2.workers.map((w) => w.name).sort(), ['dev-nit-analyst', 'test-rev-nit-analyst']);
    const t2b = only(build({ boardMsgs: gate2NeedsWork }));
    assert.equal(t2b.gate, 2);
    assert.match(t2b.subPhase, /fix|change|need/i);

    // Gate 3: TESTS_APPROVED, with the lane's clone worktree, diff, and running local gate.
    const t3 = only(
      build({
        boardMsgs: gate3,
        withWorktree: true,
        gateQueue: {
          max_parallel_gates: 2,
          entries: [
            {
              seq: 7,
              issue: 127,
              pid: process.pid,
              worktree: wtDir,
              state: 'running',
              slot: 0,
              max_parallel_gates: 2,
              enqueued_at: '2026-11-15T19:58:00Z',
              started_at: '2026-11-15T19:58:00Z',
            },
          ],
        },
      })
    );
    assert.equal(t3.gate, 3);
    assert.equal(t3.worktree?.path, wtDir);
    assert.equal(t3.worktree?.changedFiles?.[0]?.relPath, 'analyst/payload.py');
    assert.match(t3.subPhase, /Running local gate/);
    assert.ok(t3.events.some((e) => /TESTS_APPROVED/.test(e.text)));

    // Gate 4: PR #505 opens on the lane's branch. It joins the same card; no second card.
    const snap4 = build({ boardMsgs: gate4, prs: [openPr505], withAdv: true, withWorktree: true });
    const t4 = only(snap4);
    assert.equal(t4.issue, cardId);
    assert.equal(t4.displayId, 'nit-analyst');
    assert.equal(t4.gate, 4);
    assert.equal(t4.pr?.number, 505);
    assert.equal(t4.issueUrl, `${web}/pull/505`);
    assert.equal(snap4.tickets.find((t) => t.issue === 505), undefined, 'no standalone PR #505 card');
    assert.ok(
      t4.workers.some((w) => w.name === 'adv-rev-nit-analyst') &&
        t4.workers.some((w) => w.name === 'adv-rev-505-r2'),
      'reviewers named by slug or by PR number sit on the lane card'
    );
    assert.doesNotMatch(t4.title, /^PR #/);

    // The PR is linked from the branch alone, before the dev announces DRAFT_PR_OPEN.
    const t4early = only(build({ boardMsgs: gate3, prs: [openPr505], withWorktree: true }));
    assert.equal(t4early.pr?.number, 505);
    assert.equal(t4early.gate, 4);

    // Gate 6: merged, workers reaped, PR gone from the open list.
    const snap6 = build({
      boardMsgs: gate6,
      prs: [],
      mergedPrs: { 505: { number: 505, mergedAt: '2026-11-15T19:55:00Z', title: openPr505.title, headRefName: branch } },
      transitions: [{ seq: 1, ts: '2026-11-15T19:55:00Z', issue: 127, pr: 505, event: 'MERGED', agent: 'pr-mgr' }],
      killedAll: true,
      withAdv: true,
    });
    const t6 = only(snap6);
    assert.equal(t6.issue, cardId);
    assert.equal(t6.gate, 6);
    assert.equal(t6.mergedPr, 505);
    assert.equal(t6.displayId, 'nit-analyst');
    assert.equal(snap6.tickets.find((t) => t.issue === 505 || t.issue === 127), undefined);

    // A lane whose workers were all reaped before any PR existed leaves no card behind.
    assert.equal(build({ boardMsgs: gate2, killedAll: true }).tickets.length, 0);

    // Operator messages name the lane by slug, never by the internal card number.
    assert.equal(
      relabelWorkstreamRefs(`[Operator UI · #${cardId}] wake @dev-${cardId} on [#${cardId}]`),
      '[Operator UI · workstream nit-analyst] wake @dev-nit-analyst on [nit-analyst]'
    );
    const sent = [];
    const res = await executeOperatorAction(
      { action: 'pause_ticket', issue: cardId, swarmId: 'cccccccc-2222-4222-8222-222222222222' },
      { snap: inTestProject(snap4), sendToConversation: async (...args) => { sent.push(args.join(' ')); return true; } }
    );
    assert.equal(res.ok, true);
    assert.doesNotMatch(`${res.message} ${sent.join(' ')}`, new RegExp(String(cardId)));
    assert.match(`${res.message} ${sent.join(' ')}`, /nit-analyst/);
    await executeOperatorAction(
      { action: 'resume_ticket', issue: cardId, swarmId: 'cccccccc-2222-4222-8222-222222222222' },
      { snap: inTestProject(snap4), sendToConversation: async () => true }
    );

    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
    assert.match(appJs, /function ticketLabel\(t\)/);
    assert.match(appJs, /label: t\.displayId \|\| ''/);
    assert.match(appJs, /class="mono issue-link workstream-id"/);
    assert.doesNotMatch(appJs, /#\$\{t\.issue\}/, 'cards must label tickets through ticketLabel(t)');
    assert.doesNotMatch(appJs, /@dev-\$\{t\.issue\}/);
  } finally {
    fs.rmSync(wtTmpDir, { recursive: true, force: true });
  }
});

test('parseLsAddress accepts bare host:port and full http(s) URLs for the Language Server', async () => {
  const { parseLsAddress } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  assert.deepEqual(parseLsAddress('127.0.0.1:5387'), {
    protocol: 'http:',
    hostname: '127.0.0.1',
    port: 5387,
  });
  assert.deepEqual(parseLsAddress('http://127.0.0.1:5387'), {
    protocol: 'http:',
    hostname: '127.0.0.1',
    port: 5387,
  });
  assert.deepEqual(parseLsAddress('http://localhost:6001/'), {
    protocol: 'http:',
    hostname: 'localhost',
    port: 6001,
  });
  assert.deepEqual(parseLsAddress('https://ls.example.test:8443'), {
    protocol: 'https:',
    hostname: 'ls.example.test',
    port: 8443,
  });
  assert.deepEqual(parseLsAddress('https://ls.example.test'), {
    protocol: 'https:',
    hostname: 'ls.example.test',
    port: 443,
  });
  assert.equal(parseLsAddress('localhost').port, 5387);
  assert.equal(parseLsAddress(''), null);
  assert.equal(parseLsAddress('http://'), null);

  const pollersSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'pollers.mjs'),
    'utf8'
  );
  assert.match(pollersSrc, /target\.protocol === 'https:' \? httpsRequest : httpRequest/);
});

// ---------------------------------------------------------------------------
// v0.3.9: Gate 0 bundle candidates, lane-capped disjoint wave, locked-file status kind
// ---------------------------------------------------------------------------

test('Gate 0 Up Next shapes bundle candidates, caps the disjoint wave at recommended lanes, and dispatches bundles', async () => {
  const {
    buildUpNextQueue,
    buildFullState,
    executeOperatorAction,
    shapeHostCapacity,
    resolveRecommendedWaveLanes,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const ready = (number, title, extra = {}) => ({
    number,
    title,
    labels: [],
    parent: 5,
    open_blockers: [],
    mentioned_locked_files: [],
    blocker_open_prs: [],
    ...extra,
  });
  const backlog = {
    backlog_source: 'github',
    in_flight_files: { 'src/router/config.ts': [501] },
    dispatchable_ready: [
      ready(16, 'Manage sessions: rename, pin, archive, delete'),
      ready(18, 'Session search'),
      ready(19, 'Session export'),
      ready(45, 'Spike: push transport', { labels: ['spike'] }),
      ready(52, 'Document the sync protocol', { labels: ['documentation'] }),
      ready(53, 'Add a health endpoint'),
      ready(60, 'Trace header in router config', {
        mentioned_locked_files: [{ path: 'src/router/config.ts', prs: [501] }],
      }),
    ],
    soft_ready: [],
    bundle_candidates: [
      {
        area: 'epic:#5',
        issues: [16, 18, 19],
        shared_files: ['app.contract', 'app.ts'],
        all_mentioned_files: ['app.contract', 'app.ts'],
        active_edit_overlaps: [],
        branch_slug: 'dev-16-18-19',
        closes_clause: 'Closes #16, Closes #18, Closes #19',
        overlap_source: 'shared_contract',
        inferred_shared_files: ['app.contract', 'app.ts'],
        overlap_group: 1,
      },
    ],
  };
  const web = 'https://github.com/acme-org/widget-api';

  // Host capacity from `info --json` keeps its fields and gains camelCase lane fields.
  const hostCapacity = shapeHostCapacity({
    cpu_count: 18,
    usable_cpus: 16,
    total_ram_gb: 128,
    max_parallel_gates: 4,
    recommended_wave_lanes: 10,
    recommended_wave_lanes_source: 'auto',
  });
  assert.equal(hostCapacity.recommendedWaveLanes, 10);
  assert.equal(hostCapacity.recommendedWaveLanesSource, 'auto');
  assert.equal(hostCapacity.max_parallel_gates, 4);
  assert.equal(resolveRecommendedWaveLanes({ hostCapacity }), 10);
  assert.equal(resolveRecommendedWaveLanes({ hostCapacity: { recommended_wave_lanes: 6 } }), 6);
  assert.equal(resolveRecommendedWaveLanes({}), 0);
  assert.equal(shapeHostCapacity(null), null);

  const upNext = buildUpNextQueue(backlog, [], web, { recommendedWaveLanes: 2 });
  assert.equal(upNext.readyCount, 7);
  assert.equal(upNext.recommendedWaveLanes, 2);
  // Locked-file warnings use the status kind the UI checks for.
  assert.equal(upNext.items.find((it) => it.issue === 60).statusKind, 'warn_locked');
  assert.deepEqual(upNext.disjointReadyIds, [16, 18, 19, 45, 52, 53]);
  // The raw wave leaves bundle members to the bundle and stops at the lane cap.
  assert.deepEqual(upNext.bundledReadyIds, [16, 18, 19]);
  assert.deepEqual(upNext.waveDispatchIds, [45, 52]);
  assert.deepEqual(upNext.waveDeferredIds, [53]);
  assert.equal(upNext.bundleCandidates.length, 1);
  const bc = upNext.bundleCandidates[0];
  assert.deepEqual(bc.issues, [16, 18, 19]);
  assert.equal(bc.branchSlug, 'dev-16-18-19');
  assert.equal(bc.closesClause, 'Closes #16, Closes #18, Closes #19');
  assert.equal(bc.area, 'epic:#5');
  assert.equal(bc.overlapSource, 'shared_contract');
  assert.deepEqual(bc.inferredSharedFiles, ['app.contract', 'app.ts']);
  assert.deepEqual(bc.sharedFiles, ['app.contract', 'app.ts']);
  assert.equal(bc.overlapGroup, 1);

  // No lane cap known: every unbundled disjoint ticket is offered.
  const uncapped = buildUpNextQueue(backlog, [], web);
  assert.deepEqual(uncapped.waveDispatchIds, [45, 52, 53]);
  assert.deepEqual(uncapped.waveDeferredIds, []);
  // A bundle that drops below two tickets once one is active is not offered.
  const oneActive = buildUpNextQueue(
    { ...backlog, bundle_candidates: [{ ...backlog.bundle_candidates[0], issues: [16, 18] }] },
    [{ issue: 16 }],
    web
  );
  assert.equal(oneActive.bundleCandidates.length, 0);
  assert.equal(buildUpNextQueue(null, [], web, { recommendedWaveLanes: 4 }).recommendedWaveLanes, 4);

  // The snapshot picks the lane cap up from the repo's host capacity.
  const nowMs = Date.parse('2026-11-15T20:00:00Z');
  const fixture = makeFixture({ nowMs });
  fixture.backlog = backlog;
  fixture.webBaseUrl = web;
  fixture.repo = { ...fixture.repo, hostCapacity };
  const snap = buildFullState({}, fixture, { nowMs });
  assert.equal(snap.upNext.recommendedWaveLanes, 10);
  assert.deepEqual(snap.upNext.waveDispatchIds, [45, 52, 53]);
  assert.equal(snap.repo.hostCapacity.recommendedWaveLanes, 10);

  // dispatch_bundle asks for one compound worker, branch, and PR.
  const sent = [];
  const send = (convId, msg) => sent.push(msg);
  const res = await executeOperatorAction(
    { action: 'dispatch_bundle', swarmId: snap.swarm.id, issues: [18, 16, 19], branchSlug: 'ignored' },
    { snap: inTestProject(snap), sendToConversation: send }
  );
  assert.equal(res.ok, true);
  assert.match(res.message, /dev-16-18-19/);
  assert.match(sent[0], /Gate 0 Bundle · dev-16-18-19/);
  assert.match(sent[0], /ONE compound worker `dev-16-18-19`/);
  assert.match(sent[0], /Closes #16, Closes #18, Closes #19/);
  assert.match(sent[0], /app\.contract, app\.ts/);
  const bad = await executeOperatorAction(
    { action: 'dispatch_bundle', swarmId: snap.swarm.id, issues: [16] },
    { snap: inTestProject(snap), sendToConversation: send }
  );
  assert.equal(bad.ok, false);
  // With no explicit list, the wave falls back to the capped, unbundled ids.
  await executeOperatorAction(
    { action: 'dispatch_wave', swarmId: snap.swarm.id },
    { snap: inTestProject(snap), sendToConversation: send }
  );
  assert.match(sent[sent.length - 1], /#45, #52, #53/);
  assert.doesNotMatch(sent[sent.length - 1], /#16/);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  assert.match(appJs, /function isLockedWarning\(it\)/);
  assert.match(appJs, /it\?\.statusKind === 'warn_locked' \|\| it\?\.statusKind === 'locked_warning'/);
  assert.match(appJs, /function renderUpNextBundles\(bundles\)/);
  assert.match(appJs, /data-dispatch-bundle="\$\{idx\}"/);
  assert.match(appJs, /action: 'dispatch_bundle',\s*issues: bc\.issues,\s*branchSlug: bc\.branchSlug/);
  assert.match(appJs, /upNext\.waveDispatchIds/);
  assert.match(appJs, /hostCapacity\?\.recommendedWaveLanes/);
});

// ---------------------------------------------------------------------------
// v0.3.12: Scorecard Operator Action Brief, per-PR repeat counting, inferred areas,
// Gate 2 churn, pitfalls budget, and scoped-gate checks
// ---------------------------------------------------------------------------

const SCORECARD_MAIN = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const SC_REPO = 'acme-org/widget-api';

function scRecord(issue, extra = {}) {
  return {
    repoSlug: SC_REPO,
    issue,
    title: `Ticket ${issue}`,
    gate: 6,
    merged: true,
    advRounds: 1,
    bounceCycles: 0,
    testRounds: 0,
    bounceOrigins: [],
    humanEscape: false,
    area: 'area:billing',
    updatedAtMs: Date.parse('2026-11-15T12:00:00Z') + issue * 1000,
    ...extra,
  };
}

// The runtime records of merged tickets whose build held one local gate run each: their
// events and their gate receipts. `gateMinutesByIssue` is { issue: minutes }.
// `advChangesByIssue` is { issue: how many times the adversarial reviewer asked for changes
// before the clean pass }.
function scGateRecords(gateMinutesByIssue, advChangesByIssue = {}) {
  const transitions = [];
  const gateReceipts = [];
  let seq = 0;
  for (const [issueKey, gateMinutes] of Object.entries(gateMinutesByIssue)) {
    const issue = Number(issueKey);
    const start = Date.parse('2026-11-15T09:00:00Z') + issue * 3_600_000;
    const at = (minutes) => new Date(start + minutes * 60_000).toISOString().replace('.000Z', 'Z');
    const changes = Array.from({ length: Number(advChangesByIssue[issue] || 0) }, (_, i) => [
      'ADV_CHANGES_NEEDED',
      32 + i * 2,
    ]);
    for (const [event, minutes] of [
      ['TESTS_APPROVED', 0],
      ['DRAFT_PR_OPEN', 30],
      ...changes,
      ['ADV_REVIEW_CLEAN', 40],
      ['TAKEOVER', 42],
      ['MERGED', 50],
    ]) {
      transitions.push({ seq: ++seq, ts: at(minutes), issue, event });
    }
    // A ticket given no gate minutes has no gate run on record.
    if (!(gateMinutes > 0)) continue;
    gateReceipts.push({
      ts: at(25),
      issue,
      head_oid: `gate${issue}`,
      passed: true,
      duration_seconds: gateMinutes * 60,
    });
  }
  return { transitions, gateReceipts };
}

// The events of a ticket that went through test review: one TESTS_CHANGES_NEEDED row per
// entry of `changes` (its extra fields), then the approval.
function scGate2Timeline(issue, changes = []) {
  const start = Date.parse('2026-11-15T09:00:00Z') + issue * 3_600_000;
  const at = (minutes) => new Date(start + minutes * 60_000).toISOString().replace('.000Z', 'Z');
  const rows = [
    { event: 'PLAN_APPROVED', minutes: 0 },
    { event: 'RED_TESTS_READY', minutes: 10 },
  ];
  changes.forEach((extra, i) => {
    rows.push({ event: 'TESTS_CHANGES_NEEDED', minutes: 14 + i * 10, ...extra });
    rows.push({ event: 'RED_TESTS_READY', minutes: 20 + i * 10 });
  });
  rows.push({ event: 'TESTS_APPROVED', minutes: 24 + changes.length * 10 });
  return rows.map(({ minutes, ...rest }, i) => ({ seq: issue * 100 + i, ts: at(minutes), issue, ...rest }));
}

test('Scorecard counts repeat patterns per PR, so one compound PR is never a repeat', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const refundFiles = ['server/billing/refund.py'];
  const compound = [101, 102, 103, 104, 105, 106].map((n) =>
    scRecord(n, { prNumber: 900, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, changedFiles: refundFiles })
  );
  const one = computeScorecard(compound, { repoSlug: SC_REPO });
  assert.deepEqual(one.pitfallCandidates, []);
  assert.equal(one.singlePrBlips.length, 1);
  assert.deepEqual(one.singlePrBlips[0].prs, [900]);
  assert.equal(one.singlePrBlips[0].issues.length, 6);
  const blip = one.operatorBrief.find((c) => c.id === 'blip:area:billing::CODE_BUG::pr:900');
  assert.ok(blip, 'Expected a "do not promote" card for the single compound PR');
  assert.equal(blip.tierKey, 'do_not');
  assert.match(blip.title, /Do NOT promote/);
  assert.match(blip.evidence, /PR #900 closes 6 tickets/);

  // A second, separate PR with the same cause that changes the same file makes a card.
  // Both have a finding and the findings agree, so the card offers a rule.
  const two = [
    ...compound,
    scRecord(107, { prNumber: 901, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, changedFiles: refundFiles }),
  ];
  const transitions = [
    {
      event: 'ADV_CHANGES_NEEDED',
      issue: 101,
      pr: 900,
      origin: 'CODE_BUG',
      reason: 'Round 1: a refund retry skips the idempotency key',
    },
    {
      event: 'ADV_CHANGES_NEEDED',
      issue: 107,
      pr: 901,
      origin: 'CODE_BUG',
      reason: 'Refund path skips the idempotency key on retry',
    },
  ];
  const sc = computeScorecard(two, { repoSlug: SC_REPO, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const cand = sc.pitfallCandidates[0];
  assert.equal(cand.prCount, 2);
  assert.equal(cand.count, 2);
  assert.deepEqual(cand.prs, [900, 901]);
  assert.equal(cand.issues.length, 7);
  assert.equal(cand.evidenceBased, true);
  assert.equal(cand.evidence[0].source, 'transition');
  assert.match(cand.suggestedRule, /Refund path skips the idempotency key on retry/);
  assert.match(cand.suggestedRule, /PR #900, PR #901/);
  assert.equal(sc.singlePrBlips.length, 0);
  const ruleCard = sc.operatorBrief.find((c) => c.id === 'rule:area:billing::CODE_BUG::pr:900');
  assert.ok(ruleCard, 'A judgment-call finding becomes a compact area rule card');
  assert.equal(ruleCard.tier, 3);
  assert.match(ruleCard.action, /\[area:billing\]/);

  // With no finding on record no rule is offered: there is no generic rule text.
  const generic = computeScorecard(two, { repoSlug: SC_REPO });
  assert.equal(generic.pitfallCandidates[0].evidenceBased, false);
  assert.equal(generic.pitfallCandidates[0].suggestedRule, '');
  assert.equal(generic.pitfallCandidates[0].rec.verdict, 'analyze');

  // Findings of a kind a script can check are ranked as a fast deterministic check.
  const lintable = computeScorecard(two, {
    repoSlug: SC_REPO,
    transitions: transitions.map((tr) => ({ ...tr, reason: 'Config schema drifted from billing.yaml' })),
  });
  const checkCard = lintable.operatorBrief.find((c) => c.id === 'check:area:billing::CODE_BUG::pr:900');
  assert.ok(checkCard);
  assert.equal(checkCard.tier, 1);
  assert.equal(lintable.operatorBrief[0].id, checkCard.id);

  // Tickets with no pull request on record cannot be listed on a card, so they make none.
  const noPr = computeScorecard(
    [201, 202].map((n) => scRecord(n, { bounceOrigins: ['SPEC'], bounceCycles: 1, changedFiles: refundFiles })),
    { repoSlug: SC_REPO }
  );
  assert.deepEqual(noPr.pitfallCandidates, []);
});

test('Scorecard groups unlabeled tickets by an inferred area and recommends label-areas', async () => {
  const { computeScorecard, inferAreaSlug, resolveRecordArea } = await import(SCORECARD_MAIN);
  assert.equal(inferAreaSlug(['docs/guides/setup.md']), 'docs');
  assert.equal(inferAreaSlug(['web/src/App.tsx', 'web/src/app.css']), 'frontend');
  assert.equal(inferAreaSlug(['server/api/handler.py']), 'server');
  assert.equal(inferAreaSlug(['tests/unit/test_api.py']), 'server');
  assert.equal(inferAreaSlug(['tests/fixtures/data.bin']), 'tests');
  assert.equal(inferAreaSlug(['server/api/a.py', 'server/api/b.py', 'docs/a.md']), 'server');
  assert.equal(inferAreaSlug(['.github/workflows/ci.yml']), 'infra');
  assert.equal(inferAreaSlug(['src/x.unknown'], 'Add login button'), 'frontend');
  assert.equal(inferAreaSlug([], 'Fix database migration'), 'server');
  assert.equal(inferAreaSlug([], ''), '');
  assert.equal(resolveRecordArea({ area: 'area:billing', changedFiles: ['docs/a.md'] }), 'area:billing');
  assert.equal(resolveRecordArea({ area: 'unscoped', changedFiles: ['docs/a.md'] }), 'inferred:docs');
  assert.equal(resolveRecordArea({ area: '' }), 'unscoped');
  assert.equal(resolveRecordArea({ area: 'repo-wide' }, 'repo-wide'), 'repo-wide');

  const records = [
    scRecord(1, { area: 'unscoped', changedFiles: ['docs/guides/setup.md'] }),
    scRecord(2, { area: '', changedFiles: ['web/src/App.tsx'] }),
    scRecord(3, { area: 'repo-wide', changedFiles: ['server/api/handler.py'] }),
    scRecord(4, { area: '', title: 'Fix database migration' }),
    scRecord(5, { area: '', title: 'Misc' }),
  ];
  const sc = computeScorecard(records, { repoSlug: SC_REPO });
  const areas = sc.byArea.map((a) => a.area).sort();
  assert.deepEqual(areas, ['inferred:docs', 'inferred:frontend', 'inferred:server', 'unscoped']);
  assert.equal(sc.byArea.find((a) => a.area === 'inferred:server').tickets, 2);
  assert.deepEqual(
    { ...sc.areaLabelCoverage },
    {
      total: 5,
      labeled: 0,
      unlabeled: 5,
      unlabeledPct: 100,
      needsLabels: true,
      helper: 'coord_cli.py label-areas --json',
    }
  );
  const card = sc.operatorBrief.find((c) => c.id === 'area_labels');
  assert.ok(card);
  assert.equal(card.tierKey, 'wave_config');
  assert.match(card.action, /label-areas --json/);
  assert.match(card.action, /--apply/);

  // Half labeled is not "more than half unlabeled"; no card.
  const half = computeScorecard(
    [scRecord(1), scRecord(2), scRecord(3, { area: '' }), scRecord(4, { area: '' })],
    { repoSlug: SC_REPO }
  );
  assert.equal(half.areaLabelCoverage.unlabeledPct, 50);
  assert.equal(half.areaLabelCoverage.needsLabels, false);
  assert.equal(half.operatorBrief.find((c) => c.id === 'area_labels'), undefined);
});

test('Scorecard counts a captured human review escape even when the ticket never carried the flag', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const records = [scRecord(11, { prNumber: 77 }), scRecord(12, { prNumber: 78 })];
  const before = computeScorecard(records, { repoSlug: SC_REPO });
  assert.equal(before.kpis.humanEscapeRatePct, 0);
  assert.equal(before.kpis.cleanPassRatePct, 100);

  const humanEscapes = [
    {
      repo_slug: SC_REPO,
      pr: 77,
      issue: 0,
      source: 'auto_post_ready_comment',
      distilled: false,
      reviewer_comments: [{ author: 'repo-owner', body: 'Empty state crashes on a fresh install' }],
    },
  ];
  // A row written before classification existed still marks its ticket and still asks to
  // be turned into a guard, but it is not counted in the rate until it is classified.
  const unclassified = computeScorecard(records, { repoSlug: SC_REPO, humanEscapes });
  assert.equal(unclassified.kpis.humanEscapeRatePct, null, 'no rate while a row is unclassified');
  assert.equal(unclassified.kpis.humanEscapes.unclassified, 1);
  assert.equal(unclassified.kpis.cleanPassRatePct, 50);
  assert.ok(unclassified.operatorBrief.find((c) => c.id === 'undistilled_escapes'));

  humanEscapes[0].classification = 'escape';
  const after = computeScorecard(records, { repoSlug: SC_REPO, humanEscapes });
  assert.equal(after.kpis.humanEscapeRatePct, 50);
  assert.equal(after.kpis.cleanPassRatePct, 50);
  assert.equal(after.byArea[0].humanEscapeCount, 1);
  assert.ok(after.operatorBrief.find((c) => c.id === 'undistilled_escapes'));

  // Matching by ticket number works too, and a distilled escape needs no card.
  const byIssue = computeScorecard(records, {
    repoSlug: SC_REPO,
    humanEscapes: [
      { repo_slug: SC_REPO, pr: 0, issue: 12, distilled: true, classification: 'escape' },
    ],
  });
  assert.equal(byIssue.kpis.humanEscapeRatePct, 50);
  assert.equal(byIssue.operatorBrief.find((c) => c.id === 'undistilled_escapes'), undefined);

  // An escape recorded for another repository is ignored.
  const other = computeScorecard(records, {
    repoSlug: SC_REPO,
    humanEscapes: [{ ...humanEscapes[0], repo_slug: 'acme-org/other' }],
  });
  assert.equal(other.kpis.humanEscapeRatePct, 0);
});

test('Scorecard detects Gate 2 churn and recommends a hygiene check or one checklist bullet', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const records = [
    scRecord(21, { area: 'area:server', testRounds: 1 }),
    scRecord(22, { area: 'area:server', testRounds: 2 }),
    scRecord(23, { area: 'area:server', testRounds: 1 }),
    scRecord(24, { area: 'area:server' }),
    scRecord(25, { area: 'area:docs' }),
  ];
  // Tickets 21 to 23 each got one request for test changes; 24 and 25 left test review
  // with none.
  const timelines = (extraOf) =>
    [21, 22, 23, 24, 25].flatMap((issue) => scGate2Timeline(issue, issue <= 23 ? [extraOf(issue)] : []));
  const missingAc = timelines((issue) => ({
    test_category: 'MISSING_AC',
    reason: `Ticket ${issue}: no test for the empty-list acceptance criterion`,
  }));
  const sc = computeScorecard(records, { repoSlug: SC_REPO, transitions: missingAc });
  assert.equal(sc.kpis.gate2CleanPct, 40);
  assert.equal(sc.gate2Churn.detected, true);
  assert.equal(sc.gate2Churn.evaluated, 5);
  assert.equal(sc.gate2Churn.churned, 3);
  assert.deepEqual(sc.gate2Churn.issues, [21, 22, 23]);
  assert.equal(sc.gate2Churn.topOrigin, 'MISSING_AC');
  assert.equal(sc.gate2Churn.topArea, 'area:server');
  assert.equal(sc.gate2Churn.recommendationKind, 'checklist');
  assert.match(sc.gate2Churn.recommendation, /\[area:server\] Gate 2 checklist bullet/);
  assert.equal(sc.gate2Churn.reasons.length, 3);
  assert.match(sc.gate2Churn.reasons[0].text, /empty-list acceptance criterion/);
  const card = sc.operatorBrief.find((c) => c.id === 'gate2_churn');
  assert.ok(card);
  assert.equal(card.tierKey, 'pitfall_rule');
  assert.match(card.title, /Only 40% of tickets left Gate 2 test review with no change requested \(2 of 5\)/);
  assert.match(card.evidence, /3 of 5 tickets needed test changes/);
  assert.match(card.evidence, /#23: Ticket 23: no test/);

  // Mechanical findings point at a fast script, ranked in the first tier.
  const mockDrift = timelines(() => ({ test_category: 'MOCK_DRIFT', reason: 'Mock returns a field the API dropped' }));
  const drift = computeScorecard(records, { repoSlug: SC_REPO, transitions: mockDrift });
  assert.equal(drift.gate2Churn.recommendationKind, 'hygiene_check');
  assert.match(drift.gate2Churn.recommendation, /fast test-file hygiene check/);
  assert.equal(drift.operatorBrief.find((c) => c.id === 'gate2_churn').tierKey, 'deterministic_check');

  // Under four evaluated tickets there is too little data to call it a pattern.
  const few = computeScorecard(records.slice(0, 3), {
    repoSlug: SC_REPO,
    transitions: missingAc.filter((tr) => tr.issue <= 23),
  });
  assert.equal(few.kpis.gate2CleanPct, 0);
  assert.equal(few.gate2Churn.detected, false);
  assert.equal(few.gate2Churn.recommendation, '');
  assert.equal(few.operatorBrief.find((c) => c.id === 'gate2_churn'), undefined);

  // 60% or better is healthy. With no transition records at all the rate is read from
  // the history rows.
  const healthy = computeScorecard(
    [scRecord(31, { testRounds: 1 }), scRecord(32), scRecord(33), scRecord(34)],
    { repoSlug: SC_REPO }
  );
  assert.equal(healthy.kpis.gate2CleanPct, 75);
  assert.equal(healthy.gate2Churn.detected, false);
});

function bloatedPitfalls(bullets = 36) {
  const lines = ['# Repository Review Pitfalls', '', '## Legacy notes'];
  for (let i = 1; i <= bullets; i += 1) lines.push(`- Old story number ${i} about one pull request`);
  return `${lines.join('\n')}\n`;
}

test('Pitfalls budget: audit counts, area-tagged promotion, and blocking when over budget', async () => {
  const {
    auditPitfallsText,
    promotePitfallRule,
    pitfallSectionHeading,
    computeScorecard,
    executeOperatorAction,
    PITFALL_MAX_BULLETS,
    PITFALL_MAX_BYTES,
  } = await import(SCORECARD_MAIN);
  assert.equal(PITFALL_MAX_BULLETS, 35);
  assert.equal(PITFALL_MAX_BYTES, 12 * 1024);

  const text = [
    '# Repository Review Pitfalls',
    '',
    '## [area:billing] Billing',
    '- Always pass the idempotency key',
    '- Webhook retries reuse the event id [area:webhooks]',
    '## Legacy',
    '- A bullet with no tag',
    '## Repo-wide',
    '- Applies everywhere',
    '',
  ].join('\n');
  const health = auditPitfallsText(text);
  assert.equal(health.bulletCount, 4);
  assert.equal(health.untaggedBullets, 1);
  assert.deepEqual(health.byAreaCounts, { billing: 1, global: 1, untagged: 1, webhooks: 1 });
  assert.equal(health.byteSize, Buffer.byteLength(text, 'utf-8'));
  assert.equal(health.status, 'healthy');
  assert.equal(auditPitfallsText('').bulletCount, 0);
  assert.equal(auditPitfallsText(bloatedPitfalls(35)).status, 'healthy');
  assert.equal(auditPitfallsText(bloatedPitfalls(36)).status, 'bloated');
  const fat = `## [area:x] X\n- ${'long words '.repeat(1200)}\n`;
  assert.equal(auditPitfallsText(fat).bulletCount, 1);
  assert.equal(auditPitfallsText(fat).status, 'bloated');

  assert.deepEqual(pitfallSectionHeading('area:webhooks'), {
    slug: 'webhooks',
    heading: '## [area:webhooks] Webhooks',
  });
  assert.equal(pitfallSectionHeading('inferred:docs').heading, '## [area:docs] Docs');
  assert.equal(pitfallSectionHeading('repo-wide').heading, '## [area:global] Repo-wide');

  const sc = computeScorecard([scRecord(1)], { repoSlug: SC_REPO, pitfallsText: bloatedPitfalls(36) });
  assert.equal(sc.pitfallHealth.status, 'bloated');
  assert.equal(sc.pitfallHealth.bulletCount, 36);
  assert.equal(sc.pitfallHealth.untaggedBullets, 36);
  const doNot = sc.operatorBrief.find((c) => c.id === 'pitfalls_bloated');
  assert.ok(doNot);
  assert.equal(doNot.tierKey, 'do_not');
  assert.equal(doNot.actionKey, 'compact_pitfalls');
  assert.match(doNot.evidence, /36 bullets/);
  assert.equal(computeScorecard([scRecord(1)], { repoSlug: SC_REPO }).pitfallHealth, null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-pitfall-budget-'));
  try {
    const pitfallsPath = path.join(tmpDir, '.agents', 'coordinator', 'review-pitfalls.md');
    const first = promotePitfallRule({
      repoRoot: tmpDir,
      area: 'inferred:docs',
      origin: 'SPEC',
      ruleText: 'Link every new guide from the index page',
      issues: [5, 6],
    });
    assert.equal(first.ok, true);
    assert.equal(first.passive, true);
    assert.equal(first.areaTag, '[area:docs]');
    assert.equal(first.pitfallHealth.untaggedBullets, 0);
    assert.equal(
      fs.existsSync(pitfallsPath),
      false,
      'Board promotePitfallRule must stay passive and never write review-pitfalls.md'
    );
    assert.match(
      first.suggestedBullet,
      /- \*\*\[SPEC\]\*\* Link every new guide from the index page \(from #5, #6\)/
    );

    // Over budget: pre-flight refuses new rules and leaves the file untouched.
    fs.mkdirSync(path.dirname(pitfallsPath), { recursive: true });
    const bloated = bloatedPitfalls(36);
    fs.writeFileSync(pitfallsPath, bloated);
    const blocked = promotePitfallRule({ repoRoot: tmpDir, area: 'area:billing', ruleText: 'One more rule' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.reason, 'pitfalls_bloated');
    assert.match(blocked.error, /Compact & Graduate Pitfalls/);
    assert.equal(fs.readFileSync(pitfallsPath, 'utf8'), bloated);

    const sent = [];
    const snap = {
      repo: { repoSlug: SC_REPO, repoRoot: tmpDir, ghCli: 'gh' },
      swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
      tickets: [],
      daemons: [],
    };
    const ctx = { snap, sendToConversation: (convId, msg) => sent.push(msg) };
    const viaAction = await executeOperatorAction(
      { action: 'promote_pitfall', area: 'area:billing', origin: 'CODE_BUG', ruleText: 'One more rule' },
      ctx
    );
    assert.equal(viaAction.ok, false);
    assert.equal(viaAction.blocked, true);
    assert.equal(fs.readFileSync(pitfallsPath, 'utf8'), bloated);

    const compact = await executeOperatorAction({ action: 'compact_pitfalls' }, ctx);
    assert.equal(compact.ok, true);
    assert.equal(compact.state, 'requested');
    assert.equal(compact.pitfallHealth.bulletCount, 36);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Compact & Graduate Pitfalls/);
    assert.match(sent[0], /36 bullets/);
    assert.match(sent[0], /36 without an \[area:\*\] tag/);
    assert.match(sent[0], /Finish under 35 bullets and 10 KiB/);
    assert.match(sent[0], /pitfalls --audit --json/);

    // Explicit force override on pre-flight still leaves disk untouched (passive board).
    const forced = promotePitfallRule({
      repoRoot: tmpDir,
      area: 'area:billing',
      ruleText: 'One more rule',
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(fs.readFileSync(pitfallsPath, 'utf8'), bloated);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scorecard stops raising a slow scoped-gate alert once recent receipts show it is fast', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const slow = (issue) => scRecord(issue, { area: 'area:docs', changedFiles: ['docs/guides/a.md'] });
  const records = [slow(41), slow(42)];
  // Each ticket's build held one full local gate run of 4 minutes.
  const own = scGateRecords({ 41: 4, 42: 4 });
  const run = (opts = {}) =>
    computeScorecard(records, {
      repoSlug: SC_REPO,
      transitions: own.transitions,
      ...opts,
      gateReceipts: [...own.gateReceipts, ...(opts.gateReceipts || [])],
    });
  const receipt = (minute, seconds, extra = {}) => ({
    ts: `2026-11-15T13:${String(minute).padStart(2, '0')}:00Z`,
    issue: 43,
    head_oid: `sha${minute}`,
    passed: true,
    duration_seconds: seconds,
    changed_files: ['docs/guides/b.md'],
    ...extra,
  });
  const scopedGates = { 'docs/**': 'npm run lint:docs' };

  const alert = run();
  const bottleneck = alert.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE');
  assert.ok(bottleneck);
  assert.equal(bottleneck.prefix, 'docs');
  assert.deepEqual(alert.latencyResolved, []);
  const scopeCard = alert.operatorBrief.find((c) => c.id === 'latency:scoped_gate:docs');
  assert.ok(scopeCard);
  assert.equal(scopeCard.tierKey, 'wave_config');
  assert.match(scopeCard.action, /scoped_gates entry for "docs\/\*\*"/);
  assert.match(scopeCard.risk, /audit-ci-parity/);

  const fixed = run({
    scopedGates,
    gateReceipts: [receipt(1, 40), receipt(2, 50), receipt(3, 60)],
  });
  assert.equal(fixed.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE'), undefined);
  assert.equal(fixed.latencyResolved.length, 1);
  assert.equal(fixed.latencyResolved[0].status, 'verified_fast');
  assert.equal(fixed.latencyResolved[0].scopedGate, 'docs/**');
  assert.equal(fixed.latencyResolved[0].recentRuns, 3);
  assert.equal(fixed.latencyResolved[0].recentMedianMinutes, 0.8);
  assert.deepEqual(
    [
      fixed.latencyResolved[0].medianMinutes,
      fixed.latencyResolved[0].p90Minutes,
      fixed.latencyResolved[0].sampleCount,
    ],
    [4, 4, 2]
  );
  assert.ok(!('recentAvgMinutes' in fixed.latencyResolved[0]));
  assert.ok(!('avgMinutes' in fixed.latencyResolved[0]));
  const stale = fixed.operatorBrief.find((c) => c.id === 'stale:latency:scoped_gate:docs');
  assert.ok(stale);
  assert.equal(stale.tierKey, 'do_not');
  assert.match(stale.title, /already fixed/);

  // Two receipts are not enough proof.
  const two = run({
    scopedGates,
    gateReceipts: [receipt(1, 40), receipt(2, 50)],
  });
  assert.ok(two.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE'));
  // Fast receipts with no scoped gate for the path do not count.
  const noGate = run({
    gateReceipts: [receipt(1, 40), receipt(2, 50), receipt(3, 60)],
  });
  assert.ok(noGate.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE'));
  // Recent runs that are still slow keep the alert.
  const stillSlow = run({
    scopedGates,
    gateReceipts: [receipt(1, 200), receipt(2, 210), receipt(3, 220)],
  });
  assert.ok(stillSlow.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE'));
  // Failed runs and runs for other paths are left out.
  const mixed = run({
    scopedGates,
    gateReceipts: [
      receipt(1, 40),
      receipt(2, 50),
      receipt(3, 30, { passed: false }),
      receipt(4, 30, { changed_files: ['server/api/a.py'] }),
    ],
  });
  assert.ok(mixed.latencyBottlenecks.find((b) => b.kind === 'SCOPED_VERIFY_GATE'));
});

test('Operator Action Brief ranks at most five complete cards and keeps room for "do not" advice', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const blindSpot = {
    pattern: 'docs/**',
    prefix: 'docs',
    test_file: 'tests/test_doc_links.py',
    reference: 'docs/guides',
    command: 'npm run lint:docs',
    fix: 'Add "pytest tests/test_doc_links.py" to the docs/** scoped gate.',
  };
  const slowReceipts = [1, 2, 3].map((m) => ({
    ts: `2026-11-15T14:0${m}:00Z`,
    issue: 60 + m,
    passed: true,
    duration_seconds: 120,
    gate_cmd_seconds: 90,
    changed_files: ['server/api/a.py'],
  }));
  const records = [
    // Two separate PRs bounced for the same reason, in tickets with no area label.
    scRecord(51, { area: '', changedFiles: ['server/api/a.py'], prNumber: 501, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, testRounds: 1 }),
    scRecord(52, { area: '', changedFiles: ['server/api/b.py'], prNumber: 502, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, testRounds: 1 }),
    scRecord(53, { area: '', changedFiles: ['server/api/c.py'], testRounds: 1 }),
    scRecord(54, { area: '', changedFiles: ['server/api/d.py'] }),
    // One compound PR that bounced once.
    scRecord(55, { area: 'area:mobile', prNumber: 503, bounceOrigins: ['SPEC'], bounceCycles: 1 }),
    scRecord(56, { area: 'area:mobile', prNumber: 503, bounceOrigins: ['SPEC'], bounceCycles: 1 }),
  ];
  const sc = computeScorecard(records, {
    repoSlug: SC_REPO,
    pitfallsText: bloatedPitfalls(40),
    gateReceipts: slowReceipts,
    scopedGateBlindSpots: [blindSpot],
    humanEscapes: [{ repo_slug: SC_REPO, pr: 501, issue: 51, distilled: false }],
  });
  assert.deepEqual(sc.slowGate, { medianSeconds: 90, p90Seconds: 90, runs: 3 });
  assert.deepEqual(sc.scopedGateBlindSpots, [blindSpot]);
  const brief = sc.operatorBrief;
  assert.equal(brief.length, 5);
  assert.deepEqual(brief.map((c) => c.rank), [1, 2, 3, 4, 5]);
  for (const c of brief) {
    for (const field of ['id', 'title', 'tierLabel', 'evidence', 'action', 'impact', 'risk']) {
      assert.equal(typeof c[field], 'string', `card ${c.id} is missing ${field}`);
      assert.ok(c[field].length > 0, `card ${c.id} has an empty ${field}`);
    }
    assert.equal(c.score, undefined);
  }
  // Tiers never go backwards down the list.
  const tiers = brief.map((c) => c.tier);
  assert.deepEqual(tiers, [...tiers].sort((a, b) => a - b));
  assert.equal(brief[0].id, 'blind_spot:docs/**');
  assert.equal(brief[0].tier, 1);
  assert.match(brief[0].tierLabel, /Fast Deterministic Check/);
  assert.equal(brief[0].action, blindSpot.fix);
  const doNots = brief.filter((c) => c.tierKey === 'do_not');
  assert.equal(doNots.length, 2);
  assert.equal(doNots[0].id, 'pitfalls_bloated');
  assert.match(doNots[0].tierLabel, /Do NOT Promote \/ Do NOT Add to Default verify-gate/);
  // While the file is over budget, no card asks for another prose rule.
  assert.equal(brief.find((c) => c.id.startsWith('rule:')), undefined);
  assert.equal(brief.find((c) => c.id === 'undistilled_escapes'), undefined);

  // With nothing else to say, the slow-gate warning is shown on its own.
  const quiet = computeScorecard([scRecord(71), scRecord(72)], {
    repoSlug: SC_REPO,
    pitfallsText: '## [area:billing] Billing\n- One rule\n',
    gateReceipts: slowReceipts,
  });
  assert.deepEqual(quiet.operatorBrief.map((c) => c.id), ['slow_default_gate']);
  assert.equal(quiet.operatorBrief[0].title, 'Do NOT add slow suites to the default verify-gate');
  assert.match(quiet.operatorBrief[0].evidence, /a median of 90s \(p90 90s, n=3\) over its last passing runs/);
  assert.match(quiet.operatorBrief[0].action, /path_gates/);
  // A fast gate and a clean history produce an empty brief.
  const clean = computeScorecard([scRecord(71), scRecord(72)], { repoSlug: SC_REPO });
  assert.deepEqual(clean.operatorBrief, []);
  assert.equal(clean.slowGate, null);
});

test('Demo Mode Scorecard shows the brief, a bloated pitfalls file, Gate 2 churn, and a slow-gate warning', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const {
    DEMO_LEDGER_RECORDS,
    DEMO_REPO_INFO,
    DEMO_HUMAN_ESCAPES,
    DEMO_CI_FAILURES,
    DEMO_SCORECARD_EXTRAS,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs'));
  const sc = computeScorecard(DEMO_LEDGER_RECORDS, {
    repoSlug: DEMO_REPO_INFO.repoSlug,
    humanEscapes: DEMO_HUMAN_ESCAPES,
    ciFailures: DEMO_CI_FAILURES,
    ...DEMO_SCORECARD_EXTRAS,
  });
  assert.equal(sc.pitfallHealth.status, 'bloated');
  assert.ok(sc.pitfallHealth.bulletCount > 35);
  assert.equal(sc.gate2Churn.detected, true);
  assert.ok(sc.kpis.gate2CleanPct < 65);
  assert.ok(sc.gate2Churn.reasons.length > 0);
  assert.ok(sc.slowGate && sc.slowGate.medianSeconds >= 60);
  assert.equal(sc.scopedGateBlindSpots.length, 1);
  assert.ok(sc.operatorBrief.length >= 3 && sc.operatorBrief.length <= 5);
  const titles = sc.operatorBrief.map((c) => c.title);
  assert.ok(titles.includes('Do NOT add slow suites to the default verify-gate'), titles.join(' | '));
  assert.ok(sc.operatorBrief.some((c) => c.id === 'pitfalls_bloated'));
  assert.ok(sc.operatorBrief.some((c) => c.id === 'gate2_churn'));
  assert.ok(sc.operatorBrief.some((c) => c.tier === 1));
});

test('buildRepoScorecard and the --scorecard CLI mode read the same repo files as the board', async () => {
  const { LedgerStore, buildRepoScorecard, runScorecardCli } = await import(SCORECARD_MAIN);
  const { execFileSync } = await import('node:child_process');
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-scorecard-cli-')));
  try {
    const coordDir = path.join(tmpDir, '.agents', 'coordinator');
    fs.mkdirSync(path.join(coordDir, 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
    );
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify({ scoped_gates: { 'docs/**': 'npm run lint:docs' } })
    );
    fs.writeFileSync(path.join(coordDir, 'review-pitfalls.md'), bloatedPitfalls(37));
    fs.writeFileSync(
      path.join(coordDir, 'runtime', 'transitions.jsonl'),
      [81, 82, 83]
        .map((issue) =>
          JSON.stringify({
            ts: '2026-11-15T10:00:00Z',
            issue,
            event: 'TESTS_CHANGES_NEEDED',
            origin: 'RACE_CLOCK',
            reason: 'Test sleeps on the wall clock',
            agent: `test-rev-${issue}`,
          })
        )
        .join('\n') + '\n'
    );

    const ledgerFile = path.join(tmpDir, 'ledger.jsonl');
    const store = new LedgerStore({ ledgerPath: ledgerFile });
    store.recordSnapshot({
      repoSlug: SC_REPO,
      nowMs: Date.parse('2026-11-15T12:00:00Z'),
      tickets: [81, 82, 83, 84].map((issue) => ({
        issue,
        title: `Ticket ${issue}`,
        epic: 'area:server',
        gate: 6,
        merged: true,
        testRound: issue === 84 ? 0 : 1,
        pr: { number: 800 + issue },
      })),
    });
    const stored = store.getTicketRecords({ repoSlug: SC_REPO });
    assert.equal(stored.length, 4);
    assert.deepEqual(stored.map((r) => r.prNumber).sort(), [881, 882, 883, 884]);
    // The PR number survives a reload from disk.
    assert.equal(
      new LedgerStore({ ledgerPath: ledgerFile }).getTicketRecords({ repoSlug: SC_REPO })[0].prNumber > 0,
      true
    );

    const direct = buildRepoScorecard({ repoRoot: tmpDir, repoSlug: SC_REPO, records: stored });
    assert.equal(direct.pitfallHealth.bulletCount, 37);
    assert.equal(direct.pitfallHealth.status, 'bloated');
    assert.equal(direct.kpis.trackedTickets, 4);
    // With no repo directory nothing is read from disk.
    assert.equal(buildRepoScorecard({ repoSlug: SC_REPO, records: stored }).pitfallHealth, null);

    const blindSpotsFile = path.join(tmpDir, 'blind.json');
    fs.writeFileSync(
      blindSpotsFile,
      JSON.stringify([
        {
          pattern: 'docs/**',
          prefix: 'docs',
          test_file: 'tests/test_doc_links.py',
          reference: 'docs/guides',
          command: 'npm run lint:docs',
          fix: 'Add the test to the scoped gate.',
        },
      ])
    );
    const viaFn = runScorecardCli({ repoDir: tmpDir, ledgerFile, blindSpotsFile });
    assert.equal(viaFn.ok, true);
    assert.equal(viaFn.repo.repoSlug, SC_REPO);
    assert.equal(viaFn.window, 'all');
    assert.equal(viaFn.kpis.trackedTickets, 4);
    assert.equal(viaFn.scopedGateBlindSpots.length, 1);
    assert.equal(viaFn.pitfallHealth.bulletCount, 37);
    assert.equal(runScorecardCli({ repoDir: tmpDir, ledgerFile, window: 'last20' }).window, 'last20');
    assert.deepEqual(
      runScorecardCli({ repoDir: tmpDir, ledgerFile, blindSpotsFile: path.join(tmpDir, 'missing.json') })
        .scopedGateBlindSpots,
      []
    );

    // The same thing as a process, the way `coord_cli.py scorecard` calls it.
    const out = execFileSync(
      process.execPath,
      [SCORECARD_MAIN, '--scorecard', '--repo-dir', tmpDir, '--window', 'last20', '--ledger-file', ledgerFile, '--blind-spots-file', blindSpotsFile],
      {
        encoding: 'utf8',
        env: { ...process.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(tmpDir, 'data') },
        timeout: 30000,
      }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.window, 'last20');
    assert.equal(parsed.repo.repoSlug, SC_REPO);
    assert.equal(parsed.kpis.trackedTickets, 4);
    assert.equal(parsed.pitfallHealth.status, 'bloated');
    assert.equal(parsed.operatorBrief[0].id, 'blind_spot:docs/**');
    assert.deepEqual(parsed.operatorBrief.map((c) => c.id), viaFn.operatorBrief.map((c) => c.id));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scorecard UI renders the Operator Action Brief, health pills, and recorded reasons', () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'styles.css'), 'utf8');
  for (const label of [
    "Operator Action Brief (Do / Don't)",
    'What We Saw',
    'Recommended Action',
    'Expected Impact',
    'Why Not the Alternative',
    'Findings',
    'Compact First',
  ]) {
    assert.ok(appJs.includes(label), `Expected "${label}" in app.js`);
  }
  assert.match(appJs, /data-brief-action="compact_pitfalls"/);
  assert.match(appJs, /querySelectorAll\('\[data-brief-action\]'\)/);
  assert.match(appJs, /scorecard\.operatorBrief|operatorBrief/);
  assert.match(appJs, /pitfallHealth/);
  assert.match(appJs, /gate2Churn/);
  assert.match(appJs, /areaLabelCoverage/);
  for (const cls of ['.operator-brief', '.brief-card', '.brief-row', '.brief-label']) {
    assert.ok(stylesCss.includes(cls), `Expected ${cls} in styles.css`);
  }
});

test('renderScorecard draws the Operator Action Brief from the demo Scorecard and wires the compact action', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const demo = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs'));
  const sc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(scMatch, 'Expected renderScorecard in app.js');

  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const listeners = [];
  const dispatched = [];
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      const attr = /^\[([a-z-]+)\]$/.exec(sel)?.[1];
      if (!attr) return [];
      return [...root.innerHTML.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map((m) => ({
        getAttribute: (name) => (name === attr ? m[1] : null),
        addEventListener: (ev, cb) => listeners.push({ attr, value: m[1], ev, cb }),
      }));
    },
    querySelector: () => null,
  };
  const uiState = {
    activeView: 'scorecard',
    lastScorecard: sc,
    scorecardWindow: 'all',
    scorePanelsExpanded: {},
  };
  const render = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'linkifyRepoRefs',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${scMatch[0]}; return renderScorecard;`
  )(
    { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
    uiState,
    escFn,
    (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`,
    (u) => u || '#',
    () => 'https://github.com/acme-org/widget-api',
    (txt) => escFn(txt),
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async (payload) => {
      dispatched.push(payload);
      return true;
    },
    () => {}
  );

  render();
  const html = root.innerHTML;
  assert.match(html, /Operator Action Brief \(Do \/ Don(?:'|&#39;)t\)/);
  for (const label of ['What We Saw', 'Recommended Action', 'Expected Impact', 'Why Not the Alternative']) {
    assert.ok(html.includes(label), `Expected "${label}" in the rendered Scorecard`);
  }
  assert.equal((html.match(/class="brief-card[ "]/g) || []).length, sc.operatorBrief.length);
  assert.match(html, /Do NOT add slow suites to the default verify-gate/);
  assert.match(html, /Do NOT Add to Default verify-gate/);
  for (const card of sc.operatorBrief) {
    assert.ok(html.includes(escFn(card.title)), `Expected card title "${card.title}"`);
  }
  // The compact button posts the passive operator action; nothing is sent on a timer.
  const compact = listeners.find((l) => l.attr === 'data-brief-action' && l.value === 'compact_pitfalls');
  assert.ok(compact, 'Expected a Compact & Graduate button');
  assert.equal(dispatched.length, 0);
  await compact.cb();
  assert.deepEqual(dispatched, [{ action: 'compact_pitfalls' }]);

  // A Scorecard from an older sidecar, with none of the new fields, still renders.
  const { operatorBrief, gate2Churn, pitfallHealth, areaLabelCoverage, ...legacy } = sc;
  uiState.lastScorecard = legacy;
  render();
  assert.doesNotMatch(root.innerHTML, /Operator Action Brief/);
  assert.match(root.innerHTML, /Stage Latency/);
});

// ---------------------------------------------------------------------------
// v0.3.13: one recommendation per Scorecard item, and actions on every brief card
// ---------------------------------------------------------------------------

test('Every Scorecard item carries its own verdict, reason, and matching action', async () => {
  const { computeScorecard, REC_VERDICTS } = await import(SCORECARD_MAIN);
  assert.deepEqual(Object.keys(REC_VERDICTS), ['do', 'blocked', 'analyze', 'watch', 'dont', 'done']);

  // Repeat-pitfall candidates: five different situations, five different verdicts.
  // Pull requests of one labelled area change one shared file.
  const bounce = (issue, area, prNumber, origin) =>
    scRecord(issue, {
      area,
      prNumber,
      bounceOrigins: [origin],
      bounceCycles: 1,
      changedFiles: area.startsWith('area:') ? [`server/${area.slice(5)}/core.py`] : [],
    });
  const records = [
    bounce(1, 'area:billing', 11, 'CODE_BUG'),
    bounce(2, 'area:billing', 12, 'CODE_BUG'),
    bounce(3, 'area:search', 13, 'SPEC'),
    bounce(4, 'area:search', 14, 'SPEC'),
    bounce(5, 'area:auth', 15, 'WEAK_TESTS'),
    bounce(6, 'area:auth', 16, 'WEAK_TESTS'),
    bounce(7, 'repo-wide', 17, 'PLAN'),
    bounce(8, 'repo-wide', 18, 'PLAN'),
    bounce(9, 'area:mobile', 19, 'SPEC'),
    bounce(10, 'area:mobile', 19, 'SPEC'),
  ];
  const transitions = [
    { event: 'ADV_CHANGES_NEEDED', issue: 1, pr: 11, origin: 'CODE_BUG', reason: 'Config schema drifted from billing.yaml' },
    { event: 'ADV_CHANGES_NEEDED', issue: 2, pr: 12, origin: 'CODE_BUG', reason: 'Round 1: config schema drifted from billing.yaml again' },
    { event: 'ADV_CHANGES_NEEDED', issue: 5, pr: 15, origin: 'WEAK_TESTS', reason: 'No test for an expired session' },
    { event: 'ADV_CHANGES_NEEDED', issue: 6, pr: 16, origin: 'WEAK_TESTS', reason: 'The expired session path has no test' },
    { event: 'ADV_CHANGES_NEEDED', issue: 7, pr: 17, origin: 'PLAN', reason: 'Plan left out the rollback step' },
    { event: 'ADV_CHANGES_NEEDED', issue: 8, pr: 18, origin: 'PLAN', reason: 'The rollback step is missing from the plan' },
  ];
  const sc = computeScorecard(records, { repoSlug: SC_REPO, transitions });
  const byKey = Object.fromEntries(sc.pitfallCandidates.map((c) => [c.key, c]));
  const billing = byKey['area:billing::CODE_BUG::pr:11'].rec;
  assert.equal(billing.verdict, 'do');
  assert.equal(billing.actionKey, 'graduate_pitfall');
  assert.equal(billing.label, '✅ Do it');
  assert.match(billing.why, /a script can check it/);
  const search = byKey['area:search::SPEC::pr:13'].rec;
  assert.equal(search.verdict, 'analyze');
  assert.equal(search.actionKey, 'analyze_item');
  assert.match(search.why, /asked for changes/i);
  assert.match(search.why, /not written down/i);
  assert.match(search.why, /review comment/i);
  assert.doesNotMatch(search.why, /no finding on record/i);
  assert.match(search.why, /PR #13, PR #14/);
  const auth = byKey['area:auth::WEAK_TESTS::pr:15'].rec;
  assert.equal(auth.verdict, 'do');
  assert.equal(auth.actionKey, 'promote_pitfall');
  assert.match(auth.why, /\[area:auth\] bullet/);
  const loose = byKey['repo-wide::PLAN::pr:17'].rec;
  assert.equal(loose.verdict, 'analyze');
  assert.match(loose.why, /share no area/);
  assert.equal(sc.singlePrBlips.length, 1);
  assert.equal(sc.singlePrBlips[0].rec.verdict, 'dont');
  assert.match(sc.singlePrBlips[0].rec.why, /one event, not a repeat/);
  // "Do it" items are listed first.
  assert.deepEqual(sc.pitfallCandidates.map((c) => c.rec.verdict), ['do', 'do', 'analyze', 'analyze']);
  assert.deepEqual(sc.recommendationSummary.pitfalls, { do: 2, blocked: 0, analyze: 2, watch: 0, dont: 1, done: 0 });
  // The brief only promotes items that are ready to act on.
  const briefIds = sc.operatorBrief.map((c) => c.id);
  assert.ok(briefIds.includes('check:area:billing::CODE_BUG::pr:11'));
  assert.ok(briefIds.includes('rule:area:auth::WEAK_TESTS::pr:15'));
  assert.equal(briefIds.some((id) => id.includes('area:search') || id.includes('repo-wide')), false);

  // Over budget, a judgment rule is blocked until the file is compacted.
  const bloated = computeScorecard(records, { repoSlug: SC_REPO, transitions, pitfallsText: bloatedPitfalls(40) });
  const authBlocked = bloated.pitfallCandidates.find((c) => c.key === 'area:auth::WEAK_TESTS::pr:15').rec;
  assert.equal(authBlocked.verdict, 'blocked');
  assert.equal(authBlocked.actionKey, 'compact_pitfalls');
  assert.equal(bloated.pitfallCandidates.find((c) => c.key === 'area:billing::CODE_BUG::pr:11').rec.verdict, 'do');

  // Once analysis was requested, the item says so and offers no second button.
  const asked = computeScorecard(records, {
    repoSlug: SC_REPO,
    transitions,
    promotedKeys: ['analyze:area:search::SPEC::pr:13'],
  });
  const askedRec = asked.pitfallCandidates.find((c) => c.key === 'area:search::SPEC::pr:13').rec;
  assert.equal(askedRec.verdict, 'analyze');
  assert.equal(askedRec.requested, true);
  assert.equal(askedRec.actionKey, '');
  assert.match(askedRec.why, /Analysis was requested/);
});

test('Latency, CI failure, and human escape items each get a verdict', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const records = [
    scRecord(1, { area: 'area:docs', changedFiles: ['docs/a.md'] }),
    scRecord(2, { area: 'area:docs', changedFiles: ['docs/b.md'] }),
    scRecord(3, { area: 'area:ops', changedFiles: ['ops/deploy.sh'] }),
    scRecord(4, { area: 'area:billing', prNumber: 41, advRounds: 3, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, changedFiles: ['server/billing/refund.py'] }),
    scRecord(5, { area: 'area:billing', prNumber: 42, advRounds: 3, bounceOrigins: ['CODE_BUG'], bounceCycles: 1, changedFiles: ['server/billing/refund.py'] }),
    scRecord(6, { area: 'area:search', advRounds: 3 }),
    scRecord(7, { area: 'area:search', advRounds: 3 }),
  ];
  // Local gate runs of 4, 4 and 7 minutes for the first three tickets. Tickets 4 to 7
  // have no gate run on record and took three adversarial rounds each.
  const runtime = scGateRecords({ 1: 4, 2: 4, 3: 7, 4: 0, 5: 0, 6: 0, 7: 0 }, { 4: 2, 5: 2, 6: 2, 7: 2 });
  const sc = computeScorecard(records, { repoSlug: SC_REPO, ...runtime });
  const lat = Object.fromEntries(sc.latencyBottlenecks.map((b) => [b.key, b]));
  assert.equal(lat['latency:scoped_gate:docs'].rec.verdict, 'do');
  assert.equal(lat['latency:scoped_gate:docs'].rec.actionKey, 'propose_scoped_gate');
  assert.equal(lat['latency:scoped_gate:ops'].rec.verdict, 'watch');
  assert.match(lat['latency:scoped_gate:ops'].rec.why, /Only one ticket/);
  // Waiting between steps cannot be measured from the records, so no item is built on it.
  assert.equal(lat['latency:idle_handoff'], undefined);
  // Review churn already covered by a repeat-pitfall item is not acted on twice.
  assert.equal(lat['latency:gate4_churn:area:billing'].rec.verdict, 'dont');
  assert.match(lat['latency:gate4_churn:area:billing'].rec.why, /Act there once/);
  assert.equal(lat['latency:gate4_churn:area:search'].rec.verdict, 'watch');
  const order = sc.latencyBottlenecks.map((b) => b.rec.verdict);
  assert.deepEqual(order, [...order].sort((a, b) => ['do', 'blocked', 'analyze', 'watch', 'dont', 'done'].indexOf(a) - ['do', 'blocked', 'analyze', 'watch', 'dont', 'done'].indexOf(b)));
  assert.equal(order[0], 'do');
  assert.deepEqual(sc.recommendationSummary.latency, { do: 1, blocked: 0, analyze: 0, watch: 2, dont: 1, done: 0 });
  // The brief leaves out latency items that are not ready to act on.
  assert.ok(sc.operatorBrief.some((c) => c.id === 'latency:scoped_gate:docs'));
  assert.equal(sc.operatorBrief.some((c) => c.id === 'latency:scoped_gate:ops'), false);

  // Already sent to the Coordinator: done.
  const sent = computeScorecard(records, { repoSlug: SC_REPO, promotedKeys: ['latency:scoped_gate:docs'], ...runtime });
  assert.equal(sent.latencyBottlenecks.find((b) => b.key === 'latency:scoped_gate:docs').rec.verdict, 'done');
  assert.equal(sent.latencyBottlenecks[sent.latencyBottlenecks.length - 1].key, 'latency:scoped_gate:docs');

  const ciFailures = [
    { id: 'c1', repo_slug: SC_REPO, pr: 1, check_name: 'unit', category: 'LOCAL_CI_GAP', occurrences: 1, resolved: true, resolution_kind: 'gate_check' },
    { id: 'c2', repo_slug: SC_REPO, pr: 2, check_name: 'deploy', category: 'TRANSIENT_INFRA', occurrences: 1 },
    { id: 'c3', repo_slug: SC_REPO, pr: 3, check_name: 'e2e', category: 'TRANSIENT_INFRA', occurrences: 3, signature: 'timeout' },
    { id: 'c4', repo_slug: SC_REPO, pr: 4, check_name: 'lint', category: 'LOCAL_CI_GAP', occurrences: 1, signature: 'ruff' },
    { id: 'c5', repo_slug: SC_REPO, pr: 5, check_name: 'build', category: 'REPEATABLE_PITFALL', occurrences: 1 },
    { id: 'c6', repo_slug: SC_REPO, pr: 6, check_name: 'types', category: 'REPEATABLE_PITFALL', occurrences: 1, log_snippet: 'TS2322' },
  ];
  const humanEscapes = [
    { repo_slug: SC_REPO, pr: 1, distilled: true, reviewer_comments: [{ body: 'x' }] },
    { repo_slug: SC_REPO, pr: 2, distilled: false, reviewer_comments: [] },
    { repo_slug: SC_REPO, pr: 3, distilled: false, reviewer_comments: [{ body: 'Empty state crashes on first run' }] },
    { repo_slug: SC_REPO, pr: 4, distilled: false, reviewer_comments: [{ body: 'The lockfile was not updated' }] },
  ];
  const withLogs = computeScorecard([scRecord(1), scRecord(2)], { repoSlug: SC_REPO, ciFailures, humanEscapes });
  const ci = Object.fromEntries(withLogs.ciFailures.map((c) => [c.id, c.rec]));
  assert.equal(ci.c1.verdict, 'done');
  assert.match(ci.c1.why, /gate_check/);
  assert.equal(ci.c2.verdict, 'dont');
  assert.equal(ci.c3.verdict, 'do');
  assert.equal(ci.c3.actionKey, 'file_ci_issue');
  assert.match(ci.c3.why, /Seen 3 times/);
  assert.equal(ci.c4.verdict, 'do');
  assert.equal(ci.c4.actionKey, 'distill_ci_failure');
  assert.equal(ci.c5.verdict, 'analyze');
  assert.equal(ci.c5.actionKey, 'analyze_item');
  assert.equal(ci.c6.verdict, 'do');
  assert.deepEqual(withLogs.ciFailures.map((c) => c.id), ['c3', 'c4', 'c6', 'c5', 'c2', 'c1']);
  assert.deepEqual(withLogs.recommendationSummary.ciFailures, { do: 3, blocked: 0, analyze: 1, watch: 0, dont: 1, done: 1 });
  assert.equal(withLogs.kpis.unresolvedCiFailures, 5);

  const esc = Object.fromEntries(withLogs.humanEscapes.map((e) => [e.pr, e.rec]));
  assert.equal(esc[1].verdict, 'done');
  assert.equal(esc[2].verdict, 'analyze');
  assert.match(esc[2].why, /no comment text was captured/);
  assert.equal(esc[3].verdict, 'do');
  assert.equal(esc[3].actionKey, 'distill_escape');
  assert.match(esc[3].why, /Add a test for the missed case/);
  assert.match(esc[4].why, /a script can check it/);
  assert.deepEqual(withLogs.recommendationSummary.humanEscapes, { do: 2, blocked: 0, analyze: 1, watch: 0, dont: 0, done: 1 });
  // The caller's records are not changed.
  assert.equal(ciFailures[0].rec, undefined);
  assert.equal(humanEscapes[0].rec, undefined);
});

test('Brief cards carry an action, group skipped tests per scoped gate, and operator actions deliver them', async () => {
  const { computeScorecard, executeOperatorAction } = await import(SCORECARD_MAIN);
  const spot = (file) => ({
    pattern: 'docs/**/*.md',
    prefix: 'docs',
    test_file: file,
    reference: '"docs"',
    command: 'bash scripts/local_gate.sh',
    fix: `Extend scoped_gates["docs/**/*.md"] so it also runs ${file}.`,
  });
  const spots = ['a.test.tsx', 'b.test.tsx', 'c.test.tsx', 'd.test.tsx'].map((f) => spot(`web/__tests__/${f}`));
  const sc = computeScorecard([scRecord(1), scRecord(2)], { repoSlug: SC_REPO, scopedGateBlindSpots: spots });
  const blind = sc.operatorBrief.filter((c) => c.id.startsWith('blind_spot:'));
  assert.equal(blind.length, 1, 'four skipped tests under one scoped gate are one card');
  assert.equal(blind[0].id, 'blind_spot:docs/**/*.md');
  assert.match(blind[0].title, /skips 4 tests that read docs\//);
  assert.match(blind[0].evidence, /a\.test\.tsx, web\/__tests__\/b\.test\.tsx, web\/__tests__\/c\.test\.tsx \(\+1 more\)/);
  assert.match(blind[0].action, /^Extend scoped_gates\["docs\/\*\*\/\*\.md"\] so it also runs: /);
  assert.equal(blind[0].testFiles.length, 4);
  assert.equal(blind[0].buttonLabel, '📨 Send to Coordinator');
  assert.equal(blind[0].requested, false);
  assert.deepEqual(blind[0].operatorAction, {
    action: 'apply_brief_card',
    cardId: 'blind_spot:docs/**/*.md',
    title: blind[0].title,
    evidence: blind[0].evidence,
    text: blind[0].action,
  });
  const requested = computeScorecard([scRecord(1), scRecord(2)], {
    repoSlug: SC_REPO,
    scopedGateBlindSpots: spots,
    promotedKeys: ['brief:blind_spot:docs/**/*.md'],
  });
  assert.equal(requested.operatorBrief[0].requested, true);

  // Item-backed cards reuse the item's own action and point at its panel; "do not" cards have none.
  const two = [1, 2].map((n) =>
    scRecord(n, { prNumber: 100 + n, bounceOrigins: ['INFRA'], bounceCycles: 1, changedFiles: ['pyproject.toml'] })
  );
  const blipRecs = [3, 4].map((n) => scRecord(n, { area: 'area:mobile', prNumber: 200, bounceOrigins: ['SPEC'], bounceCycles: 1 }));
  const withItems = computeScorecard([...two, ...blipRecs], {
    repoSlug: SC_REPO,
    transitions: [1, 2].map((n) => ({
      event: 'ADV_CHANGES_NEEDED',
      issue: n,
      pr: 100 + n,
      origin: 'INFRA',
      reason: 'The lockfile was not regenerated after the dependency bump',
    })),
  });
  const check = withItems.operatorBrief.find((c) => c.id === 'check:area:billing::INFRA::pr:101');
  assert.equal(check.panel, 'pitfalls');
  assert.equal(check.operatorAction.action, 'graduate_pitfall');
  assert.equal(check.operatorAction.key, 'area:billing::INFRA::pr:101');
  assert.deepEqual(check.operatorAction.issues, [1, 2]);
  const doNot = withItems.operatorBrief.find((c) => c.tierKey === 'do_not');
  assert.equal(doNot.operatorAction, null);
  assert.equal(doNot.buttonLabel, '');
  assert.equal(doNot.panel, 'pitfalls');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-brief-actions-'));
  // A set-up project: operator state is saved only where `init` has made this folder.
  fs.mkdirSync(path.join(tmpDir, '.agents', 'coordinator'), { recursive: true });
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = path.join(tmpDir, 'data');
  try {
    const sentMsgs = [];
    const snap = {
      repo: { repoSlug: SC_REPO, repoRoot: tmpDir, ghCli: 'gh' },
      swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
      tickets: [],
      daemons: [],
    };
    const ctx = { snap, sendToConversation: (convId, msg) => sentMsgs.push(msg) };
    const applied = await executeOperatorAction(blind[0].operatorAction, ctx);
    assert.equal(applied.ok, true);
    assert.match(sentMsgs[0], /^\[Operator UI · Scorecard Action\] Scoped gate "docs\/\*\*\/\*\.md" skips 4 tests/);
    assert.match(sentMsgs[0], /What was seen: /);
    assert.match(sentMsgs[0], /Do this: Extend scoped_gates/);
    // Operator state is saved in the project's runtime folder as `requested` (not done on click).
    const statePath = path.join(tmpDir, '.agents', 'coordinator', 'runtime', 'operator_state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(
      state.scorecardActions['apply_brief_card::blind_spot:docs/**/*.md']?.state,
      'requested'
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'data', 'operator_state.json')), false);
    assert.equal((await executeOperatorAction({ action: 'apply_brief_card', cardId: 'x' }, ctx)).ok, false);

    const analyzed = await executeOperatorAction(
      {
        action: 'analyze_item',
        key: 'area:search::SPEC',
        title: 'Repeat SPEC bounces in area:search',
        why: 'No reason was recorded.',
        prs: [13, 14],
        issues: [3, 4],
      },
      ctx
    );
    assert.equal(analyzed.ok, true);
    assert.match(sentMsgs[1], /^\[Operator UI · Scorecard · Needs Analysis\] Repeat SPEC bounces in area:search\./);
    assert.match(sentMsgs[1], /Read PR #13, PR #14, #3, #4/);
    assert.match(sentMsgs[1], /no common cause, leave it/);
    assert.match(sentMsgs[1], /Do not change any files yet/);
    const state2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(
      state2.scorecardActions['analyze_item::area:search::SPEC']?.state,
      'requested'
    );
    assert.equal((await executeOperatorAction({ action: 'analyze_item' }, ctx)).ok, false);
    assert.equal(sentMsgs.length, 2);

    // Demo Mode simulates both without sending anything.
    const demoRes = await executeOperatorAction({ ...blind[0].operatorAction, demo: true }, ctx);
    assert.equal(demoRes.demo, true);
    assert.equal((await executeOperatorAction({ action: 'analyze_item', key: 'k', demo: true }, ctx)).demo, true);
    assert.equal(sentMsgs.length, 2);
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderScorecard shows a verdict on every item, highlights the matching button, and makes brief cards clickable', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const demo = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs'));
  const sc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const linkMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(scMatch && linkMatch);
  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const listeners = [];
  const dispatched = [];
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      const attr = /^\[([a-z-]+)\]$/.exec(sel)?.[1];
      if (!attr) return [];
      return [...root.innerHTML.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map((m) => ({
        getAttribute: (name) => (name === attr ? m[1] : null),
        addEventListener: (ev, cb) => listeners.push({ attr, value: m[1], ev, cb }),
      }));
    },
  };
  const uiState = {
    activeView: 'scorecard',
    lastScorecard: sc,
    scorecardWindow: 'all',
    scorePanelsExpanded: { latency: true, ciFailures: true, humanEscapes: true, pitfalls: true },
  };
  const render = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${linkMatch[0]}; ${scMatch[0]}; return renderScorecard;`
  )(
    { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
    uiState,
    escFn,
    (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`,
    (u) => u || '#',
    () => 'https://github.com/acme-org/widget-api',
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async (payload) => {
      dispatched.push(payload);
      return true;
    },
    () => {}
  );
  render();
  let html = root.innerHTML;

  // Text is escaped once, never twice.
  assert.doesNotMatch(html, /&amp;quot;|&amp;amp;|&amp;lt;/);

  // One verdict line per listed item.
  const itemCount =
    sc.latencyBottlenecks.length +
    sc.latencyResolved.length +
    sc.ciFailures.length +
    sc.humanEscapes.length +
    sc.pitfallCandidates.length +
    sc.singlePrBlips.length;
  assert.ok(itemCount >= 6, 'the demo should list several items');
  assert.equal((html.match(/class="rec-line rec-/g) || []).length, itemCount);
  for (const item of [...sc.latencyBottlenecks, ...sc.ciFailures, ...sc.humanEscapes, ...sc.pitfallCandidates]) {
    assert.ok(html.includes(escFn(item.rec.label)), `Expected verdict label ${item.rec.label}`);
  }
  // Panel headers show counts per verdict, and the demo shows more than one kind.
  const kinds = new Set([...html.matchAll(/data-rec-count="([a-z]+)"/g)].map((m) => m[1]));
  assert.ok(kinds.has('do'));
  assert.ok(kinds.size >= 3, `Expected several verdict kinds in the demo, saw ${[...kinds].join(', ')}`);
  assert.doesNotMatch(html, /\d+ actionable</);
  for (const id of ['latency', 'ciFailures', 'humanEscapes', 'pitfalls']) {
    assert.ok(html.includes(`id="score-panel-${id}"`), `Expected panel id for ${id}`);
  }

  // The highlighted button on an item is the one its verdict names.
  const doCi = sc.ciFailures.findIndex((c) => c.rec.verdict === 'do');
  if (doCi >= 0) {
    const attr = sc.ciFailures[doCi].rec.actionKey === 'file_ci_issue' ? 'data-file-ci-issue' : 'data-distill-ci-failure';
    assert.match(html, new RegExp(`class="btn btn-primary btn-xs"\\s+${attr}="${doCi}"`));
  }

  // Brief cards: an action button or an explicit "no action" note on every card.
  const actionable = sc.operatorBrief.filter(
    (c) => c.operatorAction && c.operatorAction.action !== 'compact_pitfalls' && !c.requested
  );
  assert.ok(actionable.length >= 1);
  assert.equal((html.match(/data-brief-card="\d+"/g) || []).length, actionable.length);
  assert.equal(
    (html.match(/No action needed/g) || []).length,
    sc.operatorBrief.filter((c) => c.tierKey === 'do_not' && !c.operatorAction).length
  );
  const firstIdx = sc.operatorBrief.indexOf(actionable[0]);
  const click = listeners.find((l) => l.attr === 'data-brief-card' && l.value === String(firstIdx));
  await click.cb();
  assert.deepEqual(dispatched[0], actionable[0].operatorAction);
  html = root.innerHTML;
  assert.match(html, /Sent to Coordinator ✓/);
  assert.equal((html.match(/data-brief-card="\d+"/g) || []).length, actionable.length - 1);

  // "Show items" opens the panel the card is about.
  uiState.scorePanelsExpanded = {};
  render();
  const show = listeners.filter((l) => l.attr === 'data-brief-panel').pop();
  assert.ok(show, 'Expected a Show items button');
  show.cb();
  assert.equal(uiState.scorePanelsExpanded[show.value], true);

  // "Ask Coordinator to Analyze" posts the item and then stops offering the button.
  const analyzeList = ['pitfallCandidates', 'latencyBottlenecks', 'ciFailures', 'humanEscapes'].find((name) =>
    sc[name].some((x) => x.rec.actionKey === 'analyze_item')
  );
  assert.ok(analyzeList, 'the demo should include an item that needs analysis');
  uiState.scorePanelsExpanded = { latency: true, ciFailures: true, humanEscapes: true, pitfalls: true };
  listeners.length = 0;
  render();
  const analyze = listeners.find((l) => l.attr === 'data-analyze-item' && l.value.startsWith(`${analyzeList}:`));
  assert.ok(analyze);
  dispatched.length = 0;
  await analyze.cb();
  assert.equal(dispatched[0].action, 'analyze_item');
  assert.ok(dispatched[0].key);
  assert.ok(dispatched[0].why);
  assert.match(root.innerHTML, /Analysis was requested from the Coordinator/);
});

test('The Operator Action Brief can be collapsed and stays collapsed across re-renders', async () => {
  const { computeScorecard } = await import(SCORECARD_MAIN);
  const demo = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs'));
  const sc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const linkMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  let listeners = [];
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      const attr = /^\[([a-z-]+)\]$/.exec(sel)?.[1];
      if (!attr) return [];
      return [...root.innerHTML.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map((m) => ({
        getAttribute: (name) => (name === attr ? m[1] : null),
        addEventListener: (ev, cb) => listeners.push({ attr, value: m[1], cb }),
      }));
    },
  };
  const uiState = { activeView: 'scorecard', lastScorecard: sc, scorecardWindow: 'all' };
  const render = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${linkMatch[0]}; ${scMatch[0]}; return renderScorecard;`
  )(
    { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
    uiState,
    escFn,
    (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`,
    (u) => u || '#',
    () => 'https://github.com/acme-org/widget-api',
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async () => true,
    () => {}
  );
  const cardCount = () => (root.innerHTML.match(/class="brief-card[ "]/g) || []).length;
  const toggle = () => listeners.find((l) => l.attr === 'data-toggle-score-panel' && l.value === 'brief');

  // Open by default.
  render();
  assert.equal(cardCount(), sc.operatorBrief.length);
  assert.match(root.innerHTML, /id="score-panel-brief" class="score-panel operator-brief "/);
  assert.match(root.innerHTML, /data-toggle-score-panel="brief"\s+aria-expanded="true"/);
  assert.match(root.innerHTML, />Hide<\/button>/);

  // One click folds it: no cards, but the header, health pills, and counts remain.
  toggle().cb();
  assert.equal(uiState.scorePanelsExpanded.brief, false);
  assert.equal(cardCount(), 0);
  assert.match(root.innerHTML, /operator-brief is-collapsed/);
  assert.match(root.innerHTML, /aria-expanded="false"/);
  assert.match(root.innerHTML, /Operator Action Brief \(Do \/ Don't\)/);
  assert.match(root.innerHTML, /📚 Pitfalls/);
  const doNots = sc.operatorBrief.filter((c) => c.tierKey === 'do_not').length;
  assert.match(root.innerHTML, new RegExp(`data-brief-count="do">${sc.operatorBrief.length - doNots} to do<`));
  assert.match(root.innerHTML, new RegExp(`data-brief-count="dont">${doNots} don't<`));
  assert.doesNotMatch(root.innerHTML, /data-brief-card=/);

  // A refresh (re-render) keeps it folded; the other panels are unaffected.
  listeners = [];
  render();
  assert.equal(cardCount(), 0);
  assert.match(root.innerHTML, /id="score-panel-latency"/);

  // Clicking again opens it.
  toggle().cb();
  assert.equal(uiState.scorePanelsExpanded.brief, true);
  assert.equal(cardCount(), sc.operatorBrief.length);
});

// ---------------------------------------------------------------------------
// v0.3.14: repositories with no CI ("ci": "none")
// ---------------------------------------------------------------------------

test('A no-CI repo PR is treated as settled on the board and labelled with its local gate result', async () => {
  const { buildFullState } = await import(SCORECARD_MAIN);
  const nowMs = Date.parse('2026-11-16T04:00:00Z');
  const prRow = (extra) => ({
    number: 101,
    title: 'feat: leaf endpoint (#21)',
    url: 'https://github.com/acme-org/widget-api/pull/101',
    author: 'leaddev',
    is_draft: false,
    head_branch: 'feat/21-leaf',
    head_oid: '1111111aaaaaaa',
    related_issues: [21],
    closing_issues: [21],
    pending_checks: [],
    failing_checks: [],
    passing_checks_count: 0,
    // The PR went Ready 30 seconds ago: inside a normal 300-second settle window.
    latest_signal_utc: '2026-11-16T03:59:30Z',
    review_decision: 'APPROVED',
    approved_by: ['reviewer-a'],
    merge_state: 'CLEAN',
    effective_adv_lgtm: true,
    adv_lgtm_on_head: true,
    ...extra,
  });
  const ticketFor = (row) => {
    const fixture = makeFixture({
      nowMs,
      prs: [row],
      issues: { 21: { number: 21, title: 'Leaf endpoint', state: 'OPEN', labels: [] } },
    });
    return buildFullState({}, fixture, { nowMs }).tickets.find((t) => t.issue === 21);
  };

  // Default behaviour: the CLI's status is shown as-is and the settle window still runs.
  const waiting = ticketFor(prRow({ next_action: 'WAITING_CI', ci_settled_5m: false }));
  assert.equal(waiting.gate, 5);
  assert.equal(waiting.subPhase, 'WAITING_CI');
  assert.equal(waiting.pr.ciSettled5m, false);
  assert.equal(waiting.pr.settleRemaining, 270);
  assert.equal(waiting.pr.ciNotRequired, false);

  // "ci": "none": settled at once, no countdown, and the status moves on.
  const ready = ticketFor(
    prRow({
      next_action: 'READY_TO_MERGE',
      ci_not_required: true,
      verified_local_gate_on_head: true,
      ci_settled_5m: true,
      settle_seconds_remaining: 0,
    })
  );
  assert.equal(ready.gate, 5);
  assert.equal(ready.subPhase, 'READY_TO_MERGE');
  assert.equal(ready.pr.ciSettled5m, true);
  assert.equal(ready.pr.settleRemaining, 0);
  assert.equal(ready.pr.settleActive, false);
  assert.equal(ready.pr.ciNotRequired, true);
  assert.equal(ready.pr.localGateOnHead, true);

  const needsGate = ticketFor(
    prRow({ next_action: 'WAITING_LOCAL_GATE', ci_not_required: true, verified_local_gate_on_head: false })
  );
  assert.equal(needsGate.subPhase, 'WAITING_LOCAL_GATE');
  assert.equal(needsGate.pr.localGateOnHead, false);

  // The card badge and the status explanation.
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf8');
  const badgeSrc = /function prChecksBadge\(pr\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(badgeSrc, 'Expected prChecksBadge in app.js');
  const prChecksBadge = new Function('tipAttr', `${badgeSrc[0]}; return prChecksBadge;`)(() => '');
  assert.match(prChecksBadge(ready.pr), /pill-green[^>]*>No CI · local gate PASS</);
  assert.match(prChecksBadge(needsGate.pr), /pill-amber[^>]*>No CI · local gate needed</);
  assert.equal(prChecksBadge(waiting.pr), '');
  assert.match(prChecksBadge({ ...ready.pr, passingCount: 2 }), /✓ 2 checks/);
  assert.match(appJs, /if \(s === 'WAITING_LOCAL_GATE'\) \{\s*return 'This repository has no CI/);
});

// ---------------------------------------------------------------------------
// v0.3.15: an automatic API retry in flight is not a halted agent
// ---------------------------------------------------------------------------

test('An in-flight automatic API retry keeps the worker working and raises no halted-on-error banner', async () => {
  const {
    buildFullState,
    summarizeTranscriptSteps,
    validateBoardState,
    executeOperatorAction,
    RETRY_ERROR_GRACE_MS,
  } = await import(SCORECARD_MAIN);
  assert.equal(RETRY_ERROR_GRACE_MS, 180_000);

  const nowMs = Date.parse('2026-11-16T18:00:00Z');
  const RETRY_ERROR =
    'API error (attempt 2): request failed: Post "https://api.example.com/v1/stream": http2: timeout awaiting response headers';
  const planner = {
    step_index: 10,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-16T17:57:00Z',
    content: 'Running the unit tests.',
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
  };
  const toolDone = { step_index: 11, type: 'RUN_COMMAND', status: 'DONE', created_at: '2026-11-16T17:57:30Z', content: 'ok' };
  const errStep = (secondsAgo, error = RETRY_ERROR, idx = 12) => ({
    step_index: idx,
    type: 'ERROR_MESSAGE',
    status: 'ERROR',
    created_at: new Date(nowMs - secondsAgo * 1000).toISOString(),
    error,
  });
  const CONV = '77777777-7777-7777-7777-777777777701';
  const snapFor = (steps, memberExtra = {}, name = 'dev-88') =>
    buildFullState(
      {},
      makeFixture({
        nowMs,
        members: {
          [name]: {
            conversation_id: CONV,
            role: 'dev',
            model: 'claude-opus-4-6',
            killed: false,
            tr: summarizeTranscriptSteps(steps, nowMs),
            ...memberExtra,
          },
        },
        issues: { 88: { number: 88, title: 'Stream upload retries', state: 'OPEN', labels: [] } },
      }),
      { nowMs }
    );
  const workerOf = (snap) => snap.tickets.find((t) => t.issue === 88)?.workers.find((w) => w.name === 'dev-88');

  // The transcript summary reports what it sees: a trailing error, when it happened, and
  // which retry attempt it was. Whether that is a halt is decided with the live member state.
  const tr = summarizeTranscriptSteps([planner, toolDone, errStep(20)], nowMs);
  assert.equal(tr.runState, 'error');
  assert.equal(tr.retryAttempt, 2);
  assert.equal(tr.errorAtMs, nowMs - 20_000);
  assert.equal(tr.lastErrorStepIdx, 12);
  // With no timestamp on the step, the transcript file time is used.
  const noTs = summarizeTranscriptSteps([planner, { ...errStep(20), created_at: undefined }], nowMs - 5000);
  assert.equal(noTs.errorAtMs, nowMs - 5000);
  assert.equal(summarizeTranscriptSteps([planner, errStep(20, 'API error: UNAVAILABLE (code 503)')], nowMs).retryAttempt, 0);

  // (a) Attempt 2 failed 20 seconds ago and the runtime still reports the member as working.
  for (const live of [{ wake_mode: 'working' }, { state: 'working' }]) {
    const snap = snapFor([planner, toolDone, errStep(20)], live);
    const w = workerOf(snap);
    assert.equal(w.state, 'working', JSON.stringify(live));
    assert.equal(w.retryingError, true);
    assert.equal(w.activity, '⟳ Retrying API error (attempt 2)…');
    assert.match(w.errorReason, /timeout awaiting response headers/);
    const t88 = snap.tickets.find((t) => t.issue === 88);
    assert.equal(t88.activeWorker.state, 'working');
    assert.equal(t88.activeWorker.retryingError, true);
    assert.equal(snap.escalation, null, 'no halted-on-error banner during a retry');
    // (d) The snapshot is still valid and operator actions still work on it.
    assert.deepEqual(validateBoardState(snap), { ok: true, warnings: [] });
    const sent = [];
    const res = await executeOperatorAction(
      { action: 'nudge_worker', workerConvId: CONV, text: 'status?' },
      { snap: inTestProject(snap), sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
    );
    assert.equal(res.ok, true);
    assert.deepEqual(sent, [{ convId: CONV, msg: 'status?' }]);
  }

  // A retry error with no attempt number still counts while the member is working.
  const plain = workerOf(snapFor([planner, errStep(20, 'API error: stream closed before completion')], { wake_mode: 'working' }));
  assert.equal(plain.state, 'working');
  assert.equal(plain.activity, '⟳ Retrying after API error…');
  // Right at the end of the grace window it is still a retry.
  assert.equal(workerOf(snapFor([planner, errStep(180)], { wake_mode: 'working' })).state, 'working');

  // A daemon gets the same treatment.
  const coordSnap = snapFor([planner, errStep(20)], { wake_mode: 'working', role: 'coordinator' }, 'coordinator');
  const coord = coordSnap.daemons.find((d) => d.name === 'coordinator');
  assert.equal(coord.state, 'working');
  assert.equal(coord.retryingError, true);
  assert.equal(coordSnap.escalation, null);

  // (b) The retry succeeded: a newer planner step, tool result, or wake input clears it.
  const nextPlanner = { step_index: 13, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Tests pass. Opening the PR.' };
  const recovered = workerOf(snapFor([planner, toolDone, errStep(20), nextPlanner], { wake_mode: 'working' }));
  assert.equal(recovered.retryingError, false);
  assert.notEqual(recovered.state, 'error');
  assert.doesNotMatch(recovered.activity, /Retrying/);
  assert.equal(recovered.errorReason, '');
  const afterTool = summarizeTranscriptSteps(
    [planner, errStep(20), { step_index: 13, type: 'RUN_COMMAND', status: 'DONE', content: 'ok' }],
    nowMs
  );
  assert.equal(afterTool.runState, 'working');
  assert.equal(afterTool.retryAttempt, 0);
  assert.equal(afterTool.errorReason, '');
  const afterWake = summarizeTranscriptSteps(
    [planner, errStep(20), { step_index: 13, type: 'USER_INPUT', status: 'DONE', content: 'continue' }],
    nowMs
  );
  assert.equal(afterWake.runState, 'working');
  assert.equal(workerOf(snapFor([planner, errStep(20), { step_index: 13, type: 'USER_INPUT', content: 'continue' }], { wake_mode: 'working' })).retryingError, false);

  // (c) The same error is a real halt when the member is no longer working, or it has
  // sat unrecovered for longer than the grace window.
  const halts = [
    [20, { wake_mode: 'waiting' }],
    [20, { wake_mode: 'stopped' }],
    [20, { state: 'waiting' }],
    [20, {}],
    [181, { wake_mode: 'working' }],
    [600, { state: 'working', wake_mode: 'working' }],
  ];
  for (const [secondsAgo, live] of halts) {
    const snap = snapFor([planner, toolDone, errStep(secondsAgo)], live);
    const w = workerOf(snap);
    const label = `${secondsAgo}s ${JSON.stringify(live)}`;
    assert.equal(w.state, 'error', label);
    assert.equal(w.retryingError, false, label);
    assert.match(w.activity, /^⚠ /, label);
    assert.ok(snap.escalation, `expected a banner for ${label}`);
    assert.equal(snap.escalation.kind, 'runtime_error');
    assert.match(snap.escalation.source, /^@dev-88 \(claude-opus-4-6\)/);
    assert.match(snap.escalation.text, /timeout awaiting response headers/);
    assert.equal(snap.escalation.key, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:err:dev-88:12');
    assert.deepEqual(validateBoardState(snap), { ok: true, warnings: [] });
  }

  // A reaped member is never shown as retrying.
  const killed = snapFor([planner, errStep(20)], { wake_mode: 'working', killed: true });
  assert.equal(killed.escalation, null);
  assert.notEqual(workerOf(killed)?.retryingError, true);

  // A halted member next to a retrying one still raises the banner, for the halted one.
  const mixed = buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        'dev-88': { conversation_id: CONV, role: 'dev', model: 'claude-opus-4-6', wake_mode: 'working', tr: summarizeTranscriptSteps([planner, errStep(20)], nowMs) },
        'dev-89': { conversation_id: '77777777-7777-7777-7777-777777777702', role: 'dev', model: 'gemini-2.5-pro', wake_mode: 'waiting', tr: summarizeTranscriptSteps([planner, errStep(20, 'API error: UNAVAILABLE (code 503): No capacity available')], nowMs) },
      },
      issues: {
        88: { number: 88, title: 'Stream upload retries', state: 'OPEN', labels: [] },
        89: { number: 89, title: 'Capacity fallback', state: 'OPEN', labels: [] },
      },
    }),
    { nowMs }
  );
  assert.equal(mixed.escalation.kind, 'runtime_error');
  assert.match(mixed.escalation.source, /^@dev-89/);
  assert.equal(mixed.tickets.find((t) => t.issue === 88).activeWorker.state, 'working');
});
