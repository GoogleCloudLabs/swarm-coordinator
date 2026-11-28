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

// Acceptance tests for Issue #18: incremental byte-0 transcript token counting,
// uncached vs cache_read medians/p90s, role split, coordinator & pr-mgr apart,
// bundle deduplication, byModelFamily median tokens, "no record" / unknown
// handling, zero dollar costs, scorecard --json, and demo mode.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const MAIN_PATH = path.join(BOARD_DIR, 'main.mjs');
const board = await import(MAIN_PATH);
const demo = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');

const {
  LedgerStore,
  auditProjectData,
  buildFullState,
  computeScorecard,
  removeProjectData,
  runScorecardCli,
} = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-08T10:00:00Z');

function visibleText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSectionById(html, id) {
  const re = new RegExp(`<(section|div)[^>]*id=["']${id}["'][\\s\\S]*?</\\1>`, 'i');
  return re.exec(String(html || ''))?.[0] || '';
}

function extractModelFamilySection(html) {
  const m = /<section class="score-panel">\s*<h2[^>]*>By Developer Model Family<\/h2>[\s\S]*?<\/section>/i.exec(
    String(html || '')
  );
  return m?.[0] || '';
}

function makeTempProject(t, prefix = 'coord-token-use-') {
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
  fs.writeFileSync(
    path.join(runtimeDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-08T12:00:00Z', repo_slug: SLUG })
  );
  return { root, repoDir, runtimeDir, appDataDir };
}

function writeSwarmFiles(appDataDir, swarmId, members, boardLine = '') {
  const swarmDir = path.join(appDataDir, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(
    path.join(swarmDir, 'members.json'),
    JSON.stringify({ title: `Swarm ${swarmId}`, members })
  );
  fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), boardLine ? `${boardLine}\n` : '');
  return swarmDir;
}

function transcriptPathFor(appDataDir, convId) {
  const dir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'transcript.jsonl');
}

function writeTransitions(runtimeDir, rows) {
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  );
}

function makeLedgerRow(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: extra.prNumber ?? 1000 + issue,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate: extra.merged === false ? 5 : 6,
    merged: extra.merged !== false,
    devModel: 'claude-sonnet-4-6',
    devFamily: 'Claude',
    advModel: 'gemini-2.5-pro',
    advFamily: 'Gemini Pro',
    advRounds: 1,
    steps: 20,
    updatedAtMs: T0 + issue * 60_000,
    ...extra,
  };
}

function makeTokenWorker(roleKey, name, convId, tokens, extra = {}) {
  return {
    role: roleKey,
    name,
    conversationId: convId,
    input_tokens: tokens.input_tokens,
    output_tokens: tokens.output_tokens,
    cache_read_tokens: tokens.cache_read_tokens,
    ...extra,
  };
}

test('AC1: reads >128 KiB transcript incrementally from byte 0, handles UTF-8 chunk boundaries, partial lines, truncation/inode change, and invalid fields', (t) => {
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '11111111-1111-4111-8111-111111111111';
  const devConv = '22222222-2222-4222-8222-222222222222';
  const trConv = '33333333-3333-4333-8333-333333333333';
  const advConv = '44444444-4444-4444-8444-444444444444';

  const devTranscript = transcriptPathFor(appDataDir, devConv);
  const lines = [];
  // Step at byte 0 (outside the 128 KiB tail)
  lines.push(
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 1200,
      output_tokens: 300,
      cache_read_tokens: 500,
    })
  );
  // Pad close to 256 KiB so the next line with multi-byte UTF-8 straddles byte 262,144
  let byteCount = Buffer.byteLength(lines[0] + '\n', 'utf8');
  const padPayload = 'a'.repeat(4000);
  let idx = 1;
  while (byteCount < 256 * 1024 - 4500) {
    const line = JSON.stringify({
      step_index: idx++,
      type: 'TOOL_RESULT',
      status: 'DONE',
      content: `Step ${idx} work log: ${padPayload}`,
    });
    lines.push(line);
    byteCount += Buffer.byteLength(line + '\n', 'utf8');
  }
  const gapTo256k = Math.max(0, 256 * 1024 - 120 - byteCount);
  if (gapTo256k > 60) {
    const padLine = JSON.stringify({
      step_index: idx++,
      type: 'TOOL_RESULT',
      status: 'DONE',
      content: 'b'.repeat(gapTo256k - 60),
    });
    lines.push(padLine);
    byteCount += Buffer.byteLength(padLine + '\n', 'utf8');
  }
  // This line starts before byte 262,144 and ends after it, with multi-byte UTF-8 characters
  const boundaryLine = JSON.stringify({
    step_index: idx++,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'é日本語🚀'.repeat(40),
    input_tokens: 100,
    output_tokens: 25,
    cache_read_tokens: 50,
  });
  const boundaryLineBytes = Buffer.byteLength(boundaryLine + '\n', 'utf8');
  assert.ok(
    byteCount < 256 * 1024 && byteCount + boundaryLineBytes > 256 * 1024,
    `boundary line must straddle 262,144 (start=${byteCount}, end=${byteCount + boundaryLineBytes})`
  );
  lines.push(boundaryLine);
  // Step with invalid / negative / non-numeric token fields (must be ignored, never corrupt or subtract)
  lines.push(
    JSON.stringify({
      step_index: idx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: -50,
      output_tokens: 'not-a-number',
      cache_read_tokens: null,
    })
  );
  // Step inside the 128 KiB tail
  lines.push(
    JSON.stringify({
      step_index: idx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 700,
      output_tokens: 175,
      cache_read_tokens: 1450,
    })
  );
  const initialContent = lines.join('\n') + '\n';
  assert.ok(Buffer.byteLength(initialContent, 'utf8') > 256 * 1024, 'fixture transcript must exceed 256 KiB');

  // Append a partial trailing line without newline
  const partialLine = '{"step_index":999,"type":"PLANNER_RESPONSE","input_tok';
  fs.writeFileSync(devTranscript, initialContent + partialLine, 'utf8');

  // Test-reviewer transcript without token fields; code-reviewer transcript with token fields
  fs.writeFileSync(
    transcriptPathFor(appDataDir, trConv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Tests LGTM' }) + '\n'
  );
  fs.writeFileSync(
    transcriptPathFor(appDataDir, advConv),
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 600,
      output_tokens: 150,
      cache_read_tokens: 900,
    }) + '\n'
  );

  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'dev-18': { conversation_id: devConv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'waiting' },
      'test-rev-18': { conversation_id: trConv, role: 'test-rev', model: 'gemini-2.5-pro', killed: false, wake_mode: 'waiting' },
      'adv-rev-18': { conversation_id: advConv, role: 'adv-rev', model: 'gemini-2.5-pro', killed: false, wake_mode: 'waiting' },
    },
    JSON.stringify({ seq: 1, time: '2026-11-08 10:00:00', agent: 'coordinator', kind: 'brief', text: `@dev-18 [#18] WORKSPACE_PATH: ${repoDir}` })
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-08T10:01:00Z', issue: 18, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 2, ts: '2026-11-08T10:05:00Z', issue: 18, pr: 118, event: 'DRAFT_PR_OPEN', agent: 'dev-18' },
    { seq: 3, ts: '2026-11-08T10:10:00Z', issue: 18, pr: 118, event: 'MERGED', agent: 'pr-mgr' },
  ]);

  const store = new LedgerStore({ repoRoot: repoDir });
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 10_000 }
  );

  let card = computeScorecard(store.getTicketRecords({ repoSlug: SLUG }), { repoSlug: SLUG });
  assert.ok(card.kpis.tokens, 'expected kpis.tokens on scorecard');
  assert.equal(card.kpis.tokens.known, true);
  assert.equal(card.kpis.tokens.totals.input_tokens, 2600);
  assert.equal(card.kpis.tokens.totals.output_tokens, 650);
  assert.equal(card.kpis.tokens.totals.cache_read_tokens, 2900);
  assert.equal(card.kpis.tokens.totals.uncached_tokens, 3250);

  // Poll 2: complete the partial line -> must add (400, 100, 250) without double-counting
  fs.appendFileSync(devTranscript, 'ens":400,"output_tokens":100,"cache_read_tokens":250}\n', 'utf8');
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 20_000 }
  );
  card = computeScorecard(store.getTicketRecords({ repoSlug: SLUG }), { repoSlug: SLUG });
  assert.equal(card.kpis.tokens.totals.input_tokens, 3000);
  assert.equal(card.kpis.tokens.totals.output_tokens, 750);
  assert.equal(card.kpis.tokens.totals.cache_read_tokens, 3150);
  assert.equal(card.kpis.tokens.totals.uncached_tokens, 3750);

  // Poll 3 (no file change): must NOT double-count
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 30_000 }
  );
  card = computeScorecard(store.getTicketRecords({ repoSlug: SLUG }), { repoSlug: SLUG });
  assert.equal(card.kpis.tokens.totals.uncached_tokens, 3750);

  // Poll 4: replace dev transcript via atomic rename (new inode, smaller size)
  const devTranscriptTmp = `${devTranscript}.new`;
  fs.writeFileSync(
    devTranscriptTmp,
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 99, output_tokens: 1, cache_read_tokens: 50 }) + '\n'
  );
  fs.renameSync(devTranscriptTmp, devTranscript);
  const direct = board.readTranscriptTokenUsage(devTranscript);
  assert.deepEqual(direct, {
    input_tokens: 99,
    output_tokens: 1,
    cache_read_tokens: 50,
    uncached_tokens: 100,
  });
});

test('AC1: bundled tickets (dev-39-42 closing #39 + #42 on one PR) are not double-counted across units, roles, or byModelFamily', (t) => {
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const bundleDevConv = 'bbbbbbbb-2222-4222-8222-222222222222';
  const bundleTrConv = 'cccccccc-3333-4333-8333-333333333333';
  const bundleAdvConv = 'dddddddd-4444-4444-8444-444444444444';

  fs.writeFileSync(
    transcriptPathFor(appDataDir, bundleDevConv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 3000, output_tokens: 1000, cache_read_tokens: 4000 }) + '\n'
  );
  // Mixed worker: test-rev has no token fields
  fs.writeFileSync(
    transcriptPathFor(appDataDir, bundleTrConv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'All red tests valid.' }) + '\n'
  );
  fs.writeFileSync(
    transcriptPathFor(appDataDir, bundleAdvConv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 1500, output_tokens: 500, cache_read_tokens: 2000 }) + '\n'
  );

  writeSwarmFiles(appDataDir, swarmId, {
    'pr-mgr': { conversation_id: 'eeeeeeee-5555-4555-8555-555555555555', role: 'pr-mgr', model: 'gemini-2.5-flash', killed: false, wake_mode: 'waiting' },
    'dev-39-42': { conversation_id: bundleDevConv, role: 'dev', model: 'claude-sonnet-4-6', killed: true, wake_mode: 'waiting' },
    'test-rev-39-42': { conversation_id: bundleTrConv, role: 'test-rev', model: 'gemini-2.5-pro', killed: true, wake_mode: 'waiting' },
    'adv-rev-39-42': { conversation_id: bundleAdvConv, role: 'adv-rev', model: 'gemini-2.5-pro', killed: true, wake_mode: 'waiting' },
  });
  const swarmDir = path.join(appDataDir, 'brain', swarmId, '.system_generated', 'swarm');
  fs.writeFileSync(
    path.join(swarmDir, 'board.jsonl'),
    JSON.stringify({
      seq: 1,
      time: '2026-11-08 10:00:00',
      agent: 'coordinator',
      kind: 'brief',
      text: `@dev-39-42 [#39] [#42] Bundle Closes #39, Closes #42 in ${repoDir}`,
    }) + '\n'
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-08T10:01:00Z', issue: 39, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 2, ts: '2026-11-08T10:01:00Z', issue: 42, event: 'PLAN_APPROVED', agent: 'coordinator' },
    { seq: 3, ts: '2026-11-08T10:05:00Z', issue: 39, pr: 200, event: 'DRAFT_PR_OPEN', agent: 'dev-39-42' },
    { seq: 4, ts: '2026-11-08T10:05:00Z', issue: 42, pr: 200, event: 'DRAFT_PR_OPEN', agent: 'dev-39-42' },
    { seq: 5, ts: '2026-11-08T10:15:00Z', issue: 39, pr: 200, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 6, ts: '2026-11-08T10:15:00Z', issue: 42, pr: 200, event: 'MERGED', agent: 'pr-mgr' },
  ]);

  const store = new LedgerStore({ repoRoot: repoDir });
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 20_000 }
  );

  const card = computeScorecard(store.getTicketRecords({ repoSlug: SLUG }), { repoSlug: SLUG });
  assert.equal(card.kpis.trackedTickets, 2);
  assert.equal(card.kpis.mergedTickets, 2);
  assert.equal(card.kpis.tokens.mergedUnitCount, 1);
  assert.equal(card.kpis.tokens.recordedUnitCount, 1);
  assert.equal(card.kpis.tokens.noRecordCount, 0);
  assert.equal(card.kpis.tokens.totals.input_tokens, 4500);
  assert.equal(card.kpis.tokens.totals.output_tokens, 1500);
  assert.equal(card.kpis.tokens.totals.cache_read_tokens, 6000);
  assert.equal(card.kpis.tokens.totals.uncached_tokens, 6000);
  assert.equal(card.kpis.tokens.byRole.developer.uncached_tokens, 4000);
  assert.equal(card.kpis.tokens.byRole.codeReviewer.uncached_tokens, 2000);
  assert.equal(card.kpis.tokens.byRole.testReviewer.unitCount, 0);

  const claude = card.byModelFamily.find((f) => f.family === 'Claude');
  assert.ok(claude);
  assert.equal(claude.tokenUnitCount, 1);
  assert.equal(claude.medianUncachedTokens, 6000);
  assert.equal(claude.medianCacheReadTokens, 6000);
});

test('AC2, AC3, AC6, AC7: uncached vs cache_read median/p90 across all and last20 windows, exact role split, and scorecard --json', (t) => {
  const { repoDir, runtimeDir } = makeTempProject(t);
  const rows = [];
  // 22 merged tickets: #1 and #2 are oldest with huge token counts (excluded in last20).
  // #3..#22: dev uncached = i*100 (cache i*300), tr = i*20 (cache i*80), adv = i*30 (cache i*120)
  // => per-unit uncached = i*150, cache_read = i*500
  for (let i = 1; i <= 22; i++) {
    const isOld = i <= 2;
    const devIn = isOld ? 80_000 : i * 80;
    const devOut = isOld ? 20_000 : i * 20;
    const devCache = isOld ? 900_000 : i * 300;
    const trIn = isOld ? 10_000 : i * 15;
    const trOut = isOld ? 2_000 : i * 5;
    const trCache = isOld ? 100_000 : i * 80;
    const advIn = isOld ? 15_000 : i * 25;
    const advOut = isOld ? 5_000 : i * 5;
    const advCache = isOld ? 200_000 : i * 120;
    rows.push(
      makeLedgerRow(i, {
        workerTokenUsage: {
          [`conv-dev-${i}`]: makeTokenWorker('developer', `dev-${i}`, `conv-dev-${i}`, {
            input_tokens: devIn,
            output_tokens: devOut,
            cache_read_tokens: devCache,
          }),
          [`conv-tr-${i}`]: makeTokenWorker('test_reviewer', `test-rev-${i}`, `conv-tr-${i}`, {
            input_tokens: trIn,
            output_tokens: trOut,
            cache_read_tokens: trCache,
          }),
          [`conv-adv-${i}`]: makeTokenWorker('code_reviewer', `adv-rev-${i}`, `conv-adv-${i}`, {
            input_tokens: advIn,
            output_tokens: advOut,
            cache_read_tokens: advCache,
          }),
        },
      })
    );
  }
  const ledgerPath = path.join(runtimeDir, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [] }) +
      '\n' +
      rows.map((r) => JSON.stringify(r)).join('\n') +
      '\n'
  );

  const allCard = runScorecardCli({ repoDir, window: 'all' });
  const last20Card = runScorecardCli({ repoDir, window: 'last20' });

  // all-time (#1..#22): uncached [450..3300, 132000, 132000] => median 2025, p90 3285; cache => median 6750, p90 10950
  assert.equal(allCard.kpis.tokens.recordedUnitCount, 22);
  assert.equal(allCard.kpis.tokens.uncached.median, 2025);
  assert.equal(allCard.kpis.tokens.uncached.p90, 3285);
  assert.equal(allCard.kpis.tokens.cacheRead.median, 6750);
  assert.equal(allCard.kpis.tokens.cacheRead.p90, 10950);

  // last20 (#3..#22): uncached median 1875, p90 3015; cacheRead median 6250, p90 10050
  assert.equal(last20Card.kpis.tokens.recordedUnitCount, 20);
  assert.equal(last20Card.kpis.tokens.uncached.median, 1875);
  assert.equal(last20Card.kpis.tokens.uncached.p90, 3015);
  assert.equal(last20Card.kpis.tokens.cacheRead.median, 6250);
  assert.equal(last20Card.kpis.tokens.cacheRead.p90, 10050);

  // Exact per-role figures for last20 (sum(3..22) = 250; median index = 12.5)
  assert.equal(last20Card.kpis.tokens.byRole.developer.unitCount, 20);
  assert.equal(last20Card.kpis.tokens.byRole.developer.uncached_tokens, 25000);
  assert.equal(last20Card.kpis.tokens.byRole.developer.cache_read_tokens, 75000);
  assert.equal(last20Card.kpis.tokens.byRole.developer.uncached.median, 1250);

  assert.equal(last20Card.kpis.tokens.byRole.testReviewer.unitCount, 20);
  assert.equal(last20Card.kpis.tokens.byRole.testReviewer.uncached_tokens, 5000);
  assert.equal(last20Card.kpis.tokens.byRole.testReviewer.cache_read_tokens, 20000);
  assert.equal(last20Card.kpis.tokens.byRole.testReviewer.uncached.median, 250);

  assert.equal(last20Card.kpis.tokens.byRole.codeReviewer.unitCount, 20);
  assert.equal(last20Card.kpis.tokens.byRole.codeReviewer.uncached_tokens, 7500);
  assert.equal(last20Card.kpis.tokens.byRole.codeReviewer.cache_read_tokens, 30000);
  assert.equal(last20Card.kpis.tokens.byRole.codeReviewer.uncached.median, 375);

  assert.equal(
    last20Card.kpis.tokens.byRole.developer.uncached_tokens +
      last20Card.kpis.tokens.byRole.testReviewer.uncached_tokens +
      last20Card.kpis.tokens.byRole.codeReviewer.uncached_tokens,
    last20Card.kpis.tokens.totals.uncached_tokens
  );

  // Real CLI process --scorecard --json
  const cliProc = spawnSync(
    process.execPath,
    [MAIN_PATH, '--scorecard', '--repo-dir', repoDir, '--window', 'last20'],
    { encoding: 'utf8' }
  );
  assert.equal(cliProc.status, 0, cliProc.stderr);
  const cliJson = JSON.parse(cliProc.stdout);
  assert.deepEqual(cliJson.kpis.tokens, last20Card.kpis.tokens);
  assert.ok(!/[$€£¥]|\bUSD\b/i.test(cliProc.stdout), 'scorecard --json must never contain dollar/currency symbols');

  // Rendered HTML from real app.js: verify medians, p90s, and per-role rows inside token panel
  const html = renderScorecardHtml(last20Card, { slug: SLUG });
  const text = visibleText(html);
  assert.match(text, /1,875/);
  assert.match(text, /3,015/);
  assert.match(text, /6,250/);
  assert.match(text, /10,050/);

  const tokenPanelHtml = extractSectionById(html, 'score-panel-tokens');
  assert.ok(tokenPanelHtml, 'expected #score-panel-tokens in Scorecard HTML');
  const tokenPanelText = visibleText(tokenPanelHtml);
  assert.match(tokenPanelText, /Developer[\s\S]*25,000[\s\S]*75,000/);
  assert.match(tokenPanelText, /Test Reviewer[\s\S]*5,000[\s\S]*20,000/);
  assert.match(tokenPanelText, /Code Reviewer[\s\S]*7,500[\s\S]*30,000/);
  assert.ok(!/[$€£¥]|\bUSD\b|\bcost\b/i.test(text), 'Scorecard UI must never show dollar costs or price estimates');
});

test('AC1, AC8: post-upgrade state (merged rows without tokens + open/daemon tokens), same-inode regrow, oversized line recovery, and missing-PR bundle dedup', (t) => {
  const { appDataDir } = makeTempProject(t);

  // 1. Same-inode truncate + regrow past prior byte offset must reset totals
  const regrowConv = '12121212-1111-4111-8111-111111111111';
  const regrowPath = transcriptPathFor(appDataDir, regrowConv);
  fs.writeFileSync(
    regrowPath,
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 900, output_tokens: 100, cache_read_tokens: 500 }) + '\n'
  );
  assert.equal(board.readTranscriptTokenUsage(regrowPath)?.uncached_tokens, 1000);
  // Truncate in-place (preserving inode) and write longer content
  const fd = fs.openSync(regrowPath, 'w');
  try {
    const line1 = JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 40, output_tokens: 10, cache_read_tokens: 20 }) + '\n';
    const line2 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 30, output_tokens: 20, cache_read_tokens: 15, content: 'x'.repeat(200) }) + '\n';
    fs.writeSync(fd, line1 + line2);
  } finally {
    fs.closeSync(fd);
  }
  assert.deepEqual(board.readTranscriptTokenUsage(regrowPath), {
    input_tokens: 70,
    output_tokens: 30,
    cache_read_tokens: 35,
    uncached_tokens: 100,
  });

  // 2. Oversized (>32 MiB) line must not poison carryBytes for subsequent chunk-straddling lines
  const bigConv = '13131313-1111-4111-8111-111111111111';
  const bigPath = transcriptPathFor(appDataDir, bigConv);
  const giantLine = '{"step_index":0,"type":"PLANNER_RESPONSE","content":"' + 'z'.repeat(33 * 1024 * 1024) + '"}\n';
  const offsetAfterGiant = Buffer.byteLength(giantLine);
  const padToBoundary = ' '.repeat(262_144 - (offsetAfterGiant % 262_144) - 20);
  const postBoundaryLine =
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 111, output_tokens: 22, cache_read_tokens: 333, pad: padToBoundary }) +
    '\n' +
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10, output_tokens: 5, cache_read_tokens: 7 }) +
    '\n';
  fs.writeFileSync(bigPath, giantLine + postBoundaryLine);
  assert.deepEqual(board.readTranscriptTokenUsage(bigPath), {
    input_tokens: 121,
    output_tokens: 27,
    cache_read_tokens: 340,
    uncached_tokens: 148,
  });

  // 3. Bundle without MERGED events where only adv-rev has tokens or only one row has prNumber
  const bundleRows = [
    makeLedgerRow(40, {
      prNumber: 0,
      workerTokenUsage: {
        'conv-adv-b': makeTokenWorker('code_reviewer', 'adv-rev-40-41', 'conv-adv-b', {
          input_tokens: 600,
          output_tokens: 200,
          cache_read_tokens: 1000,
        }),
      },
    }),
    makeLedgerRow(41, {
      prNumber: 0,
      workerTokenUsage: {
        'conv-adv-b': makeTokenWorker('code_reviewer', 'adv-rev-40-41', 'conv-adv-b', {
          input_tokens: 600,
          output_tokens: 200,
          cache_read_tokens: 1000,
        }),
      },
    }),
    makeLedgerRow(42, {
      prNumber: 242,
      workerTokenUsage: {
        'conv-dev-c': makeTokenWorker('developer', 'dev-42-43', 'conv-dev-c', {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_tokens: 2000,
        }),
      },
    }),
    makeLedgerRow(43, {
      prNumber: 0,
      workerTokenUsage: {
        'conv-dev-c': makeTokenWorker('developer', 'dev-42-43', 'conv-dev-c', {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_tokens: 2000,
        }),
      },
    }),
  ];
  const bundleSc = computeScorecard(bundleRows, { repoSlug: SLUG, escapesSwept: true });
  assert.equal(bundleSc.kpis.tokens.mergedUnitCount, 2);
  assert.equal(bundleSc.kpis.tokens.recordedUnitCount, 2);
  assert.equal(bundleSc.kpis.tokens.totals.uncached_tokens, 2300);

  // 4. Post-upgrade state: merged rows lack token records, while an open ticket and Coordinator have tokens
  const postUpgradeRows = [
    makeLedgerRow(1, { prNumber: 101 }),
    makeLedgerRow(2, { prNumber: 102 }),
    makeLedgerRow(3, {
      gate: 3,
      merged: false,
      prNumber: 0,
      workerTokenUsage: {
        'conv-dev-3': makeTokenWorker('developer', 'dev-3', 'conv-dev-3', {
          input_tokens: 800,
          output_tokens: 200,
          cache_read_tokens: 1000,
        }),
      },
    }),
  ];
  const upgradeSc = computeScorecard(postUpgradeRows, {
    repoSlug: SLUG,
    escapesSwept: true,
    daemonTokens: {
      coordinator: {
        'conv-coord': { name: 'coordinator', conversationId: 'conv-coord', input_tokens: 5000, output_tokens: 1000, cache_read_tokens: 9000 },
      },
    },
  });
  assert.equal(upgradeSc.kpis.tokens.known, true);
  assert.equal(upgradeSc.kpis.tokens.recordedUnitCount, 0);
  assert.equal(upgradeSc.kpis.tokens.noRecordCount, 2);
  const upgradeHtml = renderScorecardHtml(upgradeSc, { slug: SLUG });
  const upgradePanelText = visibleText(extractSectionById(upgradeHtml, 'score-panel-tokens'));
  assert.ok(!/Totals:\s*0\s*in/i.test(upgradePanelText), 'Must not render Totals: 0 in when recordedUnitCount === 0');
  assert.match(upgradePanelText, /0 of 2 merged units · 2 no record/);
  assert.match(upgradePanelText, /Coordinator[\s\S]*6,000[\s\S]*9,000/);
});

test('AC4: Coordinator and pr-mgr tokens are persisted with pinned schema, kept apart across restarts and audit --remove, and never spread over tickets', (t) => {
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '55555555-5555-4555-8555-555555555555';
  const prMgrConv = '66666666-6666-4666-8666-666666666666';
  const dev10Conv = '77777777-7777-4777-8777-777777777777';
  const dev11Conv = '88888888-8888-4888-8888-888888888888';

  // Coordinator transcript lives at swarmId (even when coordinator is omitted from members.json)
  fs.writeFileSync(
    transcriptPathFor(appDataDir, swarmId),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 5000, output_tokens: 1200, cache_read_tokens: 9000 }) + '\n'
  );
  // Distinct pr-mgr figures that do not collide with any ticket number
  fs.writeFileSync(
    transcriptPathFor(appDataDir, prMgrConv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 2100, output_tokens: 450, cache_read_tokens: 3300 }) + '\n'
  );
  fs.writeFileSync(
    transcriptPathFor(appDataDir, dev10Conv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 800 }) + '\n'
  );
  fs.writeFileSync(
    transcriptPathFor(appDataDir, dev11Conv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 2000, output_tokens: 400, cache_read_tokens: 1600 }) + '\n'
  );

  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'pr-mgr': { conversation_id: prMgrConv, role: 'pr-mgr', model: 'gemini-2.5-flash', killed: false, wake_mode: 'waiting' },
      'dev-10': { conversation_id: dev10Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: true, wake_mode: 'waiting' },
      'dev-11': { conversation_id: dev11Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: true, wake_mode: 'waiting' },
    },
    JSON.stringify({ seq: 1, time: '2026-11-08 10:00:00', agent: 'coordinator', kind: 'brief', text: `@dev-10 [#10] WORKSPACE_PATH: ${repoDir}` })
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-08T10:05:00Z', issue: 10, pr: 110, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 2, ts: '2026-11-08T10:10:00Z', issue: 11, pr: 111, event: 'MERGED', agent: 'pr-mgr' },
  ]);

  const store = new LedgerStore({ repoRoot: repoDir });
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 30_000 }
  );

  // Pin exact disk schema written by LedgerStore
  const ledgerPath = path.join(runtimeDir, 'board_ledger.jsonl');
  const diskLines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const header = diskLines[0];
  const row10 = diskLines.find((r) => r.issue === 10);
  assert.deepEqual(header.daemonTokensBySlug?.[SLUG]?.coordinator?.[swarmId], {
    name: 'coordinator',
    conversationId: swarmId,
    input_tokens: 5000,
    output_tokens: 1200,
    cache_read_tokens: 9000,
  });
  assert.deepEqual(header.daemonTokensBySlug?.[SLUG]?.prMgr?.[prMgrConv], {
    name: 'pr-mgr',
    conversationId: prMgrConv,
    input_tokens: 2100,
    output_tokens: 450,
    cache_read_tokens: 3300,
  });
  assert.deepEqual(row10?.workerTokenUsage?.[dev10Conv], {
    role: 'developer',
    name: 'dev-10',
    conversationId: dev10Conv,
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 800,
  });

  // Re-open cold from disk via runScorecardCli (no live swarm)
  const cliCard = runScorecardCli({ repoDir, window: 'all' });
  assert.equal(cliCard.kpis.tokens.totals.input_tokens, 3000);
  assert.equal(cliCard.kpis.tokens.totals.output_tokens, 600);
  assert.equal(cliCard.kpis.tokens.totals.cache_read_tokens, 2400);
  assert.equal(cliCard.kpis.tokens.totals.uncached_tokens, 3600);
  assert.equal(cliCard.kpis.tokens.uncached.median, 1800);

  assert.deepEqual(cliCard.kpis.tokens.coordinator, {
    known: true,
    input_tokens: 5000,
    output_tokens: 1200,
    cache_read_tokens: 9000,
    uncached_tokens: 6200,
  });
  assert.deepEqual(cliCard.kpis.tokens.prMgr, {
    known: true,
    input_tokens: 2100,
    output_tokens: 450,
    cache_read_tokens: 3300,
    uncached_tokens: 2550,
  });

  // Rendered HTML: Coordinator & PR Manager shown in daemon section apart from the role table
  const html = renderScorecardHtml(cliCard, { slug: SLUG });
  const roleTableHtml = extractSectionById(html, 'score-token-roles');
  const daemonBoxHtml = extractSectionById(html, 'score-token-daemons');
  assert.ok(roleTableHtml, 'expected #score-token-roles in Scorecard HTML');
  assert.ok(daemonBoxHtml, 'expected #score-token-daemons in Scorecard HTML');
  assert.match(visibleText(daemonBoxHtml), /Coordinator[\s\S]*6,200[\s\S]*9,000/);
  assert.match(visibleText(daemonBoxHtml), /(?:PR Manager|pr-mgr)[\s\S]*2,550[\s\S]*3,300/i);
  assert.ok(!/6,200|2,550/.test(visibleText(roleTableHtml)), 'Daemon tokens must not leak into ticket role table');

  // Simulate restart: new LedgerStore + second wave without coordinator/pr-mgr transcripts flushing line 1
  const secondSwarmId = '56565656-5656-4565-8565-565656565656';
  const dev12Conv = '78787878-7878-4787-8787-787878787878';
  fs.writeFileSync(
    transcriptPathFor(appDataDir, dev12Conv),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 100, cache_read_tokens: 400 }) + '\n'
  );
  writeSwarmFiles(
    appDataDir,
    secondSwarmId,
    {
      'dev-12': { conversation_id: dev12Conv, role: 'dev', model: 'claude-sonnet-4-6', killed: false, wake_mode: 'waiting' },
    },
    JSON.stringify({ seq: 1, time: '2026-11-08 10:20:00', agent: 'coordinator', kind: 'brief', text: `@dev-12 [#12] WORKSPACE_PATH: ${repoDir}` })
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-08T10:05:00Z', issue: 10, pr: 110, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 2, ts: '2026-11-08T10:10:00Z', issue: 11, pr: 111, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 3, ts: '2026-11-08T10:21:00Z', issue: 12, event: 'PLAN_APPROVED', agent: 'coordinator' },
  ]);
  const restartedStore = new LedgerStore({ repoRoot: repoDir });
  buildFullState(
    { requestedSwarmId: secondSwarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: restartedStore, nowMs: T0 + 40_000 }
  );
  const afterRestartCard = runScorecardCli({ repoDir, window: 'all' });
  assert.equal(afterRestartCard.kpis.tokens.coordinator.uncached_tokens, 6200);
  assert.equal(afterRestartCard.kpis.tokens.prMgr.uncached_tokens, 2550);

  // Clean audit with zero findings, then verify audit-project-data --remove of a foreign row preserves daemonTokensBySlug
  assert.equal(auditProjectData(repoDir).counts.total, 0);
  fs.appendFileSync(
    ledgerPath,
    JSON.stringify({
      key: 'foreign-org/other#999',
      repoSlug: 'foreign-org/other',
      issue: 999,
      gate: 2,
      merged: false,
      updatedAtMs: T0,
    }) + '\n'
  );
  const preRemoveAudit = auditProjectData(repoDir);
  assert.equal(preRemoveAudit.counts.historyRows, 1);
  const remRes = removeProjectData(repoDir, { reportFingerprint: preRemoveAudit.reportFingerprint });
  assert.equal(remRes.ok, true);
  const postRemoveCard = runScorecardCli({ repoDir, window: 'all' });
  assert.equal(postRemoveCard.kpis.tokens.coordinator.uncached_tokens, 6200);
  assert.equal(postRemoveCard.kpis.tokens.prMgr.uncached_tokens, 2550);
});

test('AC5, AC8: byModelFamily median tokens beside escape rate, bundle dedup per family, and "no record" exclusion', (t) => {
  const { repoDir } = makeTempProject(t);
  const rows = [
    // Claude bundle (#1 + #2 on PR 101): 4,000 uncached, 10,000 cache_read (counted ONCE!)
    makeLedgerRow(1, {
      prNumber: 101,
      devFamily: 'Claude',
      workerTokenUsage: {
        'conv-b': makeTokenWorker('developer', 'dev-1-2', 'conv-b', { input_tokens: 3000, output_tokens: 1000, cache_read_tokens: 10000 }),
      },
    }),
    makeLedgerRow(2, {
      prNumber: 101,
      devFamily: 'Claude',
      workerTokenUsage: {
        'conv-b': makeTokenWorker('developer', 'dev-1-2', 'conv-b', { input_tokens: 3000, output_tokens: 1000, cache_read_tokens: 10000 }),
      },
    }),
    // Claude single (#3 on PR 103): 6,000 uncached, 14,000 cache_read => Claude median = 5,000 uncached / 12,000 cache_read
    makeLedgerRow(3, {
      prNumber: 103,
      devFamily: 'Claude',
      workerTokenUsage: {
        'conv-3': makeTokenWorker('developer', 'dev-3', 'conv-3', { input_tokens: 5000, output_tokens: 1000, cache_read_tokens: 14000 }),
      },
    }),
    // Claude with NO token record (#4 on PR 104) + Gemini Flash with NO token record (#5 on PR 105)
    makeLedgerRow(4, { prNumber: 104, devFamily: 'Claude' }),
    makeLedgerRow(5, { prNumber: 105, devFamily: 'Gemini Flash', devModel: 'gemini-2.5-flash' }),
  ];

  const sc = computeScorecard(rows, { repoSlug: SLUG, escapesSwept: true });
  assert.equal(sc.kpis.tokens.mergedUnitCount, 4);
  assert.equal(sc.kpis.tokens.recordedUnitCount, 2);
  assert.equal(sc.kpis.tokens.noRecordCount, 2);
  assert.equal(sc.kpis.tokens.uncached.n, 2);
  assert.equal(sc.kpis.tokens.uncached.median, 5000);
  assert.equal(sc.kpis.tokens.cacheRead.median, 12000);

  const claude = sc.byModelFamily.find((f) => f.family === 'Claude');
  assert.equal(claude.tokenUnitCount, 2);
  assert.equal(claude.tokenNoRecordCount, 1);
  assert.equal(claude.medianUncachedTokens, 5000);
  assert.equal(claude.medianCacheReadTokens, 12000);

  const flash = sc.byModelFamily.find((f) => f.family === 'Gemini Flash');
  assert.equal(flash.tokensKnown, false);
  assert.equal(flash.tokenUnitCount, 0);
  assert.equal(flash.tokenNoRecordCount, 1);
  assert.equal(flash.medianUncachedTokens, null);

  const html = renderScorecardHtml(sc, { slug: SLUG });
  const text = visibleText(html);
  assert.match(text, /2 no record/i);

  // Verify By Developer Model Family table column order & row cells
  const familySection = extractModelFamilySection(html);
  assert.ok(familySection, 'expected By Developer Model Family section');
  assert.match(
    familySection,
    /<th>Human Escape<\/th>\s*<th>Median Tokens<\/th>/,
    'Median Tokens column must appear beside Human Escape'
  );
  const claudeRow = /<tr>\s*<td><strong>Claude<\/strong><\/td>[\s\S]*?<\/tr>/.exec(familySection)?.[0] || '';
  assert.match(visibleText(claudeRow), /5,000[\s\S]*12,000/);
  const flashRow = /<tr>\s*<td><strong>Gemini Flash<\/strong><\/td>[\s\S]*?<\/tr>/.exec(familySection)?.[0] || '';
  const flashCells = [...flashRow.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => visibleText(m[1]));
  assert.equal(flashCells[flashCells.length - 1], '—', 'Gemini Flash row with no token records must display —, never 0');
  assert.ok(repoDir);
});

test('AC9: when host transcripts have no token fields, Scorecard says token use is not known in one line and shows no estimate', (t) => {
  const { repoDir, runtimeDir, appDataDir } = makeTempProject(t);
  const swarmId = '99999999-9999-4999-8999-999999999999';
  const devConv = 'abababab-1111-4111-8111-111111111111';

  fs.writeFileSync(
    transcriptPathFor(appDataDir, swarmId),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'Orchestrating wave.' }) + '\n'
  );
  fs.writeFileSync(
    transcriptPathFor(appDataDir, devConv),
    Array.from({ length: 15 }, (_, idx) =>
      JSON.stringify({ step_index: idx, type: 'PLANNER_RESPONSE', content: `Step ${idx}` })
    ).join('\n') + '\n'
  );
  writeSwarmFiles(
    appDataDir,
    swarmId,
    {
      'pr-mgr': { conversation_id: 'ffffffff-6666-4666-8666-666666666666', role: 'pr-mgr', model: 'gemini-2.5-flash', killed: false, wake_mode: 'waiting' },
      'dev-7': { conversation_id: devConv, role: 'dev', model: 'claude-sonnet-4-6', killed: true, wake_mode: 'waiting' },
    },
    JSON.stringify({ seq: 1, time: '2026-11-08 10:00:00', agent: 'coordinator', kind: 'brief', text: `@dev-7 [#7] WORKSPACE_PATH: ${repoDir}` })
  );
  writeTransitions(runtimeDir, [
    { seq: 1, ts: '2026-11-08T10:00:00Z', issue: 7, pr: 107, event: 'MERGED', agent: 'pr-mgr' },
  ]);

  const store = new LedgerStore({ repoRoot: repoDir });
  buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: repoDir },
    null,
    { appDataDirs: [appDataDir], noRefresh: true, ledgerStore: store, nowMs: T0 + 10_000 }
  );

  const sc = runScorecardCli({ repoDir, window: 'all' });
  assert.equal(sc.kpis.tokens.known, false);
  assert.equal(sc.kpis.tokens.recordedUnitCount, 0);
  assert.equal(sc.kpis.tokens.uncached.n, 0);
  assert.equal(sc.kpis.tokens.coordinator, null);
  assert.equal(sc.kpis.tokens.prMgr, null);

  const html = renderScorecardHtml(sc, { slug: SLUG });
  const text = visibleText(html);
  const unknownMatches = text.match(/Token use is not known\./gi) || [];
  assert.equal(unknownMatches.length, 1, 'Expected "Token use is not known." once');
  assert.ok(!/Uncached Tokens|Cache Reads/i.test(text), 'Must not render token KPI breakdown when token use is not known');
  assert.ok(!/[$€£¥]|\bUSD\b|\bcost\b|\bestimate/i.test(text));
});

test('AC10: demo mode displays sample token numbers matching the same layout without dollar costs', () => {
  const sc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  assert.ok(sc.kpis.tokens);
  assert.equal(sc.kpis.tokens.known, true);
  assert.ok(sc.kpis.tokens.recordedUnitCount > 0);
  assert.ok(sc.kpis.tokens.uncached.median > 0);
  assert.ok(sc.kpis.tokens.cacheRead.median > 0);
  assert.ok(sc.kpis.tokens.byRole.developer.uncached_tokens > 0);
  assert.ok(sc.kpis.tokens.byRole.testReviewer.uncached_tokens > 0);
  assert.ok(sc.kpis.tokens.byRole.codeReviewer.uncached_tokens > 0);
  assert.ok(sc.kpis.tokens.coordinator?.uncached_tokens > 0);
  assert.ok(sc.kpis.tokens.prMgr?.uncached_tokens > 0);
  assert.ok(sc.byModelFamily.some((f) => typeof f.medianUncachedTokens === 'number' && f.medianUncachedTokens > 0));

  const html = renderScorecardHtml(sc, { slug: demo.DEMO_REPO_INFO.repoSlug });
  const text = visibleText(html);
  assert.match(text, /Uncached Tokens/i);
  assert.match(text, /Cache Reads/i);
  const tokenPanelText = visibleText(extractSectionById(html, 'score-panel-tokens'));
  assert.ok(tokenPanelText.length > 0, 'Demo mode must render #score-panel-tokens');
  assert.match(tokenPanelText, /Coordinator/);
  assert.match(tokenPanelText, /PR Manager|pr-mgr/i);
  assert.ok(!/[$€£¥]|\bUSD\b/i.test(text), 'Demo mode must show zero dollar costs');
});
