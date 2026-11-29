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

// Tests for Issue #2: risk_bands.jsonl parsing, latest-vs-initial resolution, board card pill
// and drawer rendering, Scorecard per-band calibration, windowing, bundle PR deduplication,
// and Demo Mode showcase.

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
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeScorecard, buildFullState, invalidateStateSnapshotCache } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-10T09:00:00Z');

function ledgerRow(
  issue,
  { pr = issue + 100, merged = true, gate = merged ? 6 : 5, updatedAtMs = T0 + issue * 60_000 } = {}
) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: pr,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate,
    merged,
    advRounds: 1,
    updatedAtMs,
  };
}

function escapeRow(pr, issue = pr - 100) {
  return {
    repo_slug: SLUG,
    pr,
    issue,
    ts: '2026-11-10T14:00:00Z',
    classification: 'escape',
    reviewer_comments: [{ author: 'alice', path: 'src/app.py', line: 5, body: 'Handle null.' }],
  };
}

function makeTempProject(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-risk-band-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gitDir = path.join(dir, '.git');
  const rtDir = path.join(dir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/${SLUG}.git\n`
  );
  fs.writeFileSync(
    path.join(dir, '.agents', 'coordinator', 'coordinator.json'),
    JSON.stringify({ base_branch: 'main' })
  );
  fs.writeFileSync(
    path.join(rtDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-10T15:00:00Z', repo_slug: SLUG })
  );
  return { dir, rtDir };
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
  return { cardHtml, drawerHtml: `${headerEl.innerHTML}\n${bodyEl.innerHTML}` };
}

test('AC2 & AC5: buildFullState attaches latest risk band to card and UI renders pill, tooltip, and drawer reasons', (t) => {
  invalidateStateSnapshotCache();
  const { dir, rtDir } = makeTempProject(t);
  fs.writeFileSync(
    path.join(rtDir, 'transitions.jsonl'),
    JSON.stringify({
      seq: 1,
      ts: '2026-11-10T10:00:00Z',
      issue: 12,
      pr: 112,
      event: 'TAKEOVER',
      head_oid: '2222222',
      agent: 'coordinator',
    }) + '\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'risk_bands.jsonl'),
    [
      {
        pr: 112,
        issue: 12,
        repo_slug: SLUG,
        head_oid: '1111111',
        band: 'Low',
        reasons: ['35 source lines (<200).'],
        missing_inputs: [],
        ts: '2026-11-10T09:30:00Z',
        is_initial_ready: true,
      },
      {
        pr: 112,
        issue: 12,
        repo_slug: SLUG,
        head_oid: '2222222',
        band: 'High',
        reasons: ['620 source lines (>500).', 'Touches sensitive path: src/auth/session.py.'],
        missing_inputs: ['local_gate_receipt'],
        ts: '2026-11-10T10:05:00Z',
        is_initial_ready: false,
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );

  const state = buildFullState(
    { explicitRepoDir: dir },
    {
      repoInfo: { repoSlug: SLUG, webBaseUrl: `https://github.com/${SLUG}`, settleSeconds: 0 },
      swarm: { id: 'local-board', isLocalBoard: true, repoRoot: dir, repoSlug: SLUG, members: {} },
      transitions: [
        { seq: 1, ts: '2026-11-10T10:00:00Z', issue: 12, pr: 112, event: 'TAKEOVER', head_oid: '2222222' },
      ],
      prs: [
        {
          number: 112,
          title: 'Update session auth (#12)',
          url: `https://github.com/${SLUG}/pull/112`,
          is_draft: false,
          head_oid: '2222222',
          head_branch: 'feat/12-auth',
          closing_issues: [12],
          related_issues: [],
          changed_files: ['src/auth/session.py'],
        },
      ],
      issues: { 12: { number: 12, title: 'Update session auth', labels: ['area:auth'] } },
      boardMsgs: [],
    }
  );
  const ticket = state.tickets.find((x) => x.issue === 12);
  assert.ok(ticket?.riskBand, 'Expected ticket.riskBand attached on board state');
  assert.equal(ticket.riskBand.band, 'High');
  assert.equal(ticket.riskBand.headOid, '2222222');

  const { cardHtml, drawerHtml } = renderCardAndDrawer(ticket);
  assert.match(cardHtml, /Risk:\s*High/);
  assert.match(cardHtml, /620 source lines/);
  assert.match(drawerHtml, /Risk:\s*High/);
  assert.match(drawerHtml, /620 source lines/);
  assert.match(drawerHtml, /local_gate_receipt/);
});

test('AC5 & AC6: Scorecard evaluates merged PRs strictly by is_initial_ready, deduplicates bundles, includes Unknown, and flags High <= Low', () => {
  const records = [
    // Issue 1 & 2 share bundle PR #101: initial band Low (escaped), later post-Ready bounce High
    ledgerRow(1, { pr: 101, updatedAtMs: T0 + 1000 }),
    ledgerRow(2, { pr: 101, updatedAtMs: T0 + 2000 }),
    // PR #103: initial band High (no escape)
    ledgerRow(3, { pr: 103, updatedAtMs: T0 + 3000 }),
    // PR #104: initial band Medium (no escape)
    ledgerRow(4, { pr: 104, updatedAtMs: T0 + 4000 }),
    // PR #105: pre-feature PR with no risk_bands record
    ledgerRow(5, { pr: 105, updatedAtMs: T0 + 5000 }),
    // PR #106: initial band Unknown (no escape)
    ledgerRow(6, { pr: 106, updatedAtMs: T0 + 6000 }),
  ];
  const transitions = [
    { seq: 1, ts: '2026-11-10T10:00:00Z', issue: 1, pr: 101, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 2, ts: '2026-11-10T10:00:00Z', issue: 2, pr: 101, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 3, ts: '2026-11-10T10:01:00Z', issue: 3, pr: 103, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 4, ts: '2026-11-10T10:02:00Z', issue: 4, pr: 104, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 5, ts: '2026-11-10T10:03:00Z', issue: 5, pr: 105, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 6, ts: '2026-11-10T10:04:00Z', issue: 6, pr: 106, event: 'MERGED', agent: 'pr-mgr' },
  ];
  const riskBands = [
    { pr: 101, issue: 1, repo_slug: SLUG, head_oid: 'a1', band: 'Low', reasons: ['Small'], missing_inputs: [], is_initial_ready: true },
    { pr: 101, issue: 1, repo_slug: SLUG, head_oid: 'a2', band: 'High', reasons: ['Post-Ready bounce'], missing_inputs: [], is_initial_ready: false },
    { pr: 103, issue: 3, repo_slug: SLUG, head_oid: 'b1', band: 'High', reasons: ['>500 source lines'], missing_inputs: [], is_initial_ready: true },
    { pr: 104, issue: 4, repo_slug: SLUG, head_oid: 'c1', band: 'Medium', reasons: ['220 source lines'], missing_inputs: [], is_initial_ready: true },
    { pr: 106, issue: 6, repo_slug: SLUG, head_oid: 'd1', band: 'Unknown', reasons: ['Diff stats unreadable'], missing_inputs: ['diff_stats'], is_initial_ready: true },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(101, 1)],
    riskBands,
  });

  const rb = sc.kpis.riskBands;
  assert.ok(rb, 'Expected kpis.riskBands');
  assert.equal(rb.bands.Low.mergedPrs, 1, 'Bundle PR #101 must count once under initial Low band');
  assert.equal(rb.bands.Low.escapes, 1);
  assert.equal(rb.bands.Low.ratePct, 100);
  assert.equal(rb.bands.Medium.mergedPrs, 1);
  assert.equal(rb.bands.High.mergedPrs, 1);
  assert.equal(rb.bands.High.escapes, 0);
  assert.equal(rb.bands.High.ratePct, 0);
  assert.equal(rb.bands.Unknown.mergedPrs, 1);
  assert.equal(rb.bands.noRecord.mergedPrs, 1);
  assert.equal(rb.calibration.flagged, true);
  assert.equal(rb.calibration.status, 'miscalibrated');

  const html = renderScorecardHtml(sc, { slug: SLUG, expanded: { riskBands: true } });
  assert.match(html, /Escapes by Initial Risk Band/);
  assert.match(html, /100%.*1 of 1|1 of 1.*100%/);
  assert.match(html, /0%.*0 of 1|0 of 1.*0%/);
  assert.match(html, /Unknown/);
  assert.match(html, /no record/i);
  assert.match(html, /High.*did not escape more often than Low/i);
});

test('AC6: calibration flag distinguishes calibrated (High > Low) from tie (High == Low) and empty groups', () => {
  const records = [1, 2, 3, 4].map((i) => ledgerRow(i, { pr: 300 + i, updatedAtMs: T0 + i * 1000 }));
  const transitions = records.map((r, idx) => ({
    seq: idx + 1,
    ts: '2026-11-10T10:00:00Z',
    issue: r.issue,
    pr: r.prNumber,
    event: 'MERGED',
    agent: 'pr-mgr',
  }));
  const riskBands = [
    { pr: 301, issue: 1, repo_slug: SLUG, head_oid: 'l1', band: 'Low', reasons: ['Small'], missing_inputs: [], is_initial_ready: true },
    { pr: 302, issue: 2, repo_slug: SLUG, head_oid: 'l2', band: 'Low', reasons: ['Small'], missing_inputs: [], is_initial_ready: true },
    { pr: 303, issue: 3, repo_slug: SLUG, head_oid: 'h1', band: 'High', reasons: ['Large'], missing_inputs: [], is_initial_ready: true },
    { pr: 304, issue: 4, repo_slug: SLUG, head_oid: 'h2', band: 'High', reasons: ['Large'], missing_inputs: [], is_initial_ready: true },
  ];

  // Well-calibrated: High 1/2 (50%) > Low 0/2 (0%) -> flagged: false, not miscalibrated
  const calibrated = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(303, 3)],
    riskBands,
  });
  assert.equal(calibrated.kpis.riskBands.bands.High.ratePct, 50);
  assert.equal(calibrated.kpis.riskBands.bands.Low.ratePct, 0);
  assert.equal(calibrated.kpis.riskBands.calibration.flagged, false);
  assert.equal(calibrated.kpis.riskBands.calibration.status, 'calibrated');

  // Tie with non-zero equal rates: High 1/2 (50%) == Low 1/2 (50%) -> flagged: true
  const tied = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(301, 1), escapeRow(303, 3)],
    riskBands,
  });
  assert.equal(tied.kpis.riskBands.bands.High.ratePct, 50);
  assert.equal(tied.kpis.riskBands.bands.Low.ratePct, 50);
  assert.equal(tied.kpis.riskBands.calibration.flagged, true);
  assert.equal(tied.kpis.riskBands.calibration.status, 'miscalibrated');
});

test('AC6: empty High or Low groups report insufficient_data instead of flagging, and last20 scopes calibration', () => {
  const records = Array.from({ length: 22 }, (_, i) =>
    ledgerRow(i + 1, { pr: 201 + i, updatedAtMs: T0 + (i + 1) * 1000 })
  );
  const transitions = records.map((r, i) => ({
    seq: i + 1,
    ts: '2026-11-10T10:00:00Z',
    issue: r.issue,
    pr: r.prNumber,
    event: 'MERGED',
    agent: 'pr-mgr',
  }));
  const riskBands = [
    { pr: 201, issue: 1, repo_slug: SLUG, head_oid: 'h1', band: 'Low', reasons: ['Small'], missing_inputs: [], is_initial_ready: true },
    { pr: 202, issue: 2, repo_slug: SLUG, head_oid: 'h2', band: 'Low', reasons: ['Small'], missing_inputs: [], is_initial_ready: true },
    ...records.slice(2).map((r) => ({
      pr: r.prNumber,
      issue: r.issue,
      repo_slug: SLUG,
      head_oid: `h${r.issue}`,
      band: 'High',
      reasons: ['Large'],
      missing_inputs: [],
      is_initial_ready: true,
    })),
  ];
  const last20 = computeScorecard(records, {
    repoSlug: SLUG,
    window: 'last20',
    transitions,
    humanEscapes: [escapeRow(201, 1), escapeRow(222, 22)],
    riskBands,
  });
  assert.equal(last20.kpis.riskBands.bands.Low.mergedPrs, 0);
  assert.equal(last20.kpis.riskBands.bands.High.mergedPrs, 20);
  assert.equal(last20.kpis.riskBands.calibration.flagged, false);
  assert.equal(last20.kpis.riskBands.calibration.status, 'insufficient_data');

  // String "false" for is_initial_ready must never count as initial
  const strFalse = computeScorecard([ledgerRow(1, { pr: 201, updatedAtMs: T0 + 1000 })], {
    repoSlug: SLUG,
    transitions: [{ seq: 1, ts: '2026-11-10T10:00:00Z', issue: 1, pr: 201, event: 'MERGED', agent: 'pr-mgr' }],
    humanEscapes: [],
    riskBands: [
      { pr: 201, issue: 1, repo_slug: SLUG, head_oid: 'h1', band: 'High', reasons: ['Later'], missing_inputs: [], is_initial_ready: 'false' },
    ],
  });
  assert.equal(strFalse.kpis.riskBands.bands.High.mergedPrs, 0);
  assert.equal(strFalse.kpis.riskBands.bands.noRecord.mergedPrs, 1);
});

test('AC2 & AC6: Demo Mode showcases risk bands on board cards and Scorecard calibration', () => {
  const demoState = buildFullState({ demo: true });
  const withBand = demoState.tickets.filter((t) => Boolean(t.riskBand));
  assert.ok(withBand.length >= 2, 'Demo Mode should showcase riskBand on multiple tickets');
  const demoSc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  assert.ok(demoSc.kpis.riskBands, 'Demo Scorecard should include kpis.riskBands');
});
