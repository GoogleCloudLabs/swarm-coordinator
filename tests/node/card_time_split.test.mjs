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
const { buildFullState, computeScorecard, LedgerStore, WORK_BUCKETS } = board;
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');

const APP_JS = readBoardUiSource(BOARD_DIR);

function buildUiRenderers() {
  const ticketHelpers =
    /function ticketLabel\(t\) \{[\s\S]*?\n\}\n\nfunction ticketDevHandle\(t\) \{[\s\S]*?\n\}\n/.exec(
      APP_JS
    );
  const fmtMatch = /function formatStageDuration\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const wfMatch = /function renderStageWaterfall\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const cardMatch = /function renderTicketCard\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(ticketHelpers && fmtMatch && wfMatch && cardMatch, 'Expected render helpers in app.js');

  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const tipFn = (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`;

  return new Function(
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
    `${ticketHelpers[0]}; ${fmtMatch[0]}; ${wfMatch[0]}; ${cardMatch[0]}; return { renderTicketCard, renderStageWaterfall };`
  )(
    { lastData: { repo: { settleSeconds: 300 } } },
    escFn,
    tipFn,
    (u) => u || '#',
    ({ issue }) => `#${issue}`,
    (ep) => (ep ? `<span>${escFn(ep)}</span>` : ''),
    () => '',
    () => '',
    () => 'waiting',
    () => 'dev',
    (s) => s,
    () => '5m',
    () => '5:00'
  );
}

const { renderTicketCard, renderStageWaterfall } = buildUiRenderers();

function extractStageClockTip(cardHtml, issue) {
  const m = new RegExp(
    `data-stage-clock="${issue}"[^>]*data-tip-title="([^"]*)"\\s+data-tip="([^"]*)"`,
    's'
  ).exec(cardHtml);
  assert.ok(m, `Expected stage clock tooltip for #${issue}`);
  return { title: m[1], body: m[2] };
}

function makeWaitingTicketFixture() {
  const nowMs = Date.parse('2026-11-12T11:30:00Z');
  return {
    nowMs,
    fixture: {
      nowMs,
      swarm: {
        id: '11111111-1111-1111-1111-111111111111',
        isLocalBoard: false,
        title: 'Card Time Split Wave',
        members: {
          coordinator: { conversation_id: '00000000-0000-0000-0000-000000000001', role: 'coordinator' },
          'dev-701': { conversation_id: '00000000-0000-0000-0000-000000000002', model: 'claude-sonnet-4-6', wake_mode: 'waiting' },
          'adv-rev-701': { conversation_id: '00000000-0000-0000-0000-000000000003', model: 'gemini-2.5-pro', wake_mode: 'waiting' },
        },
      },
      repo: {
        repoRoot: '/workspace/widget-api',
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [
        { seq: 1, time: '2026-11-12 10:00:00 UTC', agent: 'coordinator', kind: 'brief', issue: 701, text: '[#701] @dev-701 Implement ticket #701' },
        { seq: 2, time: '2026-11-12 10:20:00 UTC', agent: 'coordinator', kind: 'post', issue: 701, text: '[#701] @test-rev-701 Audit red tests' },
        { seq: 3, time: '2026-11-12 10:45:00 UTC', agent: 'coordinator', kind: 'post', issue: 701, text: '[#701] @adv-rev-701 Audit PR #801' },
      ],
      transitions: [
        { seq: 1, ts: '2026-11-12T10:08:00Z', issue: 701, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-12T10:18:00Z', issue: 701, event: 'RED_TESTS_READY', agent: 'dev-701' },
        { seq: 3, ts: '2026-11-12T10:26:00Z', issue: 701, event: 'TESTS_APPROVED', agent: 'test-rev-701' },
        { seq: 4, ts: '2026-11-12T10:40:00Z', issue: 701, pr: 801, event: 'DRAFT_PR_OPEN', head_oid: 'aaa1111', agent: 'dev-701' },
        { seq: 5, ts: '2026-11-12T10:53:00Z', issue: 701, pr: 801, event: 'ADV_CHANGES_NEEDED', head_oid: 'aaa1111', origin: 'CODE_BUG', agent: 'adv-rev-701' },
        { seq: 6, ts: '2026-11-12T11:03:00Z', issue: 701, pr: 801, event: 'BOUNCE_FIXED', head_oid: 'bbb2222', agent: 'dev-701' },
      ],
      gateReceipts: [
        { ts: '2026-11-12T10:39:50Z', issue: 701, head_oid: 'aaa1111', passed: true, duration_seconds: 240 },
        { ts: '2026-11-12T11:02:50Z', issue: 701, head_oid: 'bbb2222', passed: true, duration_seconds: 180 },
      ],
      prs: [
        {
          number: 801,
          title: 'feat: widget query timeout (#701)',
          is_draft: true,
          head_branch: 'feat/701-timeout',
          head_oid: 'bbb22229999',
          closing_issues: [701],
          changed_files: ['src/query.js'],
          passing_checks_count: 2,
          pending_checks: [],
          failing_checks: [],
          adv_review_rounds: 1,
          last_adv_review_oid: 'aaa1111',
          last_adv_review_verdict: 'CHANGES_NEEDED',
          next_action: 'DRAFT_INTERNAL_LOOP',
        },
      ],
      issues: {
        701: { number: 701, title: 'Add widget query timeout', state: 'OPEN', labels: ['area:core'] },
      },
    },
  };
}

test('AC1 & AC2: card stage-clock hover text and drawer time bar show no idle hand-off time', () => {
  const { nowMs, fixture } = makeWaitingTicketFixture();
  const snap = buildFullState({}, fixture, { nowMs });
  const t701 = snap.tickets.find((t) => t.issue === 701);
  assert.ok(t701);

  // Served state drops idleHandoffMs without folding the 34m of old idle wait into another part.
  assert.deepEqual(Object.keys(t701.subPhaseMs), ['devMs', 'verifyGateMs', 'reviewerMs', 'ciSettleMs']);
  assert.equal('idleHandoffMs' in t701.subPhaseMs, false);
  assert.equal(Math.round(t701.subPhaseMs.devMs / 60000), 35);
  assert.equal(Math.round(t701.subPhaseMs.verifyGateMs / 60000), 7);
  assert.equal(Math.round(t701.subPhaseMs.reviewerMs / 60000), 14);
  assert.equal(Math.round(t701.subPhaseMs.ciSettleMs / 60000), 0);

  // AC1: stage clock hover text lists no idle hand-off time.
  const cardHtml = renderTicketCard(t701);
  const tip = extractStageClockTip(cardHtml, 701);
  assert.doesNotMatch(tip.body, /idle|handoff/i);
  assert.match(tip.body, /Dev:\s*35m\s*·\s*verify-gate:\s*7m\s*·\s*Reviewer:\s*14m\s*·\s*CI\/Settle:\s*0m\.$/);

  // AC2: drawer time bar has no Idle Handoff segment or idle relay tooltip.
  const wfHtml = renderStageWaterfall(t701);
  assert.doesNotMatch(wfHtml, /Idle Handoff/);
  assert.doesNotMatch(wfHtml, /seg-idle/);
  assert.doesNotMatch(wfHtml, /idle relay wait/i);
});

test('AC3: card hover text, drawer time bar, and Scorecard share the same four working-time parts in order', () => {
  const { nowMs, fixture } = makeWaitingTicketFixture();
  const snap = buildFullState({}, fixture, { nowMs });
  const t701 = snap.tickets.find((t) => t.issue === 701);
  const cardHtml = renderTicketCard(t701);
  const wfHtml = renderStageWaterfall(t701);

  assert.deepEqual(
    WORK_BUCKETS.map((b) => b.key),
    ['dev', 'verify_gate', 'reviewer', 'ci_settle']
  );

  // Card hover split: exactly 4 parts in order, matching the 4 Scorecard buckets.
  const tip = extractStageClockTip(cardHtml, 701);
  const splitText = tip.body.split('Active split — ')[1];
  assert.ok(splitText, `Expected Active split in hover text: ${tip.body}`);
  const cardParts = splitText.replace(/\.$/, '').split(' · ').map((part) => part.split(':')[0].trim());
  assert.deepEqual(cardParts, ['Dev', 'verify-gate', 'Reviewer', 'CI/Settle']);

  // Drawer legend: exactly 4 parts in the same order, no fifth segment.
  const legendLabels = [...wfHtml.matchAll(/<span class="waterfall-dot [^"]+"><\/span><span>([^<:]+):<\/span>/g)].map(
    (m) => m[1]
  );
  assert.deepEqual(legendLabels, ['Dev', 'verify-gate', 'Reviewer', 'CI/Settle']);
  assert.equal(legendLabels.length, WORK_BUCKETS.length);

  // Scorecard page renders the same 4 parts in the same order with no idle bucket.
  const scHtml = renderScorecardHtml(
    computeScorecard(
      [{ key: 'acme-org/widget-api#701', repoSlug: 'acme-org/widget-api', issue: 701, gate: 6, merged: true, updatedAtMs: nowMs }],
      {
        repoSlug: 'acme-org/widget-api',
        transitions: [...fixture.transitions, { seq: 7, ts: '2026-11-12T11:20:00Z', issue: 701, pr: 801, event: 'MERGED', agent: 'pr-mgr' }],
        gateReceipts: fixture.gateReceipts,
      }
    )
  );
  const scLabels = [
    'Dev Coding &amp; Tests',
    'Local verify-gate',
    'Test &amp; Adv Review',
    'Remote CI &amp; Settle',
  ];
  const scPositions = scLabels.map((lbl) => scHtml.indexOf(lbl));
  for (let i = 0; i < scLabels.length; i++) {
    assert.ok(scPositions[i] >= 0, `Expected Scorecard label "${scLabels[i]}"`);
    if (i > 0) {
      assert.ok(
        scPositions[i] > scPositions[i - 1],
        `Expected "${scLabels[i]}" after "${scLabels[i - 1]}" in Scorecard HTML`
      );
    }
  }
  assert.doesNotMatch(scHtml, /Idle/i);
});

test('AC4: live Idle handoff marker on a waiting ticket still renders as today', () => {
  const { nowMs, fixture } = makeWaitingTicketFixture();
  const snap = buildFullState({}, fixture, { nowMs });
  const t701 = snap.tickets.find((t) => t.issue === 701);
  assert.equal(t701.batonBucket, 'idle_handoff');
  assert.equal(t701.batonLabel, '⚠ Idle handoff');
  assert.equal(t701.batonElapsedSec, 27 * 60);

  const cardHtml = renderTicketCard(t701);
  assert.match(cardHtml, /data-baton-clock="701"/);
  assert.match(cardHtml, />⚠ Idle handoff · 27m 00s<\/span>/);
});

test('AC5: demo data and stepped demo states have no idle hand-off time in any ticket split, while keeping #412 live marker', () => {
  for (const rec of demo.DEMO_LEDGER_RECORDS) {
    if (rec.subPhaseMs) {
      assert.equal('idleHandoffMs' in rec.subPhaseMs, false, `DEMO_LEDGER_RECORDS #${rec.issue} must drop idleHandoffMs`);
    }
  }

  for (const step of [null, 0, 1, 2, 3, 4, 5]) {
    const snap = buildFullState({ demo: true, ...(step === null ? {} : { demoStep: step }) });
    for (const t of snap.tickets) {
      assert.deepEqual(
        Object.keys(t.subPhaseMs || {}),
        ['devMs', 'verifyGateMs', 'reviewerMs', 'ciSettleMs'],
        `Demo ticket #${t.issue} (step=${step}) must have only the 4 working-time keys`
      );
    }
    const t412 = snap.tickets.find((t) => t.issue === 412);
    assert.ok(t412);
    const tip412 = extractStageClockTip(renderTicketCard(t412), 412);
    assert.doesNotMatch(tip412.body, /idle|handoff/i);
    const wf412 = renderStageWaterfall(t412);
    assert.doesNotMatch(wf412, /Idle Handoff|seg-idle/);
    assert.doesNotMatch(wf412, /idle relay wait/i);
    assert.match(wf412, /⚠ Idle handoff · 8m 30s/);
    assert.match(renderTicketCard(t412), /data-baton-clock="412"[^>]*>⚠ Idle handoff · 8m 30s<\/span>/);
  }
});

test('AC6: old ledger rows holding idleHandoffMs still load without rewriting, and new saves drop the field without moving time', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-old-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  const oldContent =
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: 'acme-org/widget-api#701',
        repoSlug: 'acme-org/widget-api',
        issue: 701,
        title: 'Add widget query timeout',
        area: 'area:core',
        gate: 4,
        merged: false,
        batonBucket: 'idle_handoff',
        batonEnteredAtMs: Date.parse('2026-11-12T11:03:00Z'),
        tracksActiveDurations: true,
        subPhaseMs: {
          devMs: 35 * 60_000,
          verifyGateMs: 7 * 60_000,
          reviewerMs: 14 * 60_000,
          ciSettleMs: 0,
          idleHandoffMs: 19 * 60_000,
        },
        updatedAtMs: Date.parse('2026-11-12T11:22:00Z'),
        changedAtMs: Date.parse('2026-11-12T11:22:00Z'),
      }),
    ].join('\n') + '\n';
  fs.writeFileSync(ledgerPath, oldContent, 'utf8');

  const store = new LedgerStore({ ledgerPath });
  assert.deepEqual(store.warnings, [], 'old row holding idleHandoffMs must load with no error or notice');
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), oldContent, 'loading old rows must not rewrite the file');
  const loaded = store.getTicketRecords({ repoSlug: 'acme-org/widget-api' });
  assert.equal(loaded.length, 1);

  // Serving board state against that old row drops idleHandoffMs and does not shift its 19m into another part.
  const { nowMs, fixture } = makeWaitingTicketFixture();
  const snap = buildFullState({}, fixture, { nowMs, ledgerStore: store });
  const t701 = snap.tickets.find((x) => x.issue === 701);
  assert.deepEqual(t701.subPhaseMs, {
    devMs: 35 * 60_000,
    verifyGateMs: 7 * 60_000,
    reviewerMs: 14 * 60_000,
    ciSettleMs: 0,
  });

  // Saving an updated row omits idleHandoffMs in the raw ledger file and does not move idle time.
  store.recordSnapshot({
    repoSlug: 'acme-org/widget-api',
    nowMs: nowMs + 60_000,
    tickets: [{ ...t701, gate: 5, batonBucket: 'human_wait' }],
  });
  const rawUpdatedLines = fs
    .readFileSync(ledgerPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.key);
  assert.equal(rawUpdatedLines.length, 1);
  for (const row of rawUpdatedLines) {
    assert.equal('idleHandoffMs' in (row.subPhaseMs || {}), false, 'updated row on disk must drop idleHandoffMs');
  }
  assert.deepEqual(rawUpdatedLines[0].subPhaseMs, {
    devMs: 35 * 60_000,
    verifyGateMs: 7 * 60_000,
    reviewerMs: 14 * 60_000,
    ciSettleMs: 0,
  });

  // Saving a brand-new row in an empty folder through buildFullState omits idleHandoffMs on disk too.
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-new-split-'));
  t.after(() => fs.rmSync(freshDir, { recursive: true, force: true }));
  const freshLedgerPath = path.join(freshDir, 'board_ledger.jsonl');
  const freshStore = new LedgerStore({ ledgerPath: freshLedgerPath });
  buildFullState({}, fixture, { nowMs, ledgerStore: freshStore });
  const rawFreshLines = fs
    .readFileSync(freshLedgerPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.key);
  assert.equal(rawFreshLines.length, 1);
  assert.equal(rawFreshLines[0].issue, 701);
  assert.equal('idleHandoffMs' in (rawFreshLines[0].subPhaseMs || {}), false, 'new row on disk must omit idleHandoffMs');
  assert.deepEqual(rawFreshLines[0].subPhaseMs, {
    devMs: 35 * 60_000,
    verifyGateMs: 7 * 60_000,
    reviewerMs: 14 * 60_000,
    ciSettleMs: 0,
  });
});
