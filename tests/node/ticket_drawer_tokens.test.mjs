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

// Acceptance tests for Issue #84: per-ticket token usage aggregation in
// ledger.mjs/state.mjs (live + ledger deduplication, reaped & merged retention,
// daemon exclusion, empty state, bundle detection), detail drawer Token Use
// rendering, pipeline card non-regression, and Demo Mode offline preview.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const demo = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const { readBoardUiSource } = await import('./_board_ui_src.mjs');

const { LedgerStore, buildFullState, invalidateStateSnapshotCache } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-12T10:00:00Z');

function makeTempProject(t, prefix = 'coord-drawer-tokens-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const appDataDir = path.join(root, 'appdata');
  const gitDir = path.join(repoDir, '.git');
  const cfgDir = path.join(repoDir, '.agents', 'coordinator');
  const runtimeDir = path.join(cfgDir, 'runtime');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/${SLUG}.git\n`
  );
  fs.writeFileSync(path.join(cfgDir, 'coordinator.json'), JSON.stringify({ base_branch: 'main' }));
  return { root, repoDir, runtimeDir, appDataDir };
}

function writeSwarmFiles(appDataDir, swarmId, members, boardLines = []) {
  const swarmDir = path.join(appDataDir, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(
    path.join(swarmDir, 'members.json'),
    JSON.stringify({ title: `Swarm ${swarmId}`, members })
  );
  const text = boardLines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
  fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), text ? `${text}\n` : '');
}

function writeTranscriptLines(appDataDir, convId, rows) {
  const dir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  );
}

function writeTransitions(runtimeDir, rows) {
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  );
}

function writeLedgerJsonl(runtimeDir, rows) {
  const header = { ledgerFormat: 2, repoSlug: SLUG, updatedAtMs: T0 };
  const lines = [header, ...rows].map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(path.join(runtimeDir, 'board_ledger.jsonl'), lines);
}

function renderCardAndDrawer(ticket) {
  const uiSrc = readBoardUiSource(BOARD_DIR);
  const extractFn = (name) => {
    const start = uiSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Expected ${name} in board UI`);
    const end = uiSrc.indexOf('\n}\n', start);
    assert.ok(end > start, `Expected closing brace for ${name}`);
    return uiSrc.slice(start, end + 2);
  };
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
  const ui = {
    demoMode: false,
    drawerIssue: ticket.issue,
    controlsRenderedForKey: '',
    drawerTranscriptWorker: '',
    lastData: {
      repo: { webBaseUrl: `https://github.com/${SLUG}`, settleSeconds: 300 },
      availableModels: [],
      tickets: [ticket],
    },
  };
  const fnNames = [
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
    'renderTicketCard',
    'renderDrawer',
  ];
  const src = `${fnNames.map(extractFn).join('\n')}\nreturn { renderTicketCard, renderDrawer };`;
  const { renderTicketCard, renderDrawer } = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'isFileUrl',
    'linkifyRepoRefs',
    'explainWorkerState',
    'explainWorkerRole',
    'explainSubPhase',
    'getGatesForRepo',
    'postOperatorAction',
    'openFileInHost',
    'openConversationInHost',
    'closeDrawer',
    'syncTooltipAtPointer',
    src
  )(
    { getElementById: (id) => elements[id] || null },
    ui,
    escHtml,
    (title, body) => `data-tip-title="${escHtml(title)}" data-tip="${escHtml(body)}"`,
    (u) => u || '#',
    (u) => /^file:\/\//i.test(String(u ?? '').trim()),
    (txt) => txt,
    () => '',
    () => '',
    () => '',
    () => [{ id: 1, short: '1. Plan', title: '1. Plan', hint: '' }],
    async () => true,
    () => {},
    () => {},
    () => {},
    () => {}
  );
  const cardHtml = renderTicketCard(ticket);
  renderDrawer();
  return { cardHtml, drawerHtml: bodyEl.innerHTML, fullDrawerHtml: `${headerEl.innerHTML}\n${bodyEl.innerHTML}` };
}

function visibleText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTokenUseSection(drawerHtml) {
  const html = String(drawerHtml || '');
  const headingMatch = /<div class="section-heading">[^<]*Token Use[^<]*<\/div>/i.exec(html);
  if (!headingMatch) return '';
  const start = headingMatch.index;
  const rest = html.slice(start + headingMatch[0].length);
  const nextHeading = /<div class="section-heading">/i.exec(rest);
  return nextHeading ? html.slice(start, start + headingMatch[0].length + nextHeading.index) : html.slice(start);
}

function extractTokenWorkerRowText(tokenSectionHtml, workerName) {
  const chunks = String(tokenSectionHtml || '').split(/<div class="list-item"/i);
  const match = chunks.find((chunk) => chunk.includes(workerName));
  return match ? visibleText(`<div class="list-item"${match}`) : '';
}

test('AC1: pipeline cards in pipeline.js render zero token counts or token pills', () => {
  const ticketWithTokens = {
    issue: 841,
    title: 'Pipeline card must hide token counts',
    issueUrl: `https://github.com/${SLUG}/issues/841`,
    epic: 'area:board',
    gate: 4,
    fastTrack: false,
    acCount: 3,
    paused: false,
    pr: null,
    activeWorker: {
      name: 'dev-841',
      conversationId: 'conv-841',
      model: 'claude-sonnet-4-6',
      state: 'working',
      steps: 12,
      activity: 'Editing drawer',
      quotaError: false,
    },
    workers: [],
    events: [],
    tokenUsage: {
      known: true,
      input_tokens: 12345,
      output_tokens: 2438,
      uncached_tokens: 14783,
      cache_read_tokens: 89112,
      bundled: false,
      bundleIssues: [],
      workers: [
        {
          name: 'dev-841',
          role: 'developer',
          model: 'claude-sonnet-4-6',
          conversationId: 'conv-841',
          input_tokens: 12345,
          output_tokens: 2438,
          uncached_tokens: 14783,
          cache_read_tokens: 89112,
        },
      ],
    },
  };

  const { cardHtml } = renderCardAndDrawer(ticketWithTokens);
  const cardText = visibleText(cardHtml);
  for (const forbidden of ['14,783', '14783', '12,345', '2,438', '89,112', 'Token Use', 'uncached', 'cache read']) {
    assert.equal(cardText.includes(forbidden), false, `Card HTML must not display "${forbidden}"`);
  }
});

test('AC2: detail drawer renders Token Use totals and per-worker breakdown when counts exist', (t) => {
  invalidateStateSnapshotCache();
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '11111111-1111-4111-8111-111111111111';
  const devConv = '22222222-2222-4222-8222-222222222217';
  const trConv = '33333333-3333-4333-8333-333333333317';
  const advConv = '44444444-4444-4444-8444-444444444417';

  writeTranscriptLines(appDataDir, devConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 10120, output_tokens: 2340, cache_read_tokens: 41500 },
  ]);
  writeTranscriptLines(appDataDir, trConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 3110, output_tokens: 620, cache_read_tokens: 9200 },
  ]);
  writeTranscriptLines(appDataDir, advConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 4550, output_tokens: 890, cache_read_tokens: 15300 },
  ]);
  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'dev-17': { conversation_id: devConv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'waiting' },
      'test-rev-17': { conversation_id: trConv, role: 'test-rev', model: 'gemini-2.5-pro', killed: true, wake_mode: 'waiting' },
      'adv-rev-17': { conversation_id: advConv, role: 'adv-rev', model: 'claude-opus-4-6', killed: false, wake_mode: 'working' },
    },
    [{ seq: 1, time: '2026-11-12 10:05:00', agent: 'coordinator', kind: 'brief', text: `@dev-17 [#17] WORKSPACE_PATH: ${repoDir}` }]
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-12T10:05:00Z', issue: 17, event: 'PLAN_APPROVED', agent: 'coordinator' },
  ]);

  const snap = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: new LedgerStore({ repoRoot: repoDir }), nowMs: T0 + 10_000 }
  );
  const ticket17 = snap.tickets.find((x) => x.issue === 17);
  assert.ok(ticket17, 'expected ticket #17');
  assert.ok(ticket17.tokenUsage, 'expected ticket17.tokenUsage attached by buildFullState');
  assert.equal(ticket17.tokenUsage.known, true);
  assert.equal(ticket17.tokenUsage.input_tokens, 17780);
  assert.equal(ticket17.tokenUsage.output_tokens, 3850);
  assert.equal(ticket17.tokenUsage.uncached_tokens, 21630);
  assert.equal(ticket17.tokenUsage.cache_read_tokens, 66000);
  assert.equal(ticket17.tokenUsage.workers.length, 3);

  const byName = Object.fromEntries(ticket17.tokenUsage.workers.map((w) => [w.name, w]));
  assert.deepEqual(byName['dev-17'], {
    name: 'dev-17',
    role: 'developer',
    model: 'claude-sonnet-4-6',
    conversationId: devConv,
    input_tokens: 10120,
    output_tokens: 2340,
    uncached_tokens: 12460,
    cache_read_tokens: 41500,
  });
  assert.deepEqual(byName['test-rev-17'], {
    name: 'test-rev-17',
    role: 'test_reviewer',
    model: 'gemini-2.5-pro',
    conversationId: trConv,
    input_tokens: 3110,
    output_tokens: 620,
    uncached_tokens: 3730,
    cache_read_tokens: 9200,
  });
  assert.deepEqual(byName['adv-rev-17'], {
    name: 'adv-rev-17',
    role: 'code_reviewer',
    model: 'claude-opus-4-6',
    conversationId: advConv,
    input_tokens: 4550,
    output_tokens: 890,
    uncached_tokens: 5440,
    cache_read_tokens: 15300,
  });

  const { drawerHtml } = renderCardAndDrawer(ticket17);
  const tokenSectionHtml = extractTokenUseSection(drawerHtml);
  assert.ok(tokenSectionHtml, 'expected Token Use section in drawer HTML');
  const tokenText = visibleText(tokenSectionHtml);

  assert.equal(ticket17.tokenUsage.bundled, false);
  assert.equal(/bundle/i.test(tokenText), false, 'non-bundled ticket must not show bundle note');
  assert.match(tokenText, /21,630/);
  assert.match(tokenText, /17,780/);
  assert.match(tokenText, /3,850/);
  assert.match(tokenText, /66,000/);

  const devRow = extractTokenWorkerRowText(tokenSectionHtml, 'dev-17');
  assert.match(devRow, /claude-sonnet-4-6/);
  assert.match(devRow, /12,460/);
  assert.match(devRow, /10,120/);
  assert.match(devRow, /2,340/);
  assert.match(devRow, /41,500/);

  const trRow = extractTokenWorkerRowText(tokenSectionHtml, 'test-rev-17');
  assert.match(trRow, /gemini-2\.5-pro/);
  assert.match(trRow, /3,730/);
  assert.match(trRow, /3,110/);
  assert.match(trRow, /620/);
  assert.match(trRow, /9,200/);

  const advRow = extractTokenWorkerRowText(tokenSectionHtml, 'adv-rev-17');
  assert.match(advRow, /claude-opus-4-6/);
  assert.match(advRow, /5,440/);
  assert.match(advRow, /4,550/);
  assert.match(advRow, /890/);
  assert.match(advRow, /15,300/);
});

test('AC3: live + ledger deduplication avoids double counting while preserving reaped workers and merged tickets', (t) => {
  invalidateStateSnapshotCache();
  assert.equal(typeof board.summarizeTicketTokenUsage, 'function', 'summarizeTicketTokenUsage must be exported');

  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '11111111-1111-4111-8111-111111111121';
  const liveDev21Conv = '22222222-2222-4222-8222-222222222221';
  const reapedTr21Conv = '33333333-3333-4333-8333-333333333321';

  // Seed on-disk board_ledger.jsonl with:
  // - #21: dev-21 (older counts than live transcript), reaped test-rev-21 (absent from members.json),
  //        and name-fallback adv-rev-21 (no conversationId)
  // - #22: merged ticket with zero live workers in swarm
  writeLedgerJsonl(runtimeDir, [
    {
      key: `${SLUG}#21`,
      repoSlug: SLUG,
      issue: 21,
      title: 'Ticket 21 live plus reaped',
      area: 'area:board',
      gate: 4,
      merged: false,
      devModel: 'claude-sonnet-4-6',
      advModel: 'gemini-2.5-pro',
      workerTokenUsage: {
        [liveDev21Conv]: {
          role: 'developer',
          name: 'dev-21',
          conversationId: liveDev21Conv,
          input_tokens: 5000,
          output_tokens: 1000,
          cache_read_tokens: 12000,
        },
        [reapedTr21Conv]: {
          role: 'test_reviewer',
          name: 'test-rev-21',
          conversationId: reapedTr21Conv,
          input_tokens: 2100,
          output_tokens: 400,
          cache_read_tokens: 6300,
        },
        'adv-rev-21': {
          role: 'code_reviewer',
          name: 'adv-rev-21',
          conversationId: '',
          input_tokens: 3000,
          output_tokens: 500,
          cache_read_tokens: 8000,
        },
      },
      updatedAtMs: T0,
    },
    {
      key: `${SLUG}#22`,
      repoSlug: SLUG,
      issue: 22,
      prNumber: 122,
      title: 'Ticket 22 already merged',
      area: 'area:board',
      gate: 6,
      merged: true,
      devModel: 'claude-opus-4-6',
      advModel: 'gemini-2.5-pro',
      workerTokenUsage: {
        '22222222-2222-4222-8222-222222222222': {
          role: 'developer',
          name: 'dev-22',
          conversationId: '22222222-2222-4222-8222-222222222222',
          input_tokens: 9100,
          output_tokens: 1900,
          cache_read_tokens: 27000,
        },
        '44444444-4444-4444-8444-444444444422': {
          role: 'code_reviewer',
          name: 'adv-rev-22',
          conversationId: '44444444-4444-4444-8444-444444444422',
          input_tokens: 4100,
          output_tokens: 800,
          cache_read_tokens: 11200,
        },
      },
      updatedAtMs: T0 + 1000,
    },
  ]);

  // Live transcript for dev-21 advanced monotonically past ledger row
  writeTranscriptLines(appDataDir, liveDev21Conv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 7400, output_tokens: 1500, cache_read_tokens: 19500 },
  ]);
  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'dev-21': { conversation_id: liveDev21Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'working' },
      // adv-rev-21 has no conversation_id and partial lower/higher fields to verify monotonic max fallback by name
      'adv-rev-21': {
        conversation_id: '',
        role: 'adv-rev',
        model: 'gemini-2.5-pro',
        killed: false,
        wake_mode: 'waiting',
        tokenUsage: { input_tokens: 2500, output_tokens: 700, cache_read_tokens: 7000 },
      },
    },
    [{ seq: 1, time: '2026-11-12 10:05:00', agent: 'coordinator', kind: 'brief', text: `@dev-21 [#21] WORKSPACE_PATH: ${repoDir}` }]
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-12T10:01:00Z', issue: 21, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 2, ts: '2026-11-12T10:02:00Z', issue: 22, pr: 122, event: 'MERGED', agent: 'pr-mgr' },
  ]);

  const snap = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: new LedgerStore({ repoRoot: repoDir }), nowMs: T0 + 5000 }
  );

  // #21 expected totals:
  // dev-21 (live wins monotonically): 7400 in, 1500 out, 19500 cache
  // test-rev-21 (reaped from ledger): 2100 in, 400 out, 6300 cache
  // adv-rev-21 (field-wise max by name): max(3000,2500)=3000 in, max(500,700)=700 out, max(8000,7000)=8000 cache
  // Total: 12500 in, 2600 out, 15100 uncached, 33800 cache
  const t21 = snap.tickets.find((x) => x.issue === 21);
  assert.ok(t21?.tokenUsage, 'expected tokenUsage on #21');
  assert.equal(t21.tokenUsage.known, true);
  assert.equal(t21.tokenUsage.input_tokens, 12500);
  assert.equal(t21.tokenUsage.output_tokens, 2600);
  assert.equal(t21.tokenUsage.uncached_tokens, 15100);
  assert.equal(t21.tokenUsage.cache_read_tokens, 33800);
  assert.equal(t21.tokenUsage.workers.length, 3);
  const tr21 = t21.tokenUsage.workers.find((w) => w.name === 'test-rev-21');
  assert.ok(tr21, 'reaped test-rev-21 must be retained from ledger');
  assert.equal(tr21.uncached_tokens, 2500);

  // #22 merged ticket retains saved ledger worker counts
  const t22 = snap.tickets.find((x) => x.issue === 22);
  assert.ok(t22?.tokenUsage, 'expected tokenUsage on merged #22');
  assert.equal(t22.tokenUsage.known, true);
  assert.equal(t22.tokenUsage.input_tokens, 13200);
  assert.equal(t22.tokenUsage.output_tokens, 2700);
  assert.equal(t22.tokenUsage.uncached_tokens, 15900);
  assert.equal(t22.tokenUsage.cache_read_tokens, 38200);
  assert.equal(t22.tokenUsage.workers.length, 2);
  assert.equal(t22.tokenUsage.workers.find((w) => w.name === 'dev-22')?.model, 'claude-opus-4-6');

  // Guard against NaN / malformed values poisoning Math.max
  const guarded = board.summarizeTicketTokenUsage({
    workers: [
      {
        name: 'dev-99',
        kind: 'dev',
        conversationId: 'conv-99',
        model: 'claude-sonnet-4-6',
        tokenUsage: { input_tokens: NaN, output_tokens: -5, cache_read_tokens: 'bad' },
      },
    ],
    ledgerRecord: {
      workerTokenUsage: {
        'conv-99': {
          role: 'developer',
          name: 'dev-99',
          conversationId: 'conv-99',
          input_tokens: 400,
          output_tokens: 100,
          cache_read_tokens: 900,
        },
      },
    },
  });
  assert.equal(guarded.known, true);
  assert.equal(guarded.input_tokens, 400);
  assert.equal(guarded.output_tokens, 100);
  assert.equal(guarded.uncached_tokens, 500);
  assert.equal(guarded.cache_read_tokens, 900);

  // Duplicate keyed by conversationId where ledger holds higher counts on some fields
  const convMax = board.summarizeTicketTokenUsage({
    workers: [
      {
        name: 'dev-88',
        kind: 'dev',
        conversationId: 'conv-x',
        model: 'claude-sonnet-4-6',
        tokenUsage: { input_tokens: 300, output_tokens: 50, cache_read_tokens: 1000 },
      },
    ],
    ledgerRecord: {
      workerTokenUsage: {
        'conv-x': {
          role: 'developer',
          name: 'dev-88',
          conversationId: 'conv-x',
          input_tokens: 900,
          output_tokens: 40,
          cache_read_tokens: 2500,
        },
      },
    },
  });
  assert.equal(convMax.known, true);
  assert.equal(convMax.workers.length, 1);
  assert.equal(convMax.input_tokens, 900);
  assert.equal(convMax.output_tokens, 50);
  assert.equal(convMax.uncached_tokens, 950);
  assert.equal(convMax.cache_read_tokens, 2500);
});

test('AC4: standing daemons stay out of ticket totals and missing token records show "No token use recorded"', (t) => {
  invalidateStateSnapshotCache();
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '11111111-1111-4111-8111-111111111131';
  const coordConv = swarmId;
  const prMgrConv = '55555555-5555-4555-8555-555555555531';
  const monConv = '66666666-6666-4666-8666-666666666631';
  const dev31Conv = '22222222-2222-4222-8222-222222222231';
  const dev33Conv = '22222222-2222-4222-8222-222222222233';

  // Standing daemons have huge token counts that must NEVER enter ticket totals
  writeTranscriptLines(appDataDir, coordConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 99999, output_tokens: 11111, cache_read_tokens: 88888 },
  ]);
  writeTranscriptLines(appDataDir, prMgrConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 77777, output_tokens: 22222, cache_read_tokens: 66666 },
  ]);
  writeTranscriptLines(appDataDir, monConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 33333, output_tokens: 4444, cache_read_tokens: 55555 },
  ]);
  // #31 worker has transcript WITHOUT any token fields
  writeTranscriptLines(appDataDir, dev31Conv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', content: 'Reading spec without token telemetry.' },
  ]);
  // #33 worker has real counts
  writeTranscriptLines(appDataDir, dev33Conv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 1200, output_tokens: 300, cache_read_tokens: 4000 },
  ]);

  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      coordinator: { conversation_id: coordConv, role: 'coordinator', model: 'gemini-2.5-pro', killed: false, wake_mode: 'waiting' },
      'pr-mgr': { conversation_id: prMgrConv, role: 'pr-mgr', model: 'gemini-2.5-flash', killed: false, wake_mode: 'waiting' },
      monitor: { conversation_id: monConv, role: 'monitor', model: 'gemini-2.5-flash', killed: false, wake_mode: 'waiting' },
      'dev-31': { conversation_id: dev31Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'working' },
      'dev-33': { conversation_id: dev33Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'working' },
    },
    [
      { seq: 1, time: '2026-11-12 10:00:00', agent: 'coordinator', kind: 'brief', text: `@dev-31 [#31] WORKSPACE_PATH: ${repoDir}` },
      { seq: 2, time: '2026-11-12 10:01:00', agent: 'coordinator', kind: 'brief', text: `@dev-33 [#33] WORKSPACE_PATH: ${repoDir}` },
    ]
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-12T10:00:00Z', issue: 31, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 2, ts: '2026-11-12T10:01:00Z', issue: 32, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 3, ts: '2026-11-12T10:02:00Z', issue: 33, event: 'PLAN_APPROVED', agent: 'coordinator' },
  ]);

  const snap = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: new LedgerStore({ repoRoot: repoDir }), nowMs: T0 + 10_000 }
  );

  for (const emptyIssue of [31, 32]) {
    const tEmpty = snap.tickets.find((x) => x.issue === emptyIssue);
    assert.ok(tEmpty?.tokenUsage, `expected tokenUsage object on #${emptyIssue}`);
    assert.equal(tEmpty.tokenUsage.known, false);
    assert.equal(tEmpty.tokenUsage.input_tokens, 0);
    assert.equal(tEmpty.tokenUsage.output_tokens, 0);
    assert.equal(tEmpty.tokenUsage.uncached_tokens, 0);
    assert.equal(tEmpty.tokenUsage.cache_read_tokens, 0);
    assert.deepEqual(tEmpty.tokenUsage.workers, []);

    const { drawerHtml } = renderCardAndDrawer(tEmpty);
    const tokenText = visibleText(extractTokenUseSection(drawerHtml));
    assert.match(tokenText, /No token use recorded/i);
    assert.equal(/\d/.test(tokenText), false, 'Empty Token Use section must show no numeric digits as spend');
  }

  const t33 = snap.tickets.find((x) => x.issue === 33);
  assert.equal(t33.tokenUsage.known, true);
  assert.equal(t33.tokenUsage.input_tokens, 1200);
  assert.equal(t33.tokenUsage.output_tokens, 300);
  assert.equal(t33.tokenUsage.uncached_tokens, 1500);
  assert.equal(t33.tokenUsage.cache_read_tokens, 4000);
  assert.equal(t33.tokenUsage.workers.length, 1);

  // Direct check that daemon names never enter ticket totals even if passed into workers/ledger
  const daemonOnly = board.summarizeTicketTokenUsage({
    workers: [
      { name: 'coordinator', role: 'coordinator', tokenUsage: { input_tokens: 9000, output_tokens: 1000, cache_read_tokens: 20000 } },
      { name: 'pr-mgr', role: 'pr-mgr', tokenUsage: { input_tokens: 4000, output_tokens: 500, cache_read_tokens: 8000 } },
    ],
    ledgerRecord: {
      workerTokenUsage: {
        coordinator: { name: 'coordinator', role: 'coordinator', input_tokens: 9000, output_tokens: 1000, cache_read_tokens: 20000 },
        'pr-mgr-1': { name: 'pr-mgr-1', role: 'pr-mgr', input_tokens: 4000, output_tokens: 500, cache_read_tokens: 8000 },
      },
    },
  });
  assert.equal(daemonOnly.known, false);
  assert.deepEqual(daemonOnly.workers, []);
});

test('AC5: bundled tickets note shared bundle worker counts, and Demo Mode seeds active + merged demo tickets', (t) => {
  invalidateStateSnapshotCache();
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '11111111-1111-4111-8111-111111111141';
  const bundleConv = '22222222-2222-4222-8222-222222222241';

  writeTranscriptLines(appDataDir, bundleConv, [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 8200, output_tokens: 1800, cache_read_tokens: 24000 },
  ]);
  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'dev-41-42': { conversation_id: bundleConv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'working' },
    },
    [
      {
        seq: 1,
        time: '2026-11-12 10:00:00',
        agent: 'coordinator',
        kind: 'brief',
        text: `@dev-41-42 [#41] [#42] Bundle for #41 and #42. WORKSPACE_PATH: ${repoDir}`,
      },
    ]
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-12T10:00:00Z', issue: 41, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 2, ts: '2026-11-12T10:00:00Z', issue: 42, event: 'PLAN_APPROVED', agent: 'coordinator' },
  ]);

  const snap = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: new LedgerStore({ repoRoot: repoDir }), nowMs: T0 + 10_000 }
  );

  for (const iss of [41, 42]) {
    const bt = snap.tickets.find((x) => x.issue === iss);
    assert.ok(bt?.tokenUsage, `expected tokenUsage on bundled #${iss}`);
    assert.equal(bt.tokenUsage.known, true);
    assert.equal(bt.tokenUsage.bundled, true);
    assert.deepEqual(bt.tokenUsage.bundleIssues, [41, 42]);
    assert.equal(bt.tokenUsage.uncached_tokens, 10000);

    const { drawerHtml } = renderCardAndDrawer(bt);
    const tokenText = visibleText(extractTokenUseSection(drawerHtml));
    assert.match(tokenText, /bundle/i);
    assert.match(tokenText, /shared/i);
    assert.match(tokenText, /10,000/);
  }

  // Demo Mode offline check (active + merged demo tickets)
  const demoSnap = buildFullState({ demo: true });
  assert.equal(demoSnap.demo, true);
  const demo419 = demoSnap.tickets.find((x) => x.issue === 419);
  const demo401 = demoSnap.tickets.find((x) => x.issue === 401);
  assert.ok(demo419?.tokenUsage?.known, 'Active demo ticket #419 must carry recorded tokenUsage');
  assert.ok(demo419.tokenUsage.uncached_tokens > 0);
  assert.ok(demo419.tokenUsage.cache_read_tokens > 0);
  assert.ok(demo419.tokenUsage.workers.length >= 2);

  assert.ok(demo401?.tokenUsage?.known, 'Merged demo ticket #401 must carry recorded tokenUsage');
  assert.equal(demo401.tokenUsage.input_tokens, 18400);
  assert.equal(demo401.tokenUsage.output_tokens, 4550);
  assert.equal(demo401.tokenUsage.uncached_tokens, 22950);
  assert.equal(demo401.tokenUsage.cache_read_tokens, 57600);

  for (const [demoTicket, expectedUncachedRe] of [
    [demo419, new RegExp(demo419.tokenUsage.uncached_tokens.toLocaleString('en-US'))],
    [demo401, /22,950/],
  ]) {
    const { cardHtml, drawerHtml } = renderCardAndDrawer(demoTicket);
    const tokenText = visibleText(extractTokenUseSection(drawerHtml));
    assert.match(tokenText, /Token Use/i);
    assert.equal(/No token use recorded/i.test(tokenText), false);
    assert.match(tokenText, expectedUncachedRe);
    assert.ok(!/[$€£¥]|\bUSD\b/i.test(tokenText), 'Demo Token Use must never show currency');
    assert.equal(visibleText(cardHtml).includes('Token Use'), false);
  }
});
