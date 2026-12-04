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

// Acceptance tests for #154 (rich board escalation context, option pros/cons,
// recommendation display, loop_cap enrichment, and non-dismissing follow-up Q&A).

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const DEMO_FIXTURES_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs');

const board = await import(MAIN_MJS);
const {
  buildFullState,
  executeOperatorAction,
  loadOperatorState,
  parseEscalationContent,
} = board;
const { buildDemoState } = await import(DEMO_FIXTURES_MJS);
const { demoOperatorState, emptyOperatorState, resetDemoOperatorState } = await import(
  path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'runtime.mjs')
);

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-rich-esc-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function makeUuid(n) {
  return `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
}

function initRepo(name, slug = `acme-org/${name}`) {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], {
    cwd: dir,
  });
  fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  return fs.realpathSync(dir);
}

function writeSwarm(appData, swarmId, { members = {}, msgs = [], transcripts = {} } = {}) {
  const sdir = path.join(appData, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, 'members.json'), JSON.stringify({ title: 'Wave 154', members }));
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    msgs.map((m) => JSON.stringify(m)).join('\n') + (msgs.length ? '\n' : '')
  );
  for (const [convId, steps] of Object.entries(transcripts)) {
    const ldir = path.join(appData, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(ldir, { recursive: true });
    fs.writeFileSync(
      path.join(ldir, 'transcript.jsonl'),
      steps.map((s) => JSON.stringify(s)).join('\n') + (steps.length ? '\n' : '')
    );
  }
}

function mountHeaderBannerHarness() {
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
  assert.ok(escMatch && tipMatch && safeHrefMatch && linkifyMatch);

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
        toggle(c, force) {
          if (force === true) {
            classes.add(c);
            return true;
          }
          if (force === false) {
            classes.delete(c);
            return false;
          }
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
    'btn-esc-followup': makeEl('btn-esc-followup'),
    'btn-esc-pros-cons': makeEl('btn-esc-pros-cons'),
    'btn-esc-confirm-yes': makeEl('btn-esc-confirm-yes'),
    'btn-esc-confirm-no': makeEl('btn-esc-confirm-no'),
    'esc-followup-thread': makeEl('esc-followup-thread'),
    'esc-submit-btn': makeEl('esc-submit-btn'),
  };

  const bannerUi = {
    locallyDismissedKeys: new Set(),
    lastEscalationKey: '',
    lastEscalationFollowupSig: '',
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

  return {
    ui: bannerUi,
    byId,
    listeners,
    actionCalls,
    render(escalationPayload, tickets = []) {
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
      return byId['escalation-container'].innerHTML;
    },
  };
}

test('154-AC1: parseEscalationContent extracts untruncated summary, context, Details alias, per-option pros/cons, and keeps legacy compatibility', () => {
  const longSummary =
    'WarmExecutor currently forwards runner flags to base Ubuntu task images lacking the entrypoint binary, causing exit code 127 across every parallel Gate 3 verify-gate run; we need a contract decision on whether to pin runner digests in task manifests, override mismatched digests at runtime, or layer per-task images before dispatching Wave 4 tickets (#188 and #189).';
  assert.ok(longSummary.length > 340);

  const structured = [
    '[NEEDS_DECISION] #188 — Container runner digest vs runtime override',
    `Summary: ${longSummary}`,
    'Context:',
    '- Affected files: `src/runner/executor.py`, `manifests/tasks.yaml`',
    '- Impact: Blocks Wave 4 integration runs for #188 and #189.',
    'Options:',
    '- A) Pin task registry digests to the runner base image',
    '  Pros: Preserves exact digest provenance; fails fast on misconfigured manifests',
    '  Cons: Requires updating 3 legacy task manifests before Wave 4',
    '- B) Override non-runner image digests at runtime',
    '  - **Pros:** Zero manifest edits required',
    '  - **Cons:**',
    '    - Masks mismatched upstream digests',
    '    - Makes rollback debugging harder',
    'Recommendation: Option A — preserves exact digest provenance without silent runtime swaps.',
  ].join('\n');

  const parsed = parseEscalationContent(structured);
  assert.equal(parsed.issue, 188);
  assert.equal(parsed.headline, '#188 — Container runner digest vs runtime override');
  assert.equal(parsed.summary, longSummary, 'Structured Summary must not be truncated at 300 chars');
  assert.match(parsed.context, /Affected files:.*src\/runner\/executor\.py/);
  assert.match(parsed.context, /Blocks Wave 4 integration runs/);
  assert.doesNotMatch(
    parsed.context,
    /Pin task registry|Preserves exact digest provenance/,
    'Context must not bleed into Options or Recommendation'
  );
  assert.equal(parsed.options.length, 2, 'Pros/Cons lines must never be parsed as extra options');
  assert.equal(parsed.options[0].id, 'A');
  assert.deepEqual(parsed.options[0].pros, [
    'Preserves exact digest provenance; fails fast on misconfigured manifests',
  ]);
  assert.deepEqual(parsed.options[0].cons, [
    'Requires updating 3 legacy task manifests before Wave 4',
  ]);
  assert.equal(parsed.options[1].id, 'B');
  assert.deepEqual(parsed.options[1].pros, ['Zero manifest edits required']);
  assert.deepEqual(parsed.options[1].cons, [
    'Masks mismatched upstream digests',
    'Makes rollback debugging harder',
  ]);
  assert.equal(parsed.recommendedOptionId, 'A');
  assert.match(parsed.recommendation, /^Option A — preserves exact digest provenance/);

  // Same-line Context: header + Details: alias both extract cleanly
  const inlineCtx = parseEscalationContent(
    [
      '[NEEDS_DECISION] #189 — Queue storage engine',
      'Summary: Pick durable queue engine.',
      'Context: Touches `src/queue/store.py` and `tests/test_queue.py`.',
      'Options:',
      '- A) SQLite WAL',
      '- B) JSONL log',
      'Recommendation: Option A',
    ].join('\n')
  );
  assert.equal(inlineCtx.context, 'Touches `src/queue/store.py` and `tests/test_queue.py`.');

  const detailsAlias = parseEscalationContent(
    [
      '[NEEDS_DECISION] #192 — Retry budget',
      'Summary: Adjust worker retry ceiling.',
      'Details:',
      '- Current ceiling: 2 retries',
      '- Proposed ceiling: 4 retries',
      'Options:',
      '- A) Keep 2',
      '- B) Bump to 4',
    ].join('\n')
  );
  assert.match(detailsAlias.context, /Current ceiling: 2 retries/);
  assert.match(detailsAlias.context, /Proposed ceiling: 4 retries/);
  assert.doesNotMatch(detailsAlias.context, /Keep 2/);

  // Legacy single-line options + unstructured inline questions still parse cleanly
  const legacy = [
    '[NEEDS_DECISION] #190 — Keep or split helper',
    'Summary: Decide whether to keep helper inline or extract it.',
    'Options:',
    '- A) Keep inline',
    '- B) Extract to shared module',
    'Recommendation: Option B',
  ].join('\n');
  const parsedLegacy = parseEscalationContent(legacy);
  assert.equal(parsedLegacy.context, '');
  assert.equal(parsedLegacy.options.length, 2);
  assert.deepEqual(parsedLegacy.options[0].pros, []);
  assert.deepEqual(parsedLegacy.options[0].cons, []);
  assert.equal(parsedLegacy.recommendedOptionId, 'B');

  const inline =
    '@coordinator [#191] NEEDS_USER: Choose retry strategy: (a) exponential backoff, or (b) fixed 2s delay. Recommend (a) for 429 bursts.';
  const parsedInline = parseEscalationContent(inline, { issue: 191 });
  assert.equal(parsedInline.issue, 191);
  assert.equal(parsedInline.options.length, 2);
  assert.equal(parsedInline.recommendedOptionId, 'A');
});

test('154-AC2: UI renders Context, per-option Pros/Cons, HTML-escapes new sinks, shows Recommendation box only when non-empty, and enriches loop_cap', () => {
  const harness = mountHeaderBannerHarness();

  // 1. Brief context (visible inline), option pros/cons, and unmatched text-only recommendation
  const briefHtml = harness.render(
    {
      key: 'sw:board:1',
      kind: 'decision',
      issue: 201,
      source: 'coordinator',
      headline: '#201 — Schema migration mode',
      summary: 'Choose online backfill vs maintenance lock.',
      context: 'Touches `db/migrations/004.sql` on PR #301.',
      options: [
        {
          id: 'A',
          label: 'A) Dual-write online backfill',
          replyText: 'Option A: Dual-write online backfill',
          pros: ['Zero downtime'],
          cons: ['Needs cleanup PR'],
        },
        {
          id: 'B',
          label: 'B) Maintenance lock',
          replyText: 'Option B: Maintenance lock',
          pros: ['Single migration'],
          cons: ['2m write pause'],
        },
      ],
      recommendation: 'Prefer dual-write unless maintenance window is already scheduled tonight.',
      recommendedOptionId: '',
      fullText: 'full message text',
    },
    [{ issue: 201 }]
  );
  assert.match(briefHtml, /esc-context-text/);
  assert.doesNotMatch(briefHtml, /<details[^>]*class="esc-context-details"/);
  assert.match(briefHtml, /Zero downtime/);
  assert.match(briefHtml, /Needs cleanup PR/);
  assert.match(briefHtml, /esc-rec-box/);
  assert.match(briefHtml, /Prefer dual-write unless maintenance window/);
  assert.doesNotMatch(briefHtml, /btn-approve-rec/);
  assert.doesNotMatch(briefHtml, /✓ Approve Recommended/);

  // 2. Empty recommendation renders no Recommendation box at all (negative path)
  const noRecHtml = harness.render(
    {
      key: 'sw:board:1b',
      kind: 'decision',
      issue: 201,
      source: 'coordinator',
      summary: 'Pick A or B.',
      context: '',
      options: [{ id: 'A', label: 'A) One', replyText: 'Option A: One', pros: [], cons: [] }],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full text',
    },
    [{ issue: 201 }]
  );
  assert.doesNotMatch(noRecHtml, /★ Recommendation|esc-rec-box|btn-approve-rec/);

  // 3. Long context becomes collapsible + matched recommendation keeps Approve Recommended button
  const longCtx = Array.from({ length: 6 }, (_, i) => `Context detail line ${i + 1}: impact on #20${i}.`).join('\n');
  const longHtml = harness.render(
    {
      key: 'sw:board:2',
      kind: 'decision',
      issue: 202,
      source: 'coordinator',
      summary: 'Long context decision.',
      context: longCtx,
      options: [{ id: 'A', label: 'A) Proceed', replyText: 'Option A: Proceed', pros: [], cons: [] }],
      recommendation: 'Option A — safest path.',
      recommendedOptionId: 'A',
      fullText: 'full text',
    },
    [{ issue: 202 }]
  );
  assert.match(longHtml, /<details[^>]*class="esc-context-details"/);
  assert.match(longHtml, /btn-approve-rec/);
  assert.match(longHtml, /✓ Approve Recommended/);

  // 4. HTML escaping across all new sinks (context, option pros/cons, followups question/answer)
  const xssCtx = 'Bad <img src=x onerror=alert(1)> context';
  const xssPro = 'Fast <script>alert(2)</script> pro';
  const xssCon = 'Slow <img src=y onerror=alert(3)> con';
  const xssQ = 'Why <script>alert(4)</script>?';
  const xssA = 'Because <img src=z onerror=alert(5)>.';
  const xssHtml = harness.render(
    {
      key: 'sw:board:xss',
      kind: 'decision',
      issue: 204,
      source: 'coordinator',
      summary: 'XSS check',
      context: xssCtx,
      options: [
        { id: 'A', label: 'A) Safe', replyText: 'Option A', pros: [xssPro], cons: [xssCon] },
      ],
      followups: [{ question: xssQ, answer: xssA, requestedAt: '2026-11-12T10:00:00Z', pending: false }],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full',
    },
    [{ issue: 204 }]
  );
  assert.doesNotMatch(xssHtml, /<img\b|<script\b/i);
  assert.doesNotMatch(harness.byId['esc-followup-thread'].innerHTML, /<img\b|<script\b/i);
  assert.match(xssHtml, /&lt;img src=x/);
  assert.match(xssHtml, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);

  // 5. loop_cap escalation populates remainingBlocker from LATEST blocking round (not earlier round) + concrete recommendation
  const nowMs = Date.parse('2026-11-10T04:00:00Z');
  const loopSnap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: makeUuid(203),
        isLocalBoard: false,
        title: 'Loop Cap Enrichment Test',
        members: {
          coordinator: { conversation_id: makeUuid(1), role: 'coordinator', killed: false },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      transitions: [
        { seq: 1, ts: '2026-11-10T03:40:00Z', issue: 203, event: 'PLAN_APPROVED', agent: 'coordinator' },
        {
          seq: 2,
          ts: '2026-11-10T03:42:00Z',
          issue: 203,
          pr: 303,
          event: 'ADV_CHANGES_NEEDED',
          round: 1,
          origin: 'SPEC',
          agent: 'adv-rev-203',
          reason: 'Earlier stale round-1 finding.',
        },
        {
          seq: 3,
          ts: '2026-11-10T03:45:00Z',
          issue: 203,
          pr: 303,
          event: 'ADV_CHANGES_NEEDED',
          round: 3,
          origin: 'CODE_BUG',
          agent: 'adv-rev-203',
          reason: 'Token refresh skips mutex under concurrent 401 retries.',
        },
        {
          seq: 4,
          ts: '2026-11-10T03:46:00Z',
          issue: 203,
          pr: 303,
          event: 'LOOP_CAP_REACHED',
          agent: 'adv-rev-203',
          reason: 'Draft round cap 3/3 reached on PR #303.',
        },
      ],
      prs: [
        {
          number: 303,
          title: 'Fix refresh mutex (#203)',
          headRefName: 'feat/203-refresh-mutex',
          isDraft: true,
          headRefOid: '0000000000000001',
        },
      ],
      issues: { 203: { number: 203, title: 'Fix refresh mutex', state: 'OPEN', labels: [] } },
      boardMsgs: [],
    },
    { nowMs }
  );
  assert.equal(loopSnap.escalation?.kind, 'loop_cap');
  assert.match(
    loopSnap.escalation?.remainingBlocker || '',
    /CODE_BUG.*Token refresh skips mutex under concurrent 401 retries/
  );
  assert.doesNotMatch(
    loopSnap.escalation?.remainingBlocker || '',
    /Earlier stale round-1 finding/,
    'remainingBlocker must reflect the latest blocking round rather than an earlier round'
  );
  assert.ok(
    (loopSnap.escalation?.recommendation || '').trim().length > 15,
    'loop_cap escalation must populate a concrete default recommendation'
  );
  assert.equal(loopSnap.escalation?.recommendedOptionId || '', '');
});

test('154-AC3 & 154-AC4: escalation_followup sends without dismissing, validates inputs, matches board and planner replies inline, updates UI in place, and clears on directive/dismiss', async () => {
  const repoDir = initRepo('followup-repo');
  const appData = path.join(work, 'appdata-followup');
  const swarmId = makeUuid(301);
  const coordConvId = swarmId;
  const t0 = Date.parse('2026-11-12T10:00:00Z');
  const t1 = Date.parse('2026-11-12T10:02:00Z');

  // emptyOperatorState() keeps exact 4 keys
  assert.deepEqual(Object.keys(emptyOperatorState()).sort(), [
    'dismissedEscalations',
    'pausedIssues',
    'promotedPitfalls',
    'scorecardActions',
  ]);

  const decisionText = [
    '[NEEDS_DECISION] #301 — Retry queue persistence',
    'Summary: Choose SQLite WAL vs JSONL append log for retry queue.',
    'Context: Touches `src/queue/store.py` and `tests/test_queue.py`.',
    'Options:',
    '- A) SQLite WAL',
    '- B) JSONL append log',
    'Recommendation: Option A — atomic crash recovery.',
  ].join('\n');

  writeSwarm(appData, swarmId, {
    members: {
      coordinator: { conversation_id: coordConvId, role: 'coordinator', killed: false },
      'dev-301': { conversation_id: makeUuid(3011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T09:57:00Z', agent: 'coordinator', kind: 'brief', text: `[#301] @dev-301 WORKSPACE_PATH: ${repoDir}` },
      { seq: 2, time: '2026-11-12T09:58:00Z', agent: 'coordinator', kind: 'post', text: '[#999] Unrelated earlier message' },
      { seq: 3, time: '2026-11-12T09:59:00Z', agent: 'coordinator', kind: 'post', text: decisionText },
      { seq: 4, time: '2026-11-12T09:59:30Z', agent: 'coordinator', kind: 'post', text: '[#301] Pre-followup note that must not count as reply' },
    ],
  });

  const snapBefore = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 }
  );
  assert.ok(snapBefore.escalation, 'Expected board escalation #301');
  const escKey = snapBefore.escalation.key;
  assert.equal(escKey, `${swarmId}:board:3`);

  // Negative checks: empty text without preset & prototype-property preset name ('constructor') must fail safely
  const badSent = [];
  const emptyRes = await executeOperatorAction(
    { action: 'escalation_followup', swarmId, escalationKey: escKey, text: '   ', issue: 301, workspaceUri: repoDir },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async (cid, msg) => badSent.push({ cid, msg }) }
  );
  assert.equal(emptyRes.ok, false);
  const protoRes = await executeOperatorAction(
    { action: 'escalation_followup', swarmId, escalationKey: escKey, preset: 'constructor', issue: 301, workspaceUri: repoDir },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async (cid, msg) => badSent.push({ cid, msg }) }
  );
  assert.equal(protoRes.ok, false);
  assert.equal(badSent.length, 0);
  assert.equal(loadOperatorState(repoDir).escalationFollowups, undefined);

  // UI follow-up button click tests: btn-esc-pros-cons and btn-esc-followup send escalation_followup (never directive) and leave card open
  const uiHarness = mountHeaderBannerHarness();
  uiHarness.render(snapBefore.escalation, [{ issue: 301 }]);
  await uiHarness.listeners.get('btn-esc-pros-cons:click')();
  assert.equal(uiHarness.actionCalls.length, 1);
  assert.equal(uiHarness.actionCalls[0].action, 'escalation_followup');
  assert.equal(uiHarness.actionCalls[0].escalationKey, escKey);
  assert.equal(uiHarness.actionCalls[0].preset, 'pros_cons');
  assert.equal(uiHarness.ui.locallyDismissedKeys.has(escKey), false);
  assert.equal(uiHarness.byId['escalation-container'].classList.contains('hidden'), false);
  assert.notEqual(uiHarness.byId['escalation-container'].innerHTML, '');

  uiHarness.byId['esc-reply-input'].value = 'What is the rollback impact?';
  await uiHarness.listeners.get('btn-esc-followup:click')();
  assert.equal(uiHarness.actionCalls.length, 2);
  assert.equal(uiHarness.actionCalls[1].action, 'escalation_followup');
  assert.equal(uiHarness.actionCalls[1].escalationKey, escKey);
  assert.equal(uiHarness.actionCalls[1].text, 'What is the rollback impact?');
  assert.equal(uiHarness.ui.locallyDismissedKeys.has(escKey), false);
  assert.equal(uiHarness.byId['escalation-container'].classList.contains('hidden'), false);
  assert.notEqual(uiHarness.byId['escalation-container'].innerHTML, '');

  // Backend executeOperatorAction: submit 1-click pros & cons follow-up action
  const sent = [];
  const followRes = await executeOperatorAction(
    {
      action: 'escalation_followup',
      swarmId,
      escalationKey: escKey,
      preset: 'pros_cons',
      issue: 301,
      workspaceUri: repoDir,
    },
    {
      appDataDirs: [appData],
      noRefresh: true,
      nowMs: t0,
      sendToConversation: async (cid, msg) => sent.push({ cid, msg }),
    }
  );
  assert.equal(followRes.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cid, coordConvId);
  assert.match(sent[0].msg, /pros and cons/i);

  // Must NOT dismiss the escalation
  const opAfterFollow = loadOperatorState(repoDir);
  assert.equal(Boolean(opAfterFollow.dismissedEscalations[escKey]), false);
  assert.ok(opAfterFollow.escalationFollowups?.[escKey]?.question);
  assert.equal(opAfterFollow.escalationFollowups?.[escKey]?.requestedAtMs, t0);

  const snapPending = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 1000 }
  );
  assert.equal(snapPending.escalation?.key, escKey);
  assert.equal(snapPending.escalation?.followupPending, true);
  assert.equal(snapPending.escalation?.followups?.length, 1);
  assert.equal(snapPending.escalation?.followups?.[0]?.answer, '');

  // Render pending state in UI, set sentinel on container to prove in-place thread update doesn't rewrite card DOM
  const harness = mountHeaderBannerHarness();
  const pendingHtml = harness.render(snapPending.escalation, snapPending.tickets);
  assert.match(pendingHtml, /btn-esc-pros-cons/);
  assert.match(pendingHtml, /btn-esc-followup/);
  assert.match(pendingHtml, /Waiting for Coordinator/i);
  harness.byId['esc-reply-input'].value = 'draft decision in progress';
  harness.byId['escalation-container'].innerHTML = 'SENTINEL_CARD_PRESERVED';
  harness.byId['esc-followup-thread'].innerHTML = '';

  // Coordinator posts reply on board (seq 4) + unrelated sibling #999 post (seq 5)
  writeSwarm(appData, swarmId, {
    members: {
      coordinator: { conversation_id: coordConvId, role: 'coordinator', killed: false },
      'dev-301': { conversation_id: makeUuid(3011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T09:57:00Z', agent: 'coordinator', kind: 'brief', text: `[#301] @dev-301 WORKSPACE_PATH: ${repoDir}` },
      { seq: 2, time: '2026-11-12T09:58:00Z', agent: 'coordinator', kind: 'post', text: '[#999] Unrelated earlier message' },
      { seq: 3, time: '2026-11-12T09:59:00Z', agent: 'coordinator', kind: 'post', text: decisionText },
      { seq: 4, time: '2026-11-12T09:59:30Z', agent: 'coordinator', kind: 'post', text: '[#301] Pre-followup note that must not count as reply' },
      { seq: 5, time: '2026-11-12T10:02:00Z', agent: 'coordinator', kind: 'post', text: '[#301] Option A avoids partial JSONL tears; Option B is 30 lines smaller.' },
      { seq: 6, time: '2026-11-12T10:02:30Z', agent: 'coordinator', kind: 'post', text: '[#999] Unrelated update for another ticket.' },
    ],
  });

  const snapAnswered = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t1 }
  );
  assert.equal(snapAnswered.escalation?.key, escKey);
  assert.equal(snapAnswered.escalation?.followupPending, false);
  assert.equal(snapAnswered.escalation?.followups?.length, 1);
  assert.match(
    snapAnswered.escalation?.followups?.[0]?.answer || '',
    /Option A avoids partial JSONL tears/
  );
  assert.doesNotMatch(
    snapAnswered.escalation?.followups?.[0]?.answer || '',
    /Unrelated update for another ticket/
  );

  // Re-rendering UI updates #esc-followup-thread in place without rewriting #escalation-container
  harness.render(snapAnswered.escalation, snapAnswered.tickets);
  assert.equal(
    harness.byId['escalation-container'].innerHTML,
    'SENTINEL_CARD_PRESERVED',
    'Follow-up thread update must not rewrite outer escalation card DOM'
  );
  assert.equal(harness.byId['esc-reply-input'].value, 'draft decision in progress');
  assert.match(
    harness.byId['esc-followup-thread'].innerHTML,
    /Option A avoids partial JSONL tears/
  );

  // Sending a directive clears both the escalation and escalationFollowups state
  const dirRes = await executeOperatorAction(
    {
      action: 'directive',
      swarmId,
      escalationKey: escKey,
      issue: 301,
      text: 'Option A: SQLite WAL',
      workspaceUri: repoDir,
    },
    {
      appDataDirs: [appData],
      noRefresh: true,
      nowMs: t1 + 5000,
      sendToConversation: async () => {},
    }
  );
  assert.equal(dirRes.ok, true);
  const opAfterDir = loadOperatorState(repoDir);
  assert.equal(opAfterDir.dismissedEscalations[escKey], true);
  assert.equal(opAfterDir.escalationFollowups, undefined);

  // Planner-turn escalation follow-up: stays open through coordinator reply and matches new PLANNER_RESPONSE
  const plannerSwarmId = makeUuid(302);
  const plannerRepo = initRepo('planner-followup-repo');
  writeSwarm(appData, plannerSwarmId, {
    members: {
      coordinator: { conversation_id: plannerSwarmId, role: 'coordinator', killed: false },
      'dev-302': { conversation_id: makeUuid(3021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T09:57:00Z', agent: 'coordinator', kind: 'brief', text: `[#302] @dev-302 WORKSPACE_PATH: ${plannerRepo}` },
    ],
    transcripts: {
      [plannerSwarmId]: [
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-12T10:00:00Z',
          content: '[NEEDS_DECISION] #302 — Auth mode\nSummary: Pick JWT or session cookies?\nOptions:\n- A) JWT\n- B) Session cookies',
        },
      ],
    },
  });
  const plannerBefore = buildFullState(
    { requestedSwarmId: plannerSwarmId, explicitRepoDir: plannerRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 }
  );
  const plannerKey = plannerBefore.escalation?.key;
  assert.equal(plannerKey, `${plannerSwarmId}:planner:4`);

  const plannerSent = [];
  const plannerFollowRes = await executeOperatorAction(
    {
      action: 'escalation_followup',
      swarmId: plannerSwarmId,
      escalationKey: plannerKey,
      text: 'Which works better with SSR?',
      workspaceUri: plannerRepo,
    },
    {
      appDataDirs: [appData],
      noRefresh: true,
      nowMs: t0 + 1000,
      sendToConversation: async (cid, msg) => plannerSent.push({ cid, msg }),
    }
  );
  assert.equal(plannerFollowRes.ok, true);
  assert.equal(plannerSent.length, 1);
  assert.equal(plannerSent[0].cid, plannerSwarmId);
  assert.match(plannerSent[0].msg, /Which works better with SSR\?/);

  // Coordinator replies in step 6 with plain text (no [NEEDS_DECISION] or ?)
  writeSwarm(appData, plannerSwarmId, {
    members: {
      coordinator: { conversation_id: plannerSwarmId, role: 'coordinator', killed: false },
      'dev-302': { conversation_id: makeUuid(3021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T09:57:00Z', agent: 'coordinator', kind: 'brief', text: `[#302] @dev-302 WORKSPACE_PATH: ${plannerRepo}` },
    ],
    transcripts: {
      [plannerSwarmId]: [
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-12T10:00:00Z',
          content: '[NEEDS_DECISION] #302 — Auth mode\nSummary: Pick JWT or session cookies?\nOptions:\n- A) JWT\n- B) Session cookies',
        },
        {
          step_index: 5,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-11-12T10:00:01Z',
          content: 'Which works better with SSR?',
        },
        {
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-12T10:01:00Z',
          content: 'Session cookies work cleanly with SSR because the server reads HttpOnly cookies on initial render.',
        },
      ],
    },
  });

  const plannerAnswered = buildFullState(
    { requestedSwarmId: plannerSwarmId, explicitRepoDir: plannerRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t1 }
  );
  assert.equal(plannerAnswered.escalation?.key, plannerKey);
  assert.equal(plannerAnswered.escalation?.followupPending, false);
  assert.match(
    plannerAnswered.escalation?.followups?.[0]?.answer || '',
    /Session cookies work cleanly with SSR/
  );

  // Dismissing clears follow-up state too
  await executeOperatorAction(
    { action: 'dismiss_escalation', swarmId: plannerSwarmId, key: plannerKey, workspaceUri: plannerRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t1 + 1000 }
  );
  assert.equal(loadOperatorState(plannerRepo).escalationFollowups, undefined);

  // Demo Mode escalation_followup records simulated reply without dismissing
  resetDemoOperatorState();
  const demoFollow = await executeOperatorAction({
    action: 'escalation_followup',
    demo: true,
    escalationKey: 'demo:loopcap:415',
    preset: 'pros_cons',
  });
  assert.equal(demoFollow.ok, true);
  assert.equal(demoFollow.demo, true);
  assert.ok((demoFollow.followup?.question || '').length > 0, 'Demo follow-up must return followup payload');
  assert.equal(Boolean(demoOperatorState.dismissedEscalations['demo:loopcap:415']), false);
  const demoAfterFollow = buildFullState({ demo: true });
  assert.equal(demoAfterFollow.escalation?.key, 'demo:loopcap:415');
  assert.equal(
    demoAfterFollow.escalation?.followups?.length,
    2,
    'Demo follow-up must append to static fixture followups rather than replacing them'
  );
  resetDemoOperatorState();
});

test('154-R1-regressions: pins multi-turn board/planner answers, prevents stale planner resurrection, keeps worker-raised escalations open, and parses tab/1-space tradeoffs', async () => {
  // 1. Parser: single-tab, 1-space sub-bullets, and wrapped continuation lines under Pros/Cons
  const tabbed = parseEscalationContent(
    [
      '[NEEDS_DECISION] #310 — Tabbed pros/cons',
      'Summary: Check indentation handling.',
      'Options:',
      '- A) Keep cache',
      ' Pros:',
      '\t- Fast hit path',
      '   with low GC pressure',
      ' Cons:',
      ' - Stale window',
      '- B) Bypass cache',
    ].join('\n')
  );
  assert.equal(tabbed.options.length, 2, 'Single-tab/1-space bullets under Pros/Cons must not spawn option C');
  assert.deepEqual(tabbed.options[0].pros, ['Fast hit path with low GC pressure']);
  assert.deepEqual(tabbed.options[0].cons, ['Stale window']);

  // 2. Non-active escalationKey is rejected
  const repoReject = initRepo('r1-reject-repo');
  const appData = path.join(work, 'appdata-r1');
  const rejectSwarm = makeUuid(400);
  writeSwarm(appData, rejectSwarm, {
    members: {
      coordinator: { conversation_id: rejectSwarm, role: 'coordinator', killed: false },
      'dev-400': { conversation_id: makeUuid(4001), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T09:57:00Z', agent: 'coordinator', kind: 'brief', text: `[#400] @dev-400 WORKSPACE_PATH: ${repoReject}` },
    ],
  });
  const staleKeyRes = await executeOperatorAction(
    {
      action: 'escalation_followup',
      swarmId: rejectSwarm,
      escalationKey: `${rejectSwarm}:board:999`,
      text: 'Any context?',
      workspaceUri: repoReject,
    },
    { appDataDirs: [appData], noRefresh: true, sendToConversation: async () => {} }
  );
  assert.equal(staleKeyRes.ok, false);
  assert.equal(loadOperatorState(repoReject).escalationFollowups, undefined);

  // 3. Blocker 1a: Board path, two follow-ups + untagged worker dispatch must keep answers pinned and isolated
  const boardRepo = initRepo('r1-board-pin');
  const boardSwarm = makeUuid(401);
  const t0 = Date.parse('2026-11-12T12:00:00Z');
  const boardDecision = '[NEEDS_DECISION] #401 — Retry mode\nSummary: Pick mode?\nOptions:\n- A) Linear\n- B) Exponential';
  writeSwarm(appData, boardSwarm, {
    members: {
      coordinator: { conversation_id: boardSwarm, role: 'coordinator', killed: false },
      'dev-401': { conversation_id: makeUuid(4011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#401] @dev-401 WORKSPACE_PATH: ${boardRepo}` },
      { seq: 2, time: '2026-11-12T11:56:00Z', agent: 'coordinator', kind: 'post', text: boardDecision },
    ],
  });
  const bKey = `${boardSwarm}:board:2`;
  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: boardSwarm, escalationKey: bKey, text: 'First question?', issue: 401, workspaceUri: boardRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async () => {} }
  );
  writeSwarm(appData, boardSwarm, {
    members: {
      coordinator: { conversation_id: boardSwarm, role: 'coordinator', killed: false },
      'dev-401': { conversation_id: makeUuid(4011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#401] @dev-401 WORKSPACE_PATH: ${boardRepo}` },
      { seq: 2, time: '2026-11-12T11:56:00Z', agent: 'coordinator', kind: 'post', text: boardDecision },
      { seq: 3, time: '2026-11-12T12:01:00Z', agent: 'coordinator', kind: 'post', text: '[#401] Answer one: linear is simpler.' },
      { seq: 4, time: '2026-11-12T12:02:00Z', agent: 'coordinator', kind: 'post', text: '@dev-777 start Gate 1 on another ticket' },
    ],
  });
  const bSnap1 = buildFullState(
    { requestedSwarmId: boardSwarm, explicitRepoDir: boardRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 180_000 }
  );
  assert.equal(bSnap1.escalation?.followups?.[0]?.answer, '[#401] Answer one: linear is simpler.');

  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: boardSwarm, escalationKey: bKey, text: 'Second question?', issue: 401, workspaceUri: boardRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 240_000, sendToConversation: async () => {} }
  );
  writeSwarm(appData, boardSwarm, {
    members: {
      coordinator: { conversation_id: boardSwarm, role: 'coordinator', killed: false },
      'dev-401': { conversation_id: makeUuid(4011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#401] @dev-401 WORKSPACE_PATH: ${boardRepo}` },
      { seq: 2, time: '2026-11-12T11:56:00Z', agent: 'coordinator', kind: 'post', text: boardDecision },
      { seq: 3, time: '2026-11-12T12:01:00Z', agent: 'coordinator', kind: 'post', text: '[#401] Answer one: linear is simpler.' },
      { seq: 4, time: '2026-11-12T12:02:00Z', agent: 'coordinator', kind: 'post', text: '@dev-777 start Gate 1 on another ticket' },
      { seq: 5, time: '2026-11-12T12:05:00Z', agent: 'coordinator', kind: 'post', text: '[#401] Answer two: exponential avoids thundering herds.' },
    ],
  });
  const bSnap2 = buildFullState(
    { requestedSwarmId: boardSwarm, explicitRepoDir: boardRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 360_000 }
  );
  assert.equal(bSnap2.escalation?.followups?.length, 2);
  assert.equal(bSnap2.escalation?.followups?.[0]?.answer, '[#401] Answer one: linear is simpler.');
  assert.equal(bSnap2.escalation?.followups?.[1]?.answer, '[#401] Answer two: exponential avoids thundering herds.');

  // 4. Blocker 1b: Planner path, two follow-ups, working state in between, plus unrelated later turn
  const planPinRepo = initRepo('r1-planner-pin');
  const planPinSwarm = makeUuid(402);
  writeSwarm(appData, planPinSwarm, {
    members: {
      coordinator: { conversation_id: planPinSwarm, role: 'coordinator', killed: false },
      'dev-402': { conversation_id: makeUuid(4021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#402] @dev-402 WORKSPACE_PATH: ${planPinRepo}` },
    ],
    transcripts: {
      [planPinSwarm]: [
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T11:56:00Z', content: '[NEEDS_DECISION] #402 — Cache TTL\nSummary: Pick TTL?\nOptions:\n- A) 30s\n- B) 5m' },
      ],
    },
  });
  const pKey = `${planPinSwarm}:planner:4`;
  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: planPinSwarm, escalationKey: pKey, text: 'Q1 memory impact?', workspaceUri: planPinRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async () => {} }
  );
  assert.equal(
    loadOperatorState(planPinRepo).escalationFollowups?.[pKey]?.baselinePlannerStepIdx,
    4,
    'baselinePlannerStepIdx must capture daemon plannerStepIdx instead of -1'
  );
  writeSwarm(appData, planPinSwarm, {
    members: {
      coordinator: { conversation_id: planPinSwarm, role: 'coordinator', killed: false },
      'dev-402': { conversation_id: makeUuid(4021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#402] @dev-402 WORKSPACE_PATH: ${planPinRepo}` },
    ],
    transcripts: {
      [planPinSwarm]: [
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T11:56:00Z', content: '[NEEDS_DECISION] #402 — Cache TTL\nSummary: Pick TTL?\nOptions:\n- A) 30s\n- B) 5m' },
        { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-12T12:00:01Z', content: 'Q1 memory impact?' },
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T12:01:00Z', content: 'A1: 5m adds ~12 MB RAM.' },
      ],
    },
  });
  const pSnap1 = buildFullState(
    { requestedSwarmId: planPinSwarm, explicitRepoDir: planPinRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 120_000 }
  );
  assert.equal(pSnap1.escalation?.followups?.[0]?.answer, 'A1: 5m adds ~12 MB RAM.');

  // Ask Q2, then Coordinator is working on Q2 -> Q1 must stay pinned and NOT flip back to pending
  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: planPinSwarm, escalationKey: pKey, text: 'Q2 invalidation latency?', workspaceUri: planPinRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 180_000, sendToConversation: async () => {} }
  );
  writeSwarm(appData, planPinSwarm, {
    members: {
      coordinator: { conversation_id: planPinSwarm, role: 'coordinator', killed: false },
      'dev-402': { conversation_id: makeUuid(4021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#402] @dev-402 WORKSPACE_PATH: ${planPinRepo}` },
    ],
    transcripts: {
      [planPinSwarm]: [
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T11:56:00Z', content: '[NEEDS_DECISION] #402 — Cache TTL\nSummary: Pick TTL?\nOptions:\n- A) 30s\n- B) 5m' },
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T12:01:00Z', content: 'A1: 5m adds ~12 MB RAM.' },
        { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-12T12:03:00Z', content: 'Q2 invalidation latency?' },
      ],
    },
  });
  const pSnapWorking = buildFullState(
    { requestedSwarmId: planPinSwarm, explicitRepoDir: planPinRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 190_000 }
  );
  assert.equal(pSnapWorking.escalation?.followups?.length, 2);
  assert.equal(pSnapWorking.escalation?.followups?.[0]?.pending, false);
  assert.equal(pSnapWorking.escalation?.followups?.[0]?.answer, 'A1: 5m adds ~12 MB RAM.');
  assert.equal(pSnapWorking.escalation?.followups?.[1]?.pending, true);

  // Answer Q2 at step 8, then add unrelated planner turn at step 10 -> both answers must stay pinned
  writeSwarm(appData, planPinSwarm, {
    members: {
      coordinator: { conversation_id: planPinSwarm, role: 'coordinator', killed: false },
      'dev-402': { conversation_id: makeUuid(4021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#402] @dev-402 WORKSPACE_PATH: ${planPinRepo}` },
    ],
    transcripts: {
      [planPinSwarm]: [
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T11:56:00Z', content: '[NEEDS_DECISION] #402 — Cache TTL\nSummary: Pick TTL?\nOptions:\n- A) 30s\n- B) 5m' },
        { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T12:04:00Z', content: 'A2: Broadcast clears in <100ms.' },
      ],
    },
  });
  const pSnap2 = buildFullState(
    { requestedSwarmId: planPinSwarm, explicitRepoDir: planPinRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 250_000 }
  );
  assert.equal(pSnap2.escalation?.followups?.[0]?.answer, 'A1: 5m adds ~12 MB RAM.');
  assert.equal(pSnap2.escalation?.followups?.[1]?.answer, 'A2: Broadcast clears in <100ms.');

  writeSwarm(appData, planPinSwarm, {
    members: {
      coordinator: { conversation_id: planPinSwarm, role: 'coordinator', killed: false },
      'dev-402': { conversation_id: makeUuid(4021), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#402] @dev-402 WORKSPACE_PATH: ${planPinRepo}` },
    ],
    transcripts: {
      [planPinSwarm]: [
        { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T12:06:00Z', content: 'Proceeding with Option B. Dispatching dev-401.' },
      ],
    },
  });
  const pSnapLater = buildFullState(
    { requestedSwarmId: planPinSwarm, explicitRepoDir: planPinRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 370_000 }
  );
  assert.equal(pSnapLater.escalation?.followups?.[0]?.answer, 'A1: 5m adds ~12 MB RAM.');
  assert.equal(pSnapLater.escalation?.followups?.[1]?.answer, 'A2: Broadcast clears in <100ms.');

  // 5. Blocker 2: Coordinator re-posing [NEEDS_DECISION] on planner:6 supersedes planner:4 and never resurrects stale planner:4
  const repRepo = initRepo('r1-repose-repo');
  const repSwarm = makeUuid(403);
  writeSwarm(appData, repSwarm, {
    members: {
      coordinator: { conversation_id: repSwarm, role: 'coordinator', killed: false },
      'dev-403': { conversation_id: makeUuid(4031), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#403] @dev-403 WORKSPACE_PATH: ${repRepo}` },
    ],
    transcripts: {
      [repSwarm]: [
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T11:56:00Z', content: '[NEEDS_DECISION] #403 — API style\nSummary: REST or GraphQL?\nOptions:\n- A) REST\n- B) GraphQL' },
      ],
    },
  });
  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: repSwarm, escalationKey: `${repSwarm}:planner:4`, preset: 'pros_cons', workspaceUri: repRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async () => {} }
  );
  const reposedText = [
    '[NEEDS_DECISION] #403 — API style',
    'Summary: REST vs GraphQL pros and cons.',
    'Options:',
    '- A) REST',
    '  Pros: Simple HTTP caching',
    '  Cons: Multiple round-trips',
    '- B) GraphQL',
    '  Pros: Single query',
    '  Cons: Schema complexity',
    'Recommendation: Option A — matches existing endpoints.',
  ].join('\n');
  writeSwarm(appData, repSwarm, {
    members: {
      coordinator: { conversation_id: repSwarm, role: 'coordinator', killed: false },
      'dev-403': { conversation_id: makeUuid(4031), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#403] @dev-403 WORKSPACE_PATH: ${repRepo}` },
    ],
    transcripts: {
      [repSwarm]: [
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-12T12:01:00Z', content: reposedText },
      ],
    },
  });
  const repSnap = buildFullState(
    { requestedSwarmId: repSwarm, explicitRepoDir: repRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 120_000 }
  );
  assert.equal(repSnap.escalation?.key, `${repSwarm}:planner:6`);
  assert.equal(repSnap.escalation?.followups?.length, 1);
  assert.equal(repSnap.escalation?.followups?.[0]?.pending, false);
  assert.match(repSnap.escalation?.followups?.[0]?.answer || '', /Simple HTTP caching/);

  await executeOperatorAction(
    { action: 'directive', swarmId: repSwarm, escalationKey: `${repSwarm}:planner:6`, issue: 403, text: 'Option A: REST', workspaceUri: repRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 180_000, sendToConversation: async () => {} }
  );
  const repAfter = buildFullState(
    { requestedSwarmId: repSwarm, explicitRepoDir: repRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 240_000 }
  );
  assert.equal(repAfter.escalation, null, 'Stale planner:4 must never resurrect after directive on planner:6');
  assert.equal(loadOperatorState(repRepo).escalationFollowups, undefined);

  // 6. Blocker 3: Worker-raised [#N] [NEEDS_DECISION] stays open across Coordinator [#N] reply until operator directive/dismiss
  const workerRepo = initRepo('r1-worker-esc');
  const workerSwarm = makeUuid(404);
  writeSwarm(appData, workerSwarm, {
    members: {
      coordinator: { conversation_id: workerSwarm, role: 'coordinator', killed: false },
      'dev-404': { conversation_id: makeUuid(4041), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#404] @dev-404 WORKSPACE_PATH: ${workerRepo}` },
      { seq: 2, time: '2026-11-12T11:56:00Z', agent: 'dev-404', kind: 'post', text: '[#404] [NEEDS_DECISION] Schema lock\nSummary: Add column online or offline?\nOptions:\n- A) Online\n- B) Offline' },
    ],
  });
  const wKey = `${workerSwarm}:board:2`;
  await executeOperatorAction(
    { action: 'escalation_followup', swarmId: workerSwarm, escalationKey: wKey, preset: 'pros_cons', issue: 404, workspaceUri: workerRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0, sendToConversation: async () => {} }
  );
  writeSwarm(appData, workerSwarm, {
    members: {
      coordinator: { conversation_id: workerSwarm, role: 'coordinator', killed: false },
      'dev-404': { conversation_id: makeUuid(4041), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-12T11:55:00Z', agent: 'coordinator', kind: 'brief', text: `[#404] @dev-404 WORKSPACE_PATH: ${workerRepo}` },
      { seq: 2, time: '2026-11-12T11:56:00Z', agent: 'dev-404', kind: 'post', text: '[#404] [NEEDS_DECISION] Schema lock\nSummary: Add column online or offline?\nOptions:\n- A) Online\n- B) Offline' },
      { seq: 3, time: '2026-11-12T12:01:00Z', agent: 'coordinator', kind: 'post', text: '[#404] Online avoids table locks on large tables.' },
    ],
  });
  const wAnswered = buildFullState(
    { requestedSwarmId: workerSwarm, explicitRepoDir: workerRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 120_000 }
  );
  assert.equal(wAnswered.escalation?.key, wKey, 'Worker-raised escalation must stay open across Coordinator follow-up reply');
  assert.equal(wAnswered.escalation?.followupPending, false);
  assert.equal(wAnswered.escalation?.followups?.[0]?.answer, '[#404] Online avoids table locks on large tables.');

  await executeOperatorAction(
    { action: 'directive', swarmId: workerSwarm, escalationKey: wKey, issue: 404, text: 'Option A: Online', workspaceUri: workerRepo },
    { appDataDirs: [appData], noRefresh: true, nowMs: t0 + 180_000, sendToConversation: async () => {} }
  );
  assert.equal(loadOperatorState(workerRepo).escalationFollowups, undefined);
});

test('154-AC5: SKILL.md, review-loops-and-red-flags.md, demo_fixtures.mjs, and styles.css cover structured pros/cons, context, and follow-up UI', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md'), 'utf-8');
  assert.match(skillMd, /Pros:/);
  assert.match(skillMd, /Cons:/);
  assert.match(skillMd, /Context:/);

  const loopsMd = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'coordinator', 'references', 'review-loops-and-red-flags.md'),
    'utf-8'
  );
  assert.match(loopsMd, /Context:/);
  assert.match(loopsMd, /Pros:/);
  assert.match(loopsMd, /Cons:/);

  const demoSnap = buildDemoState();
  assert.ok(demoSnap.escalation, 'Expected demo escalation');
  assert.ok((demoSnap.escalation.context || '').trim().length > 10, 'Demo escalation needs context');
  assert.ok(
    demoSnap.escalation.options.some((o) => Array.isArray(o.pros) && o.pros.length > 0),
    'Demo escalation options must include pros'
  );
  assert.ok(
    demoSnap.escalation.options.some((o) => Array.isArray(o.cons) && o.cons.length > 0),
    'Demo escalation options must include cons'
  );
  assert.ok(
    Array.isArray(demoSnap.escalation.followups) && demoSnap.escalation.followups.length > 0,
    'Demo escalation must include followups Q&A display'
  );

  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'styles.css'), 'utf-8');
  assert.match(stylesCss, /\.esc-context-text/);
  assert.match(stylesCss, /\.esc-option-tradeoffs/);
  assert.match(stylesCss, /\.esc-followup-thread/);
});

test('164-AC1: unstructured report with indented numbered list and trailing Yes/No confirmation yields confirm mode, empty options, question-first summary, and report in context', () => {
  const reportEsc = [
    'Headline findings from the report:',
    '  1. Wave 3 landed 4 PRs cleanly.',
    '  2. Two docs tickets remain open.',
    '  3. Issue #42 is ready to close.',
    '  4. One follow-up nit was logged.',
    '',
    'Would you like me to:',
    '1. Close #42, and',
    '2. File a follow-up ticket?',
  ].join('\n');

  const parsed = parseEscalationContent(reportEsc, { issue: 42 });
  assert.equal(parsed.decisionType, 'confirm');
  assert.deepEqual(parsed.options, []);
  assert.match(parsed.summary, /^Would you like me to:/);
  assert.match(parsed.summary, /Close #42/);
  assert.match(parsed.summary, /File a follow-up ticket\?/);
  assert.doesNotMatch(parsed.summary, /Headline findings|Wave 3 landed/);
  assert.match(parsed.context, /Headline findings from the report:/);
  assert.match(parsed.context, /1\. Wave 3 landed 4 PRs cleanly\./);
  assert.match(parsed.context, /4\. One follow-up nit was logged\./);

  // Also check both planner transcript escalation and @operator board post via buildFullState
  const nowMs = Date.parse('2026-11-15T10:00:00Z');
  const appData = path.join(work, 'appdata-164-ac1');
  const plannerRepo = initRepo('ac1-planner-repo');
  const plannerSwarmId = makeUuid(601);
  writeSwarm(appData, plannerSwarmId, {
    members: {
      coordinator: { conversation_id: plannerSwarmId, role: 'coordinator', killed: false },
      'dev-42': { conversation_id: makeUuid(6011), role: 'dev', killed: false },
    },
    msgs: [
      { seq: 1, time: '2026-11-15 09:58:00', agent: 'coordinator', kind: 'brief', text: `[#42] @dev-42 WORKSPACE_PATH: ${plannerRepo}` },
    ],
    transcripts: {
      [plannerSwarmId]: [
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-15T09:59:00Z',
          content: reportEsc,
        },
      ],
    },
  });
  const plannerSnap = buildFullState(
    { requestedSwarmId: plannerSwarmId, explicitRepoDir: plannerRepo },
    null,
    { appDataDirs: [appData], noRefresh: true, nowMs }
  );
  assert.ok(plannerSnap.escalation, 'Expected planner report escalation to surface');
  assert.equal(plannerSnap.escalation.decisionType, 'confirm');
  assert.deepEqual(plannerSnap.escalation.options, []);
  assert.match(plannerSnap.escalation.summary, /^Would you like me to:/);
  assert.match(plannerSnap.escalation.context, /Wave 3 landed 4 PRs cleanly/);

  // Direct board post with @operator also propagates decisionType and options via buildFullState
  const boardSwarmId = makeUuid(602);
  const boardSnap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: boardSwarmId,
        isLocalBoard: false,
        title: 'Confirm Escalation Board Test',
        members: {
          coordinator: { conversation_id: boardSwarmId, role: 'coordinator', killed: false },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      transitions: [],
      prs: [],
      issues: { 42: { number: 42, title: 'Cleanup audit', state: 'OPEN', labels: [] } },
      boardMsgs: [
        {
          seq: 2,
          time: '2026-11-15 09:59:00',
          agent: 'coordinator',
          kind: 'post',
          text: `@operator [#42]\n${reportEsc}`,
        },
      ],
    },
    { nowMs }
  );
  assert.ok(boardSnap.escalation, 'Expected @operator report escalation to surface');
  assert.equal(boardSnap.escalation.decisionType, 'confirm');
  assert.deepEqual(boardSnap.escalation.options, []);
  assert.match(boardSnap.escalation.summary, /^Would you like me to:/);
  assert.match(boardSnap.escalation.context, /Wave 3 landed 4 PRs cleanly/);

  for (const prompt of [
    'All checks passed.\n\nShould I merge PR #77 now?',
    'Branch is clean.\n\nDo you want me to delete the merged worktree?',
    'Tests are green.\n\nOK to promote PR #88 to Ready?',
    'Staging is verified.\n\nProceed with tagging v0.7.0?',
  ]) {
    const p = parseEscalationContent(prompt);
    assert.equal(p.decisionType, 'confirm', `Expected confirm for: ${prompt}`);
    assert.deepEqual(p.options, []);
    assert.doesNotMatch(p.summary, /^(?:All checks passed|Branch is clean|Tests are green|Staging is verified)/);
    assert.ok(p.context.length > 0, `Expected preceding text moved to context for: ${prompt}`);
  }
});

test('164-AC2: structured choice keeps choice mode with deduplicated IDs, Question + Confirm: Yes / No yields confirm mode, and open questions yield open mode', () => {
  const structuredChoice = [
    '[NEEDS_DECISION] #188 — Runner digest policy',
    'Summary: Choose how to handle mismatched digests.',
    'Options:',
    '- A) Pin task digests',
    '  Pros: Deterministic builds',
    '  Cons: Manifest updates needed',
    '- B) Override at runtime',
    '  Pros: Zero manifest edits',
    '  Cons: Masks drift',
    '- C) Layer per-task images',
    '- A) Pin task digests (duplicate)',
    'Recommendation: Option A',
  ].join('\n');
  const parsedChoice = parseEscalationContent(structuredChoice);
  assert.equal(parsedChoice.decisionType, 'choice');
  assert.deepEqual(
    parsedChoice.options.map((o) => o.id),
    ['A', 'B', 'C']
  );
  assert.deepEqual(parsedChoice.options[0].pros, ['Deterministic builds']);
  assert.deepEqual(parsedChoice.options[1].cons, ['Masks drift']);

  const structuredConfirm = [
    '[NEEDS_DECISION] #164 — Close stale ticket',
    'Question: Close #42 and open a follow-up cleanup issue?',
    'Confirm: Yes / No',
    'Context:',
    '- #42 has all acceptance checks merged in PR #51.',
  ].join('\n');
  const parsedConfirm = parseEscalationContent(structuredConfirm);
  assert.equal(parsedConfirm.decisionType, 'confirm');
  assert.deepEqual(parsedConfirm.options, []);
  assert.equal(parsedConfirm.summary, 'Close #42 and open a follow-up cleanup issue?');
  assert.match(parsedConfirm.context, /#42 has all acceptance checks merged/);

  const openEsc = parseEscalationContent(
    '[NEEDS_DECISION] #165 — Retry timeout\nSummary: What timeout value should the client use?'
  );
  assert.equal(openEsc.decisionType, 'open');
  assert.deepEqual(openEsc.options, []);
});

test('164-AC3: fallback choice extraction keeps top-level lettered options and inline (a)/(b) while deduplicating IDs and ignoring indented/conjunctive lists', () => {
  const topOptionPrefix = parseEscalationContent(
    [
      'Select a storage backend:',
      'Option A: SQLite WAL',
      'Option B: JSONL append log',
    ].join('\n')
  );
  assert.equal(topOptionPrefix.decisionType, 'choice');
  assert.deepEqual(
    topOptionPrefix.options.map((o) => o.id),
    ['A', 'B']
  );

  const topLetteredWithDup = parseEscalationContent(
    [
      'Pick a retry strategy:',
      'A) Exponential backoff',
      'B) Fixed 2s delay',
      'A) Duplicate label',
    ].join('\n')
  );
  assert.equal(topLetteredWithDup.decisionType, 'choice');
  assert.deepEqual(
    topLetteredWithDup.options.map((o) => o.id),
    ['A', 'B']
  );

  const inlineChoice = parseEscalationContent(
    'Which transport should we use: (a) Unix socket, or (b) localhost TCP?'
  );
  assert.equal(inlineChoice.decisionType, 'choice');
  assert.deepEqual(
    inlineChoice.options.map((o) => o.id),
    ['A', 'B']
  );

  const indentedSubList = parseEscalationContent(
    [
      'Audit findings:',
      '  A) Indented sub-item one',
      '  B) Indented sub-item two',
      '  1. Indented numbered step',
      '  2. Another numbered step',
      '',
      'Should I continue?',
    ].join('\n')
  );
  assert.equal(indentedSubList.decisionType, 'confirm');
  assert.deepEqual(indentedSubList.options, []);

  const conjunctiveList = parseEscalationContent(
    [
      'Do you want me to:',
      '1. Merge PR #90, and',
      '2. Prune the worktree?',
    ].join('\n')
  );
  assert.equal(conjunctiveList.decisionType, 'confirm');
  assert.deepEqual(conjunctiveList.options, []);

  const conjunctiveLettered = parseEscalationContent(
    [
      'Would you like me to:',
      'A) Close #90, and',
      'B) File a follow-up ticket?',
    ].join('\n')
  );
  assert.equal(conjunctiveLettered.decisionType, 'confirm');
  assert.deepEqual(conjunctiveLettered.options, []);
});

test('164-AC4: header UI renders Yes, proceed / No buttons in confirm mode, hides Request pros & cons when < 2 options, and preserves choice UI', async () => {
  const harness = mountHeaderBannerHarness();

  const confirmHtml = harness.render(
    {
      key: 'sw:board:confirm1',
      kind: 'decision',
      decisionType: 'confirm',
      issue: 164,
      source: 'Coordinator',
      headline: '#164 — Close #42',
      summary: 'Would you like me to close #42 and file a follow-up ticket?',
      context: 'Report summary line 1.',
      options: [],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full confirm text',
    },
    [{ issue: 164 }]
  );
  assert.match(confirmHtml, /id="btn-esc-confirm-yes"/);
  assert.match(confirmHtml, /Yes, proceed/);
  assert.match(confirmHtml, /id="btn-esc-confirm-no"/);
  assert.match(confirmHtml, />No</);
  assert.doesNotMatch(confirmHtml, /esc-option-btn/);
  assert.doesNotMatch(confirmHtml, /id="btn-esc-pros-cons"|Request pros &amp; cons/);

  await harness.listeners.get('btn-esc-confirm-yes:click')();
  assert.equal(harness.actionCalls.length, 1);
  assert.equal(harness.actionCalls[0].action, 'directive');
  assert.equal(harness.actionCalls[0].escalationKey, 'sw:board:confirm1');
  assert.match(harness.actionCalls[0].text, /yes/i);
  assert.equal(harness.ui.locallyDismissedKeys.has('sw:board:confirm1'), true);
  assert.equal(harness.byId['escalation-container'].classList.contains('hidden'), true);

  const confirmNoHtml = harness.render(
    {
      key: 'sw:board:confirm2',
      kind: 'decision',
      decisionType: 'confirm',
      issue: 164,
      source: 'Coordinator',
      summary: 'Should I merge PR #55?',
      context: '',
      options: [],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full confirm 2',
    },
    [{ issue: 164 }]
  );
  assert.match(confirmNoHtml, /id="btn-esc-confirm-no"/);
  await harness.listeners.get('btn-esc-confirm-no:click')();
  assert.equal(harness.actionCalls.length, 2);
  assert.equal(harness.actionCalls[1].action, 'directive');
  assert.equal(harness.actionCalls[1].escalationKey, 'sw:board:confirm2');
  assert.match(harness.actionCalls[1].text, /\bno\b/i);
  assert.equal(harness.ui.locallyDismissedKeys.has('sw:board:confirm2'), true);

  const openHtml = harness.render(
    {
      key: 'sw:board:open1',
      kind: 'decision',
      decisionType: 'open',
      issue: 164,
      source: 'Coordinator',
      summary: 'What timeout threshold should we use?',
      context: '',
      options: [],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full open text',
    },
    [{ issue: 164 }]
  );
  assert.doesNotMatch(openHtml, /id="btn-esc-pros-cons"|Request pros &amp; cons/);
  assert.doesNotMatch(openHtml, /id="btn-esc-confirm-yes"/);

  const singleOptionChoiceHtml = harness.render(
    {
      key: 'sw:board:single-choice1',
      kind: 'decision',
      decisionType: 'choice',
      issue: 164,
      source: 'Coordinator',
      summary: 'Confirm single fallback option.',
      context: '',
      options: [{ id: 'A', label: 'A) Proceed anyway', replyText: 'Option A: Proceed anyway', pros: [], cons: [] }],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full single option text',
    },
    [{ issue: 164 }]
  );
  assert.match(singleOptionChoiceHtml, /esc-option-btn/);
  assert.doesNotMatch(singleOptionChoiceHtml, /id="btn-esc-pros-cons"|Request pros &amp; cons/);
  assert.doesNotMatch(singleOptionChoiceHtml, /id="btn-esc-confirm-yes"/);

  const choiceHtml = harness.render(
    {
      key: 'sw:board:choice1',
      kind: 'decision',
      decisionType: 'choice',
      issue: 164,
      source: 'Coordinator',
      summary: 'Pick SQLite or JSONL.',
      context: '',
      options: [
        { id: 'A', label: 'A) SQLite', replyText: 'Option A: SQLite', pros: [], cons: [] },
        { id: 'B', label: 'B) JSONL', replyText: 'Option B: JSONL', pros: [], cons: [] },
      ],
      recommendation: '',
      recommendedOptionId: '',
      fullText: 'full choice text',
    },
    [{ issue: 164 }]
  );
  assert.match(choiceHtml, /esc-option-btn/);
  assert.match(choiceHtml, /id="btn-esc-pros-cons"/);
  assert.doesNotMatch(choiceHtml, /id="btn-esc-confirm-yes"/);
});

test('164-AC5: SKILL.md documents Question + Confirm: Yes / No format within byte budget', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md'), 'utf-8');
  assert.match(skillMd, /Question:/);
  assert.match(skillMd, /Confirm:\s*Yes\s*\/\s*No/);
  const totalBytes = Buffer.byteLength(skillMd, 'utf8');
  assert.ok(totalBytes < 24_000, `SKILL.md total bytes (${totalBytes}) must be < 24000`);
  const body = skillMd.replace(/^---\n[\s\S]*?\n---\n/, '');
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  assert.ok(bodyBytes <= 20_000, `SKILL.md body bytes (${bodyBytes}) must be <= 20000`);
});
