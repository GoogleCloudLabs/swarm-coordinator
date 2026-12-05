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

import { inTestProject } from './_isolate.mjs';
import { BOARD_UI_FILES, readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function sidecarDescriptionProblems(text, pkgVersion) {
  const problems = [];
  if (typeof text !== 'string' || !text.trim()) {
    return ['description must be a non-empty string'];
  }
  if (!text.includes(`(v${pkgVersion})`)) {
    problems.push(`description must name (v${pkgVersion})`);
  }
  if (text.length > 200) {
    problems.push(`description must be at most 200 characters (got ${text.length})`);
  }
  if (!/\bboard\b/i.test(text)) {
    problems.push('description must mention the board');
  }
  if (!/\bstages?\b/i.test(text)) {
    problems.push('description must mention ticket stage');
  }
  if (!/\bticket/i.test(text)) {
    problems.push('description must mention tickets');
  }
  if (!/\bScorecard\b/.test(text)) {
    problems.push('description must mention the Scorecard');
  }
  if (/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b(?:TAKEOVER|BOUNCE|MERGED)\b/.test(text)) {
    problems.push('description must not contain event names in capitals');
  }
  if (/\b(?:GraphQL|REST|API|JSONL|HTTP|HTTPS)\b/i.test(text)) {
    problems.push('description must not name APIs or protocols');
  }
  return problems;
}

function pluginDescriptionProblems(text) {
  const problems = [];
  if (typeof text !== 'string' || !text.trim()) {
    return ['plugin description must be a non-empty string'];
  }
  if (/\b\d+-Gate\b/i.test(text)) {
    problems.push('plugin description must not use numbered gate jargon');
  }
  if (/\bsidecar\b/i.test(text)) {
    problems.push('plugin description must not use sidecar jargon');
  }
  if (/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b(?:TAKEOVER|BOUNCE|MERGED)\b/.test(text)) {
    problems.push('plugin description must not contain event names in capitals');
  }
  if (/\b(?:GraphQL|REST|API|JSONL|HTTP|HTTPS)\b/i.test(text)) {
    problems.push('plugin description must not name APIs or protocols');
  }
  return problems;
}

test('sidecar and plugin description rules catch length, jargon, uppercase events, and API names', () => {
  const base = 'Shows the stage of each ticket on a board with a Scorecard (v0.5.5)';
  assert.deepEqual(sidecarDescriptionProblems(base, '0.5.5'), []);

  const exact200 = `${base}${' '.repeat(200 - base.length)}`;
  assert.equal(exact200.length, 200);
  assert.deepEqual(sidecarDescriptionProblems(exact200, '0.5.5'), []);

  const over200 = `${base}${' '.repeat(201 - base.length)}`;
  assert.equal(over200.length, 201);
  assert.ok(
    sidecarDescriptionProblems(over200, '0.5.5').some((m) => m.includes('200 characters'))
  );

  assert.ok(
    sidecarDescriptionProblems(`${base} TESTS_APPROVED`, '0.5.5').some((m) =>
      m.includes('capitals')
    )
  );
  assert.ok(
    sidecarDescriptionProblems(`${base} via GraphQL`, '0.5.5').some((m) =>
      m.includes('APIs')
    )
  );
  assert.ok(
    sidecarDescriptionProblems('Shows each item on a board with a Scorecard (v0.5.5)', '0.5.5').some(
      (m) => m.includes('ticket')
    )
  );

  assert.deepEqual(
    pluginDescriptionProblems('Run multiple coding agents together with shared review and a Scorecard.'),
    []
  );
  assert.ok(
    pluginDescriptionProblems('Portable 6-Gate coordinator sidecar.').some((m) =>
      m.includes('gate jargon')
    )
  );
  assert.ok(
    pluginDescriptionProblems('Coordinator with TESTS_APPROVED and GraphQL').length >= 2
  );
});

test('sidecar.json description is plain, short, and valid', () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const sidecarCfg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'sidecar.json'), 'utf8')
  );
  assert.deepEqual(sidecarDescriptionProblems(sidecarCfg.description, pkgVersion), []);
});

test('plugin.json description is plain and free of jargon', () => {
  const pluginCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.deepEqual(pluginDescriptionProblems(pluginCfg.description), []);
});

test('sidecar.json and board assets exist with Apache-2.0 headers and dual entrypoints', () => {
  const sidecarJsonPath = path.join(REPO_ROOT, 'sidecars', 'board', 'sidecar.json');
  assert.ok(fs.existsSync(sidecarJsonPath), 'Missing sidecars/board/sidecar.json');
  const sidecarCfg = JSON.parse(fs.readFileSync(sidecarJsonPath, 'utf8'));

  assert.equal(sidecarCfg.command, 'node');
  assert.deepEqual(sidecarCfg.args, ['main.mjs']);
  assert.equal(sidecarCfg.restart_policy, 'always');
  assert.equal(sidecarCfg.has_web_ui, true);
  // The description ends with the release version. It must be the one in package.json.
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  assert.ok(
    sidecarCfg.description.includes(`(v${pkgVersion})`),
    `sidecar.json description must name v${pkgVersion}`
  );

  const views = sidecarCfg.ui_config?.views || [];
  const auxView = views.find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  const sidebarView = views.find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_SIDEBAR');
  assert.ok(auxView && auxView.path === '/', 'Expected AuxPane entrypoint at /');
  assert.ok(sidebarView && sidebarView.path === '/dashboard', 'Expected Sidebar entrypoint at /dashboard');

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/board/index.html'), 'utf8');
  assert.match(indexHtml, /id="up-next-bar"/);

  const appJs = readBoardUiSource();
  assert.match(appJs, /function renderUpNextBar\(/);
  assert.match(appJs, /action:\s*'dispatch_wave'/);
  assert.match(appJs, /action:\s*'dispatch_issue'/);
  assert.match(appJs, /data-score-window=/);
  assert.match(appJs, /action:\s*'graduate_pitfall'/);
  assert.match(appJs, /action:\s*'distill_escape'/);
  assert.match(appJs, /byModelPairing/);

  for (const rel of [
    'sidecars/board/main.mjs',
    'sidecars/board/demo_fixtures.mjs',
    'sidecars/board/index.html',
    'sidecars/board/styles.css',
    ...BOARD_UI_FILES.map((f) => `sidecars/board/${f}`),
  ]) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing ${rel}`);
    const head = fs.readFileSync(abs, 'utf8').split('\n').slice(0, 20).join('\n');
    assert.match(head, /Copyright 2026 Google LLC/);
    assert.match(head, /Licensed under the Apache License, Version 2\.0/);
  }
});

test('gate inference handles Gates 1..6, FAST_TRACK_APPROVED, AC trace, and safe bounce regex', async () => {
  const { BOUNCE_SIGNAL_RE, inferTicketFromSignals } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  // Hyphenated prose like "post-bounce" must never false-trigger BOUNCE_SIGNAL_RE
  assert.equal(BOUNCE_SIGNAL_RE.test('Verified post-bounce unit tests pass'), false);
  assert.equal(BOUNCE_SIGNAL_RE.test('non-bounce follow-up note'), false);
  assert.equal(BOUNCE_SIGNAL_RE.test('[#42] BOUNCE_FIX_NEEDED: fix null check'), true);
  assert.equal(BOUNCE_SIGNAL_RE.test('[#42] BOUNCE PR #108 back to dev'), true);

  const webBaseUrl = 'https://github.com/acme-cloud/payment-router';

  // 1. Gate 1 with AC1..AC3 trace
  const g1 = inferTicketFromSignals({
    issue: 101,
    webBaseUrl,
    events: [
      {
        seq: 1,
        agent: 'dev-101',
        kind: 'post',
        rawText: '[#101] Proposed plan covering AC1, AC2, and AC3.',
        text: 'Proposed plan covering AC1, AC2, and AC3.',
      },
    ],
    issueWorkers: [{ kind: 'dev', name: 'dev-101', state: 'working', model: 'gemini-pro', steps: 4 }],
  });
  assert.equal(g1.gate, 1);
  assert.equal(g1.acCount, 3);
  assert.equal(g1.issueUrl, 'https://github.com/acme-cloud/payment-router/issues/101');

  // 2. Fast-Track skips Gate 2 directly to Gate 3 when FAST_TRACK_APPROVED is posted
  const gFast = inferTicketFromSignals({
    issue: 102,
    webBaseUrl,
    events: [
      {
        seq: 2,
        agent: 'coordinator',
        kind: 'post',
        rawText: '[#102] FAST_TRACK_APPROVED — pure docs/config update, skip Gate 2.',
        text: 'FAST_TRACK_APPROVED — pure docs/config update, skip Gate 2.',
      },
    ],
    issueWorkers: [{ kind: 'dev', name: 'dev-102', state: 'working', model: 'gemini-flash', steps: 5 }],
  });
  assert.equal(gFast.gate, 3);
  assert.equal(gFast.fastTrack, true);

  // 3. Ready PR with "post-bounce" prose stays in Gate 5 when adv_lgtm_on_head is true
  const g5Clean = inferTicketFromSignals({
    issue: 103,
    webBaseUrl,
    events: [
      {
        seq: 10,
        agent: 'coordinator',
        kind: 'post',
        rawText: '[#103] TAKEOVER PR #203 — post-bounce checks green.',
        text: 'TAKEOVER PR #203 — post-bounce checks green.',
      },
    ],
    issueWorkers: [],
    pr: {
      number: 203,
      is_draft: false,
      head_branch: 'feat/103-webhook-retry',
      head_oid: 'abc1234def5678',
      adv_lgtm_on_head: true,
      needs_adv_rereview: false,
      ci_settled_5m: true,
      settle_seconds_remaining: 0,
      passing_checks_count: 6,
      pending_checks: [],
      failing_checks: [],
      next_action: 'WAITING_HUMAN_REVIEW',
    },
  });
  assert.equal(g5Clean.gate, 5);
  assert.equal(g5Clean.loopGuard.bounceCycles, 0);

  // 4. Ready PR with needs_adv_rereview pulls back to Gate 4 until ADV_REVIEW_CLEAN / adv_lgtm_on_head
  const g4Bounce = inferTicketFromSignals({
    issue: 104,
    webBaseUrl,
    events: [
      {
        seq: 11,
        agent: 'pr-mgr',
        kind: 'post',
        rawText: '[#104] BOUNCE_FIX_NEEDED on PR #204 (ORIGIN: WEAK_TESTS)',
        text: 'BOUNCE_FIX_NEEDED on PR #204 (ORIGIN: WEAK_TESTS)',
      },
      {
        seq: 12,
        agent: 'dev-104',
        kind: 'post',
        rawText: '[#104] Follow-up fix pushed on 9988776',
        text: 'Follow-up fix pushed on 9988776',
      },
    ],
    issueWorkers: [{ kind: 'adv-rev', name: 'adv-rev-104', state: 'waiting', model: 'claude-sonnet', steps: 9 }],
    pr: {
      number: 204,
      is_draft: false,
      head_branch: 'fix/104-idempotency',
      head_oid: '99887766554433',
      last_adv_review_oid: '1122334',
      adv_lgtm_on_head: false,
      needs_adv_rereview: true,
      adv_bounce_origins: ['WEAK_TESTS'],
      human_escape: true,
      human_escape_reviewers: ['alice'],
      pending_checks: [],
      failing_checks: [],
    },
  });
  assert.equal(g4Bounce.gate, 4);
  assert.equal(g4Bounce.reviewLoop?.kind, 'NEEDS_ADV_REREVIEW');
  assert.deepEqual(g4Bounce.bounceOrigins, ['WEAK_TESTS']);
  assert.equal(g4Bounce.humanEscape, true);

  // 5. Gate 6 when MERGED signal is posted
  const g6 = inferTicketFromSignals({
    issue: 105,
    webBaseUrl,
    events: [
      {
        seq: 20,
        agent: 'pr-mgr',
        kind: 'post',
        rawText: '[#105] MERGED PR #205 cleanly via Fast-Drain.',
        text: 'MERGED PR #205 cleanly via Fast-Drain.',
      },
    ],
    issueWorkers: [{ kind: 'dev', name: 'dev-105', state: 'killed', killed: true, model: 'claude-opus', steps: 18 }],
  });
  assert.equal(g6.gate, 6);
});

test('groupQuotaPools groups vendor families and reset windows dynamically without hardcoded codenames', async () => {
  const { groupQuotaPools } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const resetA = '2026-11-07T18:00:00Z';
  const resetB = '2026-11-07T20:00:00Z';
  const { pools, models } = groupQuotaPools([
    {
      label: 'Claude Opus 4.6 (Thinking)',
      modelOrAlias: { model: 'claude-opus-4-6' },
      quotaInfo: { remainingFraction: 0.62, resetTime: resetA },
    },
    {
      label: 'Claude Sonnet 4.6 (Thinking)',
      modelOrAlias: { model: 'claude-sonnet-4-6' },
      quotaInfo: { remainingFraction: 0.62, resetTime: resetA },
    },
    {
      label: 'Gemini 2.5 Pro',
      modelOrAlias: { model: 'gemini-2.5-pro' },
      quotaInfo: { remainingFraction: 0.84, resetTime: resetB },
    },
    {
      label: 'Gemini 2.5 Flash',
      modelOrAlias: { model: 'gemini-2.5-flash' },
      quotaInfo: { remainingFraction: 0.95, resetTime: resetB },
    },
  ]);

  assert.ok(pools.length >= 3, 'Expected distinct pools for Claude, Gemini Pro, and Gemini Flash');
  const claudePool = pools.find((p) => /Claude/i.test(p.title));
  const proPool = pools.find((p) => /Gemini Pro/i.test(p.title));
  const flashPool = pools.find((p) => /Flash/i.test(p.title));

  assert.ok(claudePool);
  assert.equal(claudePool.pct, 62);
  assert.equal(claudePool.resetTime, resetA);
  assert.ok(proPool && proPool.pct === 84);
  assert.ok(flashPool && flashPool.pct === 95);
  assert.ok(models.some((m) => m.slug === 'claude-opus-4-6' && m.pct === 62));
});

test('sortHumanReviewQueue orders disjoint leaves before shared contracts before overlaps and formats digest', async () => {
  const { sortHumanReviewQueue, formatReviewDigestMarkdown } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tickets = [
    {
      issue: 301,
      title: 'Add webhook signature header option to config',
      gate: 5,
      pr: {
        number: 501,
        url: 'https://github.com/acme-cloud/payment-router/pull/501',
        isDraft: false,
        nextAction: 'WAITING_HUMAN_REVIEW',
        ciSettled5m: true,
        settleRemaining: 0,
        mergeFastPath: true,
        touchesSharedContract: true,
        overlappingOpenPrs: [],
        advLgtmOnHead: true,
        headOid: 'aaa1111',
      },
    },
    {
      issue: 302,
      title: 'Fix retry jitter calculation in backoff helper',
      gate: 5,
      pr: {
        number: 502,
        url: 'https://github.com/acme-cloud/payment-router/pull/502',
        isDraft: false,
        nextAction: 'READY_TO_MERGE',
        ciSettled5m: true,
        settleRemaining: 0,
        mergeFastPath: true,
        touchesSharedContract: false,
        overlappingOpenPrs: [],
        advLgtmOnHead: true,
        approvedBy: ['reviewer1'],
        headOid: 'bbb2222',
      },
    },
    {
      issue: 303,
      title: 'Refactor settlement batcher metrics',
      gate: 5,
      pr: {
        number: 503,
        url: 'https://github.com/acme-cloud/payment-router/pull/503',
        isDraft: false,
        nextAction: 'WAITING_HUMAN_REVIEW',
        ciSettled5m: true,
        settleRemaining: 0,
        mergeFastPath: false,
        touchesSharedContract: false,
        overlappingOpenPrs: [{ pr: 504, files: ['src/batcher.py'] }],
        advLgtmOnHead: true,
        headOid: 'ccc3333',
      },
    },
    {
      issue: 304,
      title: 'Add ISO currency code validator leaf module',
      gate: 5,
      pr: {
        number: 504,
        url: 'https://github.com/acme-cloud/payment-router/pull/504',
        isDraft: false,
        nextAction: 'WAITING_HUMAN_REVIEW',
        ciSettled5m: true,
        settleRemaining: 0,
        mergeFastPath: true,
        touchesSharedContract: false,
        overlappingOpenPrs: [],
        advLgtmOnHead: true,
        headOid: 'ddd4444',
      },
    },
  ];

  const queue = sortHumanReviewQueue(tickets);
  assert.deepEqual(
    queue.map((q) => q.prNumber),
    [502, 504, 501, 503],
    'Expected READY leaf (502) -> Review leaf (504) -> Shared contract (501) -> Overlapping PR (503)'
  );

  const md = formatReviewDigestMarkdown(queue, {
    repoSlug: 'acme-cloud/payment-router',
    webBaseUrl: 'https://github.com/acme-cloud/payment-router',
  });
  assert.match(md, /### Gate 5 Human Review Queue — acme-cloud\/payment-router/);
  assert.match(md, /\[PR #502\]\(https:\/\/github\.com\/acme-cloud\/payment-router\/pull\/502\)/);
  assert.ok(md.indexOf('PR #502') < md.indexOf('PR #504'));
  assert.ok(md.indexOf('PR #504') < md.indexOf('PR #501'));
  assert.ok(md.indexOf('PR #501') < md.indexOf('PR #503'));
});

test('LedgerStore deduplicates unchanged polls, tracks gate durations, and aggregates Scorecard + pitfall promotion', async () => {
  const { LedgerStore, computeScorecard, promotePitfallRule } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-ledger-test-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const store = new LedgerStore({ ledgerPath });

    const t0 = Date.parse('2026-11-07T10:00:00Z');
    const t1 = t0 + 12 * 60 * 1000; // +12m
    const t2 = t1 + 18 * 60 * 1000; // +18m

    // Initial Gate 2 snapshot
    const r1 = store.recordSnapshot({
      repoSlug: 'acme-cloud/payment-router',
      nowMs: t0,
      tickets: [
        {
          issue: 201,
          title: 'Validate webhook replay window',
          epic: 'area:webhooks',
          gate: 2,
          fastTrack: false,
          bounceOrigins: [],
          humanEscape: false,
          loopGuard: { testChangesRounds: 0, advTotalRounds: 1, bounceCycles: 0 },
          workers: [{ kind: 'dev', name: 'dev-201', model: 'claude-sonnet-4-6', steps: 6 }],
        },
      ],
    });
    assert.equal(r1.appended, 1);

    // Identical poll 2.5s later must not append duplicate JSONL lines
    const rDup = store.recordSnapshot({
      repoSlug: 'acme-cloud/payment-router',
      nowMs: t0 + 2500,
      tickets: [
        {
          issue: 201,
          title: 'Validate webhook replay window',
          epic: 'area:webhooks',
          gate: 2,
          fastTrack: false,
          bounceOrigins: [],
          humanEscape: false,
          loopGuard: { testChangesRounds: 0, advTotalRounds: 1, bounceCycles: 0 },
          workers: [{ kind: 'dev', name: 'dev-201', model: 'claude-sonnet-4-6', steps: 6 }],
        },
      ],
    });
    assert.equal(rDup.appended, 0);

    // Advance #201 to Gate 4 with WEAK_TESTS bounce, plus add #202 with same area+origin for 2+ pitfall detection
    store.recordSnapshot({
      repoSlug: 'acme-cloud/payment-router',
      nowMs: t1,
      tickets: [
        {
          issue: 201,
          title: 'Validate webhook replay window',
          epic: 'area:webhooks',
          gate: 4,
          fastTrack: false,
          bounceOrigins: ['WEAK_TESTS'],
          humanEscape: true,
          loopGuard: { testChangesRounds: 0, advTotalRounds: 2, bounceCycles: 1 },
          workers: [
            { kind: 'dev', name: 'dev-201', model: 'claude-sonnet-4-6', steps: 14 },
            { kind: 'adv-rev', name: 'adv-rev-201', model: 'gemini-2.5-pro', steps: 8 },
          ],
        },
        {
          issue: 202,
          title: 'Reject expired webhook timestamps',
          epic: 'area:webhooks',
          gate: 6,
          fastTrack: false,
          pr: { number: 302 },
          changedFiles: ['server/webhooks/replay.py'],
          bounceOrigins: ['WEAK_TESTS'],
          humanEscape: false,
          loopGuard: { testChangesRounds: 0, advTotalRounds: 2, bounceCycles: 1 },
          workers: [
            { kind: 'dev', name: 'dev-202', model: 'gemini-2.5-pro', steps: 15 },
            { kind: 'adv-rev', name: 'adv-rev-202', model: 'claude-opus-4-6', steps: 7 },
          ],
        },
      ],
    });

    // Merge #201 at t2
    store.recordSnapshot({
      repoSlug: 'acme-cloud/payment-router',
      nowMs: t2,
      tickets: [
        {
          issue: 201,
          title: 'Validate webhook replay window',
          epic: 'area:webhooks',
          gate: 6,
          fastTrack: false,
          pr: { number: 301 },
          changedFiles: ['server/webhooks/replay.py'],
          bounceOrigins: ['WEAK_TESTS'],
          humanEscape: true,
          loopGuard: { testChangesRounds: 0, advTotalRounds: 2, bounceCycles: 1 },
          workers: [
            { kind: 'dev', name: 'dev-201', model: 'claude-sonnet-4-6', steps: 16 },
            { kind: 'adv-rev', name: 'adv-rev-201', model: 'gemini-2.5-pro', steps: 9 },
          ],
        },
      ],
    });

    // Reload from disk to verify persistence
    const reloaded = new LedgerStore({ ledgerPath });
    const records = reloaded.getTicketRecords({ repoSlug: 'acme-cloud/payment-router' });
    assert.equal(records.length, 2);

    const sc = computeScorecard(records, { repoSlug: 'acme-cloud/payment-router' });
    assert.equal(sc.kpis.trackedTickets, 2);
    assert.equal(sc.kpis.mergedTickets, 2);
    // The flag on a history row no longer sets the escape rate; with no captured review
    // classified as an escape, the rate is zero out of the two merged tickets.
    assert.equal(sc.kpis.humanEscapeRatePct, 0);
    assert.deepEqual(sc.kpis.humanEscapes, {
      escapes: 0,
      escapesNotMerged: 0,
      followUps: 0,
      notEscapes: 0,
      unclassified: 0,
      mergedPrs: 2,
      mergedWithoutRecord: 0,
      byCause: { code: 0, process: 0, unset: 0 },
      ratePct: 0,
      rateReason: '',
    });

    const weakTestsBucket = sc.bounceOrigins.find((b) => b.origin === 'WEAK_TESTS');
    assert.ok(weakTestsBucket && weakTestsBucket.count === 2);

    // The history rows keep what the board saw between polls, but the Scorecard's gate
    // times come from the transition records only, and none were given here.
    const gate2Row = records.find((r) => r.issue === 201);
    assert.equal(gate2Row.gateDurationsMs[2] ?? gate2Row.gateDurationsMs['2'], 12 * 60_000);
    const gate2Cycle = sc.gateCycleTimes.find((g) => g.gate === 2);
    assert.deepEqual(
      [gate2Cycle.medianMinutes, gate2Cycle.p90Minutes, gate2Cycle.sampleCount],
      [0, 0, 0]
    );
    assert.ok(!('avgMinutes' in gate2Cycle));

    assert.ok(
      sc.pitfallCandidates.some((c) => c.area === 'area:webhooks' && c.origin === 'WEAK_TESTS' && c.count >= 2),
      'Expected 2+ repeat-pitfall candidate for area:webhooks + WEAK_TESTS'
    );

    // Passive pitfall pre-flight check: board prepares metadata and never writes review-pitfalls.md directly
    const fakeRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    const promo = promotePitfallRule({
      repoRoot: fakeRepo,
      area: 'area:webhooks',
      origin: 'WEAK_TESTS',
      ruleText: 'Assert exact replay-window boundary timestamps (0s, +300s, +301s) at the public verifier interface.',
      issues: [201, 202],
    });
    assert.equal(promo.ok, true);
    assert.equal(promo.passive, true);
    assert.equal(promo.areaTag, '[area:webhooks]');
    assert.match(promo.sectionHeader, /## \[area:webhooks\] Webhooks/);
    assert.match(promo.suggestedBullet, /replay-window boundary timestamps/);
    assert.equal(
      fs.existsSync(path.join(fakeRepo, '.agents', 'coordinator', 'review-pitfalls.md')),
      false,
      'Board sidecar must never write review-pitfalls.md directly'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('demo showcase fixtures return complete Pipeline and Scorecard payloads with zero internal leaks', async () => {
  const { buildDemoState, DEMO_LEDGER_RECORDS, DEMO_HUMAN_ESCAPES } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'demo_fixtures.mjs')
  );
  const { computeScorecard } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const demoState = buildDemoState();
  assert.equal(demoState.demo, true);
  assert.equal(demoState.repo?.repoSlug, 'acme-cloud/payment-router');
  assert.ok(demoState.tickets.length >= 6);
  assert.ok(demoState.reviewQueue.length >= 2);
  assert.ok(demoState.reviewDigestMarkdown.includes('acme-cloud/payment-router'));
  assert.ok(demoState.upNext, 'Expected demoState.upNext Gate 0 queue');
  assert.ok(demoState.upNext.readyCount >= 2);
  assert.ok(demoState.upNext.softReadyCount >= 1);
  assert.ok(Array.isArray(demoState.upNext.disjointReadyIds) && demoState.upNext.disjointReadyIds.length >= 1);
  assert.ok(Array.isArray(DEMO_HUMAN_ESCAPES) && DEMO_HUMAN_ESCAPES.length >= 1);

  const gatesPresent = new Set(demoState.tickets.map((t) => t.gate));
  for (const g of [1, 2, 4, 5, 6]) {
    assert.ok(gatesPresent.has(g), `Expected demo state to include Gate ${g}`);
  }

  const demoScorecard = computeScorecard(DEMO_LEDGER_RECORDS, {
    repoSlug: 'acme-cloud/payment-router',
    humanEscapes: DEMO_HUMAN_ESCAPES,
  });
  assert.equal(demoScorecard.demo === undefined || typeof demoScorecard.demo === 'boolean', true);
  assert.ok(demoScorecard.kpis.trackedTickets >= 10);
  assert.ok(demoScorecard.byModelFamily.length >= 2);
  assert.ok(Array.isArray(demoScorecard.byModelPairing) && demoScorecard.byModelPairing.length >= 2);
  assert.ok(Array.isArray(demoScorecard.humanEscapes) && demoScorecard.humanEscapes.length >= 1);
  assert.ok(demoScorecard.byArea.length >= 3);
  assert.equal(demoScorecard.bounceOrigins.length, 5);
  assert.ok(demoScorecard.pitfallCandidates.length >= 2);
});

test('buildFullState discovers local fallback board.jsonl and git remote origin URL dynamically', async () => {
  const { buildFullState, parseGitRemoteUrl } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const sshParsed = parseGitRemoteUrl('git@github.com:example-org/billing-engine.git');
  assert.equal(sshParsed.repoSlug, 'example-org/billing-engine');
  assert.equal(sshParsed.webBaseUrl, 'https://github.com/example-org/billing-engine');

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-local-board-'));
  const prevTarget = process.env.COORDINATOR_TARGET_REPO;
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    fs.mkdirSync(path.join(tmpRepo, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/example-org/billing-engine.git\n',
      'utf8'
    );
    const runtimeDir = path.join(tmpRepo, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const boardLines = [
      JSON.stringify({
        seq: 1,
        time: '2026-11-07 14:00:00 UTC',
        agent: 'coordinator',
        kind: 'post',
        issue: 77,
        text: '[#77] PLAN_APPROVED — proceed to Gate 2 red tests for AC1 and AC2.',
      }),
    ];
    fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), `${boardLines.join('\n')}\n`, 'utf8');

    const isolatedData = path.join(tmpRepo, '.sidecar-data');
    process.env.COORDINATOR_TARGET_REPO = tmpRepo;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = isolatedData;

    const localId = `local-${path.basename(tmpRepo)}`;
    const snap = buildFullState({ requestedSwarmId: localId });
    assert.equal(snap.swarm?.id, localId);
    assert.equal(snap.swarm?.mode, 'local-board');
    assert.equal(snap.repo?.repoSlug, 'example-org/billing-engine');
    assert.equal(snap.repo?.webBaseUrl, 'https://github.com/example-org/billing-engine');

    const t77 = snap.tickets.find((t) => t.issue === 77);
    assert.ok(t77, 'Expected ticket #77 from local fallback board.jsonl');
    assert.equal(t77.gate, 2);
    assert.equal(t77.acCount, 2);
    assert.equal(t77.issueUrl, 'https://github.com/example-org/billing-engine/issues/77');
  } finally {
    if (prevTarget === undefined) delete process.env.COORDINATOR_TARGET_REPO;
    else process.env.COORDINATOR_TARGET_REPO = prevTarget;
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('local-board auto-discovers repo from active conversation transcript and dispatches operator actions with or without native swarm', async () => {
  const { buildFullState, executeOperatorAction } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  assert.equal(
    typeof executeOperatorAction,
    'function',
    'Expected executeOperatorAction to be exported from main.mjs'
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-dual-host-'));
  const prevTarget = process.env.COORDINATOR_TARGET_REPO;
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    delete process.env.COORDINATOR_TARGET_REPO;

    // Simulate <appData>/sidecar_data/swarm-coordinator/data so findAppDataDirs() finds <appData>/brain
    const appDataDir = path.join(tmpRoot, 'appdata');
    const sidecarDataDir = path.join(appDataDir, 'sidecar_data', 'swarm-coordinator', 'data');
    fs.mkdirSync(sidecarDataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = sidecarDataDir;

    // Create target git repo with local fallback board.jsonl (outside process.cwd())
    const targetRepo = path.join(tmpRoot, 'order-service');
    fs.mkdirSync(path.join(targetRepo, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(targetRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-cloud/order-service.git\n',
      'utf8'
    );
    const runtimeDir = path.join(targetRepo, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const boardPath = path.join(runtimeDir, 'board.jsonl');
    fs.writeFileSync(
      boardPath,
      `${JSON.stringify({
        seq: 1,
        time: '2026-11-07 15:00:00 UTC',
        agent: 'coordinator',
        kind: 'post',
        issue: 88,
        text: '[#88] PLAN_APPROVED — proceed to Gate 2 red tests for AC1.',
      })}\n`,
      'utf8'
    );

    // Simulate active host conversation transcript pointing into targetRepo
    const hostConvId = '11111111-2222-3333-4444-555555555555';
    const convLogDir = path.join(appDataDir, 'brain', hostConvId, '.system_generated', 'logs');
    fs.mkdirSync(convLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(convLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: path.join(targetRepo, 'README.md') } }],
      })}\n`,
      'utf8'
    );

    // 1. Auto-discover local-order-service from currentConvId without COORDINATOR_TARGET_REPO
    const snap = buildFullState({ currentConvId: hostConvId });
    assert.equal(snap.swarm?.id, 'local-order-service');
    assert.equal(snap.swarm?.mode, 'local-board');
    assert.equal(snap.repo?.repoSlug, 'acme-cloud/order-service');

    // 2. Local-board operator actions with attached host conversationId: wakes chat + logs to board.jsonl
    const sentMessages = [];
    const sendStub = (convId, msg) => {
      sentMessages.push({ convId, msg });
    };

    const swapRes = await executeOperatorAction(
      {
        action: 'swap_model',
        swarmId: 'local-order-service',
        conversationId: hostConvId,
        issue: 88,
        worker: 'dev-88',
        model: 'gemini-2.5-pro',
      },
      { snap, sendToConversation: sendStub }
    );
    assert.equal(swapRes.ok, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].convId, hostConvId);
    assert.match(sentMessages[0].msg, /invoke_subagent/);
    assert.doesNotMatch(sentMessages[0].msg, /swarm\{action:"model"/);

    const planRes = await executeOperatorAction(
      {
        action: 'plan_of_3',
        swarmId: 'local-order-service',
        conversationId: hostConvId,
        issue: 88,
      },
      { snap, sendToConversation: sendStub }
    );
    assert.equal(planRes.ok, true);
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1].msg, /run_workflow/);
    assert.match(sentMessages[1].msg, /invoke_subagent/);

    // 3. Local-board operator action from standalone /dashboard (no conversationId): persists to board.jsonl
    const standaloneRes = await executeOperatorAction(
      {
        action: 'directive',
        swarmId: 'local-order-service',
        issue: 88,
        text: 'Prioritize idempotency key test coverage.',
      },
      { snap, sendToConversation: sendStub }
    );
    assert.equal(standaloneRes.ok, true);
    const updatedBoard = fs
      .readFileSync(boardPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(updatedBoard.length >= 4, 'Expected operator actions appended to local board.jsonl');
    assert.ok(
      updatedBoard.some((m) => /Prioritize idempotency key test coverage/.test(m.text)),
      'Expected standalone directive recorded on local board.jsonl'
    );

    // 4. Native swarm mode preserves direct swarm{action:"model"} routing
    const nativeSwarmId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const nativeSnap = {
      ...snap,
      swarm: { ...snap.swarm, id: nativeSwarmId, mode: 'swarm' },
    };
    const nativeSwap = await executeOperatorAction(
      {
        action: 'swap_model',
        swarmId: nativeSwarmId,
        issue: 88,
        worker: 'dev-88',
        model: 'claude-sonnet-4-6',
      },
      { snap: nativeSnap, sendToConversation: sendStub }
    );
    assert.equal(nativeSwap.ok, true);
    assert.equal(sentMessages[sentMessages.length - 1].convId, nativeSwarmId);
    assert.match(sentMessages[sentMessages.length - 1].msg, /swarm\{action:"model"/);
  } finally {
    if (prevTarget === undefined) delete process.env.COORDINATOR_TARGET_REPO;
    else process.env.COORDINATOR_TARGET_REPO = prevTarget;
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function makeBaseFixture({
  boardMsgs = [],
  transitions = [],
  prs = [],
  prsUpdatedAt = 0,
  issues = {},
  members = {},
}) {
  return {
    swarm: {
      id: 'e084d8b4-ea70-4a20-8147-21bfe7b5feec',
      appData: '/tmp',
      swarmDir: '/tmp',
      title: 'Payment Router Coordinator',
      members,
    },
    boardMsgs,
    transitions,
    prs,
    prsUpdatedAt,
    issues,
  };
}

test('multi-PR pr-mgr message merging PR #275 does NOT mark open PR #270 (#207) as Gate 6 Merged', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      members: {
        'dev-207': { conversation_id: '11111111-1111-1111-1111-111111111111', killed: true },
        'pr-mgr': { conversation_id: '22222222-2222-2222-2222-222222222222', killed: false },
      },
      boardMsgs: [
        {
          seq: 283,
          time: '2026-11-07 14:16:51',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#207] TAKEOVER PR #270 (Closes #207, head 547f1267dd9331ff346d8d3381a55021b4415928, risk=low).',
        },
        {
          seq: 304,
          time: '2026-11-07 14:31:33',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #275 (`festival-orchestrator-findings` @ `5835f24`) — board & worktrees synced.\n\nAlso resolved verified bot thread on PR #270 (`#207` @ `547f126`) after 11/11 CI green + 5m settle; PR #270 is now `[WAITING_HUMAN_REVIEW]`.',
        },
      ],
      prs: [
        {
          number: 270,
          title: 'feat(control-plane): measure stuck jobs by state_entered_at (#207)',
          head_branch: 'feat/207-stuck-job-state-entered-at',
          head_oid: '547f1267dd9331ff346d8d3381a55021b4415928',
          is_draft: false,
          closing_issues: [207],
          passing_checks_count: 11,
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          adv_lgtm_on_head: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:40:00Z'),
      issues: {
        207: {
          number: 207,
          title: 'Measure stuck jobs by time in the current state',
          state: 'OPEN',
          labels: [],
        },
      },
    })
  );

  const t207 = snap.tickets.find((t) => t.issue === 207);
  assert.ok(t207, 'expected ticket #207 in snapshot');
  assert.equal(t207.gate, 5, 'open Ready PR #270 must remain in Gate 5, not Gate 6 Merged');
});

test('prose mention of another MERGED PR inside a [#207] coordinator message does not mark #207 as Gate 6', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs: [
        {
          seq: 10,
          time: '2026-11-07 14:10:00',
          agent: 'coordinator',
          kind: 'post',
          text: '[#207] @pr-mgr After PR #266 is MERGED, sync main into PR #270 if needed.',
        },
      ],
      prs: [
        {
          number: 270,
          title: 'feat: #207',
          head_branch: 'feat/207-stuck',
          head_oid: '547f126',
          is_draft: false,
          closing_issues: [207],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:11:00Z'),
    })
  );

  const t207 = snap.tickets.find((t) => t.issue === 207);
  assert.equal(t207?.gate, 5);
});

test('stale MERGED PR #270 board post does not override an OPEN PR once prs poll refreshes after the post', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs: [
        {
          seq: 50,
          time: '2026-11-07 14:00:00 UTC',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #270 (#207) — synced.',
        },
      ],
      prs: [
        {
          number: 270,
          title: 'feat: #207',
          head_branch: 'feat/207-stuck',
          head_oid: '547f126',
          is_draft: false,
          closing_issues: [207],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:05:00Z'),
      issues: { 207: { number: 207, title: 'Issue 207', state: 'OPEN', labels: [] } },
    })
  );

  const t207 = snap.tickets.find((t) => t.issue === 207);
  assert.equal(t207?.gate, 5);
});

test('genuine MERGED PR #270 transitions #207 to Gate 6 both before and after the next prs poll', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const boardMsgs = [
    {
      seq: 283,
      time: '2026-11-07 14:16:51 UTC',
      agent: 'coordinator',
      kind: 'post',
      text: '@pr-mgr [#207] TAKEOVER PR #270 (Closes #207).',
    },
    {
      seq: 310,
      time: '2026-11-07 15:00:10 UTC',
      agent: 'pr-mgr',
      kind: 'post',
      text: '@coordinator MERGED PR #270 (#207 @ 547f126) — board & worktrees synced.',
    },
  ];

  // 1. Immediately after board post, before 20s prs cache refreshes:
  const beforePoll = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs,
      prs: [
        {
          number: 270,
          title: 'feat: #207',
          head_branch: 'feat/207-stuck',
          head_oid: '547f126',
          is_draft: false,
          closing_issues: [207],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T15:00:00Z'),
    })
  );
  assert.equal(beforePoll.tickets.find((t) => t.issue === 207)?.gate, 6);

  // 2. Steady state after prs cache refreshes and closed PR #270 is gone from open PRs:
  const afterPoll = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs,
      prs: [],
      prsUpdatedAt: Date.parse('2026-11-07T15:00:25Z'),
      issues: { 207: { number: 207, title: 'Issue 207', state: 'CLOSED', labels: [] } },
    })
  );
  assert.equal(afterPoll.tickets.find((t) => t.issue === 207)?.gate, 6);
});

test('multi-PR BOUNCE PR #254 message does NOT bounce open Ready PR #270 (#207) back to Gate 4', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs: [
        {
          seq: 283,
          time: '2026-11-07 14:16:51',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#207] TAKEOVER PR #270 (Closes #207).',
        },
        {
          seq: 305,
          time: '2026-11-07 14:35:00',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator BOUNCE PR #254 head=aaa111 reason=CONFLICTING_WITH_MAIN. Also resolved verified bot thread on PR #270 (#207); PR #270 is [WAITING_HUMAN_REVIEW].',
        },
      ],
      prs: [
        {
          number: 270,
          title: 'feat: #207',
          head_branch: 'feat/207-stuck',
          head_oid: '547f126',
          is_draft: false,
          closing_issues: [207],
          pending_checks: [],
          failing_checks: [],
          adv_lgtm_on_head: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:40:00Z'),
    })
  );

  const t207 = snap.tickets.find((t) => t.issue === 207);
  assert.equal(t207?.gate, 5, 'cross-PR BOUNCE PR #254 must not pull #207 into Gate 4');
  assert.equal(
    t207?.loopGuard?.bounceCycles,
    0,
    'cross-PR BOUNCE must not increment #207 bounceCycles'
  );
});

test('multi-PR TAKEOVER PR #270 message does NOT clear active bounce on sibling PR #272 (#209)', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs: [
        {
          seq: 290,
          time: '2026-11-07 14:20:00',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator [#209] BOUNCE PR #272 head=bbb222 reason=CONFLICTING_WITH_MAIN.',
        },
        {
          seq: 295,
          time: '2026-11-07 14:25:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#207] TAKEOVER PR #270 (#207). Keeping PR #272 (#209) in Gate 4 until dev-209 resolves conflicts.',
        },
      ],
      prs: [
        {
          number: 272,
          title: 'feat: #209',
          head_branch: 'feat/209-item',
          head_oid: 'bbb222',
          is_draft: false,
          closing_issues: [209],
          pending_checks: [],
          failing_checks: [],
          merge_state_status: 'DIRTY',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:26:00Z'),
    })
  );

  const t209 = snap.tickets.find((t) => t.issue === 209);
  assert.equal(t209?.gate, 4, 'sibling TAKEOVER PR #270 must not clear #209 active bounce');
});

test('unlinked ticket [#210] mentioning TAKEOVER PR #270 (#207) does NOT steal PR #270 onto #210', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      members: {
        'dev-210': { conversation_id: '33333333-3333-3333-3333-333333333333', killed: false },
      },
      boardMsgs: [
        {
          seq: 300,
          time: '2026-11-07 14:30:00',
          agent: 'coordinator',
          kind: 'post',
          text: '[#210] @dev-210 Hold opening your PR until TAKEOVER PR #270 (#207) merges.',
        },
      ],
      prs: [
        {
          number: 270,
          title: 'feat: #207',
          head_branch: 'feat/207-stuck',
          head_oid: '547f126',
          is_draft: false,
          closing_issues: [207],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T14:31:00Z'),
    })
  );

  const t210 = snap.tickets.find((t) => t.issue === 210);
  assert.equal(t210?.gate, 1, '#210 has only started Gate 1 and must not inherit PR #270');
  assert.equal(t210?.pr, null, '#210 must not link to PR #270');
});

test('typed transitions.jsonl records and GitHub post-bounce ground truth drive gates without board prose', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const snap = buildFullState(
    {},
    makeBaseFixture({
      boardMsgs: [],
      transitions: [
        { seq: 1, ts: '2026-11-07T15:00:00Z', issue: 240, pr: 280, event: 'TAKEOVER' },
        {
          seq: 2,
          ts: '2026-11-07T15:10:00Z',
          issue: 240,
          pr: 280,
          event: 'BOUNCE',
          reason: 'Conflict with main',
        },
        { seq: 3, ts: '2026-11-07T15:11:00Z', issue: 241, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 4, ts: '2026-11-07T15:12:00Z', issue: 241, event: 'RED_TESTS_READY', agent: 'dev-241' },
        { seq: 5, ts: '2026-11-07T15:13:00Z', issue: 241, event: 'TESTS_CHANGES_NEEDED', agent: 'test-rev-241' },
        { seq: 6, ts: '2026-11-07T15:14:00Z', issue: 241, event: 'TESTS_APPROVED', agent: 'test-rev-241' },
      ],
      prs: [
        {
          number: 280,
          title: 'feat: #240',
          head_branch: 'feat/240-typed',
          head_oid: 'ccc333',
          is_draft: false,
          closing_issues: [240],
          pending_checks: [],
          failing_checks: [],
          adv_lgtm_on_head: true,
          needs_adv_rereview: false,
          merge_state_status: 'CLEAN',
          latest_signal_utc: '2026-11-07T15:20:00Z',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-07T15:21:00Z'),
    })
  );

  const t240 = snap.tickets.find((t) => t.issue === 240);
  assert.equal(
    t240?.gate,
    5,
    'fresh post-bounce GitHub push + clean adv LGTM + CLEAN merge state resolves stale bounce'
  );
  assert.equal(t240?.loopGuard?.bounceCycles, 1);

  const t241 = snap.tickets.find((t) => t.issue === 241);
  assert.equal(t241?.gate, 3, 'pure transitions.jsonl records advance #241 through Gates 1->2->3 without board prose');
  assert.equal(t241?.loopGuard?.testChangesRounds, 1);
});

test('buildUpNextQueue shapes Gate 0 dispatchable_ready, soft_ready, locked-file warnings, and dispatch actions', async () => {
  const { buildUpNextQueue, buildFullState, executeOperatorAction } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  assert.equal(typeof buildUpNextQueue, 'function', 'Expected buildUpNextQueue export');

  const backlogFixture = {
    in_flight_files: {
      'src/router/config.py': [501],
      'src/auth/middleware.py': [501, 502],
      'src/ledger/store.py': [503],
    },
    dispatchable_ready: [
      {
        number: 207,
        title: 'Already active on board (must be filtered from Gate 0 Up Next)',
        labels: ['area:routing'],
        parent: 100,
        open_blockers: [],
        mentioned_locked_files: [],
        blocker_open_prs: [],
      },
      {
        number: 310,
        title: 'Add currency code leaf validator',
        labels: ['area:billing', 'p1'],
        parent: 100,
        open_blockers: [],
        mentioned_locked_files: [],
        blocker_open_prs: [],
      },
      {
        number: 311,
        title: 'Propagate trace header in router config',
        labels: ['area:routing'],
        parent: null,
        open_blockers: [],
        mentioned_locked_files: [{ path: 'src/router/config.py', prs: [501] }],
        blocker_open_prs: [],
      },
    ],
    soft_ready: [
      {
        number: 312,
        title: 'Add audit hook after auth middleware lands',
        labels: ['area:auth'],
        parent: 101,
        open_blockers: [201],
        mentioned_locked_files: [{ path: 'src/auth/middleware.py', prs: [501, 502] }],
        blocker_open_prs: [501],
      },
    ],
  };

  const snap = buildFullState(
    {},
    {
      ...makeBaseFixture({
        members: {
          'dev-207': { conversation_id: '11111111-1111-1111-1111-111111111111', killed: false },
        },
        transitions: [{ seq: 1, ts: '2026-11-07T16:00:00Z', issue: 207, event: 'PLAN_APPROVED' }],
      }),
      backlog: backlogFixture,
      webBaseUrl: 'https://github.com/acme-cloud/payment-router',
    }
  );

  assert.ok(snap.upNext, 'Expected snap.upNext');
  assert.equal(snap.upNext.readyCount, 2, 'Active ticket #207 excluded; #310 and #311 counted');
  assert.equal(snap.upNext.softReadyCount, 1);
  assert.equal(snap.upNext.lockedFilesCount, 3);
  assert.deepEqual(snap.upNext.disjointReadyIds, [310]);

  const item310 = snap.upNext.items.find((x) => x.issue === 310);
  const item311 = snap.upNext.items.find((x) => x.issue === 311);
  const item312 = snap.upNext.items.find((x) => x.issue === 312);
  assert.equal(item310?.statusKind, 'disjoint');
  assert.equal(item310?.issueUrl, 'https://github.com/acme-cloud/payment-router/issues/310');
  assert.equal(item310?.epicUrl, 'https://github.com/acme-cloud/payment-router/issues/100');
  assert.equal(item311?.statusKind, 'warn_locked');
  assert.equal(item311?.mentionedLockedFiles[0].prs[0], 501);
  assert.equal(item312?.statusKind, 'soft_ready');
  assert.deepEqual(item312?.blockerOpenPrs, [501]);

  const sent = [];
  const resSingle = await executeOperatorAction(
    { action: 'dispatch_issue', swarmId: snap.swarm.id, issue: 310 },
    { snap: inTestProject(snap), sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
  );
  assert.equal(resSingle.ok, true);
  assert.match(sent[0].msg, /#310/);

  const resWave = await executeOperatorAction(
    { action: 'dispatch_wave', swarmId: snap.swarm.id, issues: [310] },
    { snap: inTestProject(snap), sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
  );
  assert.equal(resWave.ok, true);
  assert.match(sent[1].msg, /#310/);
});

test('Scorecard supports Last 20 window, devFamily x advFamily pairing matrix, reaped worker steps/429s, graduate_pitfall, and human escapes', async () => {
  const {
    LedgerStore,
    computeScorecard,
    readHumanEscapes,
    executeOperatorAction,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  assert.equal(typeof readHumanEscapes, 'function', 'Expected readHumanEscapes export');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-phase36-score-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const store = new LedgerStore({ ledgerPath });
    const baseMs = Date.parse('2026-11-01T00:00:00Z');

    // Record 25 tickets chronologically:
    // First 5 (old) had bounces + human escapes; most recent 20 are 100% clean first-pass!
    for (let i = 1; i <= 25; i += 1) {
      const isOld = i <= 5;
      const issue = 600 + i;
      const tStart = baseMs + i * 3600_000;
      store.recordSnapshot({
        repoSlug: 'acme-cloud/payment-router',
        nowMs: tStart,
        tickets: [
          {
            issue,
            title: `Ticket ${issue}`,
            epic: 'area:webhooks',
            gate: 4,
            fastTrack: false,
            bounceOrigins: isOld ? ['WEAK_TESTS'] : [],
            humanEscape: isOld,
            loopGuard: { testChangesRounds: 0, advTotalRounds: isOld ? 2 : 1, bounceCycles: isOld ? 1 : 0 },
            workers: [
              {
                kind: 'dev',
                name: `dev-${issue}`,
                model: isOld ? 'claude-sonnet-4-6' : 'gemini-2.5-pro',
                steps: 18,
                quotaError: isOld ? { kind: '429', message: 'RESOURCE_EXHAUSTED' } : null,
              },
              {
                kind: 'adv-rev',
                name: `adv-rev-${issue}`,
                model: isOld ? 'gemini-2.5-pro' : 'claude-opus-4-6',
                steps: 7,
              },
            ],
          },
        ],
      });

      // Reap workers before/at Gate 6 merge (workers array empty on final snapshot!)
      store.recordSnapshot({
        repoSlug: 'acme-cloud/payment-router',
        nowMs: tStart + 600_000,
        tickets: [
          {
            issue,
            title: `Ticket ${issue}`,
            epic: 'area:webhooks',
            gate: 6,
            fastTrack: false,
            bounceOrigins: isOld ? ['WEAK_TESTS'] : [],
            humanEscape: isOld,
            loopGuard: { testChangesRounds: 0, advTotalRounds: isOld ? 2 : 1, bounceCycles: isOld ? 1 : 0 },
            workers: [],
          },
        ],
      });
    }

    const runtimeDir = path.join(tmpDir, 'repo', '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const escapeEntry = {
      ts: '2026-11-07T12:00:00Z',
      repo_slug: 'acme-cloud/payment-router',
      pr: 701,
      issue: 601,
      title: 'Ticket 601',
      area: 'area:webhooks',
      dev_model: 'claude-sonnet-4-6',
      adv_model: 'gemini-2.5-pro',
      human_reviewers: ['alice'],
      adv_lgtm_oid: '111aaaa',
      merged_head_oid: '222bbbb',
      reviewer_comments: [
        { author: 'alice', path: 'src/webhook.py', line: 42, body: 'Check negative clock skew.' },
      ],
      fix_files: ['src/webhook.py'],
      distilled: false,
      classification: 'escape',
      rule: 'a person asked for a code change after the adversarial review passed',
      classifier: 1,
    };
    fs.writeFileSync(
      path.join(runtimeDir, 'human_escapes.jsonl'),
      `${JSON.stringify(escapeEntry)}\n`,
      'utf8'
    );

    const escapes = readHumanEscapes(path.join(tmpDir, 'repo'), 'acme-cloud/payment-router');
    assert.equal(escapes.length, 1);
    assert.equal(escapes[0].pr, 701);

    const reloaded = new LedgerStore({ ledgerPath });
    const records = reloaded.getTicketRecords({ repoSlug: 'acme-cloud/payment-router' });
    assert.equal(records.length, 25);
    // Worker steps and quota429Count survived reaping!
    const r601 = records.find((r) => r.issue === 601);
    assert.equal(r601.steps, 25);
    assert.equal(r601.quota429Count, 1);

    const scAll = computeScorecard(records, {
      repoSlug: 'acme-cloud/payment-router',
      window: 'all',
      humanEscapes: escapes,
    });
    assert.equal(scAll.window, 'all');
    assert.equal(scAll.totalTrackedAllTime, 25);
    assert.equal(scAll.kpis.trackedTickets, 25);
    assert.equal(scAll.kpis.cleanFirstPassPct, 80); // 20 of 25
    // One captured review is classified as an escape, out of 25 merged tickets. The flag
    // on five history rows no longer sets the rate.
    assert.equal(scAll.kpis.humanEscapeRatePct, 4);
    assert.equal(scAll.kpis.humanEscapes.escapes, 1);
    assert.equal(scAll.kpis.humanEscapes.mergedPrs, 25);
    assert.deepEqual(scAll.kpis.workerSteps, { median: 25, p90: 25, n: 25 });
    assert.equal(scAll.kpis.totalQuota429s, 5);
    assert.equal(scAll.humanEscapes.length, 1);

    // devFamily x advFamily pairing matrix
    const claudeToGemini = scAll.byModelPairing.find(
      (p) => p.devFamily === 'Claude' && p.advFamily === 'Gemini'
    );
    const geminiToClaude = scAll.byModelPairing.find(
      (p) => p.devFamily === 'Gemini' && p.advFamily === 'Claude'
    );
    assert.ok(claudeToGemini && claudeToGemini.tickets === 5 && claudeToGemini.cleanPassPct === 0);
    assert.ok(geminiToClaude && geminiToClaude.tickets === 20 && geminiToClaude.cleanPassPct === 100);

    // Rolling Last 20 window reflects the 100% clean recent run!
    const scLast20 = computeScorecard(records, {
      repoSlug: 'acme-cloud/payment-router',
      window: 'last20',
      humanEscapes: escapes,
    });
    assert.equal(scLast20.window, 'last20');
    assert.equal(scLast20.totalTrackedAllTime, 25);
    assert.equal(scLast20.kpis.trackedTickets, 20);
    assert.equal(scLast20.kpis.cleanFirstPassPct, 100);
    assert.equal(scLast20.kpis.humanEscapeRatePct, 0);

    // Operator actions: graduate_pitfall and distill_escape send structured @coordinator directives
    const sent = [];
    const snapStub = {
      swarm: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', mode: 'swarm' },
      repo: { repoRoot: path.join(tmpDir, 'repo'), repoSlug: 'acme-cloud/payment-router' },
      tickets: [],
    };
    const gradRes = await executeOperatorAction(
      {
        action: 'graduate_pitfall',
        swarmId: snapStub.swarm.id,
        area: 'area:webhooks',
        origin: 'WEAK_TESTS',
        issues: [601, 602],
      },
      { snap: snapStub, sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
    );
    assert.equal(gradRes.ok, true);
    assert.match(sent[0].msg, /verify-gate|deterministic|lint|hygiene/i);
    assert.match(sent[0].msg, /area:webhooks/);

    const distillRes = await executeOperatorAction(
      {
        action: 'distill_escape',
        swarmId: snapStub.swarm.id,
        pr: 701,
        issue: 601,
        area: 'area:webhooks',
        summary: 'Check negative clock skew.',
      },
      { snap: snapStub, sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
    );
    assert.equal(distillRes.ok, true);
    assert.match(sent[1].msg, /--mark-distilled 701/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local config overrides and custom backlog URLs work in buildUpNextQueue and buildFullState', async () => {
  const { buildUpNextQueue, buildFullState } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-localcfg-'));
  try {
    const repoDir = path.join(tmpDir, 'repo');
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const runtimeDir = path.join(coordDir, 'runtime');
    const ticketsDir = path.join(coordDir, 'tickets');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(ticketsDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/spec-app.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify({
        gh_cli: 'gh',
        settle_seconds: 300,
        bot_logins: ['custom-ci[bot]'],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.local.json'),
      JSON.stringify({
        gh_cli: 'enterprise-gh',
        settle_seconds: 0,
        dry_run: true,
        bot_logins: ['local-audit[bot]'],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(ticketsDir, '01-local-spec.md'),
      '# 01: Implement spec slice\n\n**Status:** ready-for-agent\n\n- [ ] AC1\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(runtimeDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-09T03:00:00Z', author: 'coordinator', issue: 1, message: '[#1] Ready' })}\n`,
      'utf8'
    );

    const upNext = buildUpNextQueue(
      {
        backlog_source: 'command',
        board_warning: 'missing read:project scope',
        dispatchable_ready: [
          {
            number: 101,
            title: 'External tracker slice',
            url: 'https://tracker.example.com/browse/ENG-101',
            labels: ['area:core'],
            open_blockers: [],
            blocker_open_prs: [],
            mentioned_locked_files: [],
          },
        ],
        soft_ready: [],
        in_flight_files: {},
      },
      [],
      'https://github.com/acme-org/spec-app'
    );
    assert.equal(upNext.backlogSource, 'command');
    assert.equal(upNext.boardWarning, 'missing read:project scope');
    assert.equal(upNext.items[0].issueUrl, 'https://tracker.example.com/browse/ENG-101');

    const state = buildFullState({ explicitRepoDir: repoDir });
    assert.equal(state.repo.ghCli, 'enterprise-gh');
    assert.equal(state.repo.settleSeconds, 0);
    assert.equal(state.repo.dryRun, true);
    assert.equal(state.repo.backlogSource, 'local');
    assert.deepEqual(state.repo.botLogins, [
      'custom-ci[bot]',
      'dependabot[bot]',
      'local-audit[bot]',
      'renovate[bot]',
    ]);

    // S1 + S2: In-flight ticket honors tracker URL and settle_seconds: 0
    const snap = buildFullState(
      { explicitRepoDir: repoDir },
      {
        swarm: {
          id: 'local-spec-app',
          isLocalBoard: true,
          appData: '',
          repoRoot: repoDir,
          boardPath: path.join(runtimeDir, 'board.jsonl'),
          title: 'Local Board · acme-org/spec-app',
          members: {},
        },
        boardMsgs: [
          {
            seq: 1,
            time: '2026-11-09 03:00:00',
            agent: 'coordinator',
            issue: 1,
            kind: 'post',
            text: '[#1] TAKEOVER PR #11',
          },
        ],
        prs: [
          {
            number: 11,
            title: 'feat: implement spec slice (#1)',
            url: 'https://github.com/acme-org/spec-app/pull/11',
            is_draft: false,
            head_branch: 'feat/1-spec',
            head_oid: 'abc123456789',
            linked_issues: [1],
            passing_checks_count: 3,
            pending_checks: [],
            failing_checks: [],
            latest_signal_utc: new Date().toISOString(),
            adv_lgtm_on_head: true,
            next_action: 'DRY_RUN_HOLD',
          },
        ],
        backlog: {
          backlog_source: 'command',
          in_flight_pr: [
            {
              number: 1,
              title: 'External tracker slice #1',
              url: 'https://tracker.example.com/browse/ENG-1',
              labels: ['area:core'],
            },
          ],
        },
      }
    );
    assert.equal(snap.tickets.length, 1);
    assert.equal(snap.tickets[0].issueUrl, 'https://tracker.example.com/browse/ENG-1');
    assert.equal(snap.tickets[0].pr.settleRemaining, 0);
    assert.equal(snap.tickets[0].pr.ciSettled5m, true);

    // S3: auto backlog_source prefers backlog_command before tickets_dir and resolves absolute tickets_dir
    const extTicketsDir = path.join(tmpDir, 'external-tickets');
    fs.mkdirSync(extTicketsDir, { recursive: true });
    fs.writeFileSync(path.join(extTicketsDir, '09-abs.md'), '# 09: Abs ticket\n', 'utf8');
    const cmdRepoDir = path.join(tmpDir, 'cmd-repo');
    fs.mkdirSync(path.join(cmdRepoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cmdRepoDir, '.agents', 'coordinator'), { recursive: true });
    fs.writeFileSync(
      path.join(cmdRepoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/cmd-app.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(cmdRepoDir, '.agents', 'coordinator', 'coordinator.json'),
      JSON.stringify({
        backlog_source: 'auto',
        backlog_command: 'echo []',
        tickets_dir: extTicketsDir,
      }),
      'utf8'
    );
    const cmdState = buildFullState({ explicitRepoDir: cmdRepoDir });
    assert.equal(cmdState.repo.backlogSource, 'command');

    const absRepoDir = path.join(tmpDir, 'abs-repo');
    fs.mkdirSync(path.join(absRepoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(absRepoDir, '.agents', 'coordinator'), { recursive: true });
    fs.writeFileSync(
      path.join(absRepoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/abs-app.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(absRepoDir, '.agents', 'coordinator', 'coordinator.json'),
      JSON.stringify({ backlog_source: 'auto', tickets_dir: extTicketsDir }),
      'utf8'
    );
    const absState = buildFullState({ explicitRepoDir: absRepoDir });
    assert.equal(absState.repo.backlogSource, 'local');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildBoardHtml inlines styles.css and app.js without bare subresource fetches and preserves JS syntax', async () => {
  const vm = await import('node:vm');
  const { buildBoardHtml, resolveWorkspaceRepoDir } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const html = buildBoardHtml();
  assert.doesNotMatch(html, /<link[^>]+href=["']\/styles\.css["']/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']\/app\.js["']/i);
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /<style>[\s\S]*\.kanban-container[\s\S]*<\/style>/);

  // Verify Function-replacement preserved literal $1/$2 regex backreferences in app.js
  assert.match(html, /\/pull\/\$1/);
  assert.match(html, /X-Sidecar-Token/);
  assert.match(html, /onWorkspaceChange/);
  assert.match(html, /function safeHref\(/);
  assert.match(html, /DRY_RUN_HOLD/);

  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineScripts.length, 1, 'Expected exactly one inline application script block');
  assert.doesNotThrow(() => new vm.Script(inlineScripts[0][1]), 'Inlined app.js must compile cleanly');

  // Also ensure </script escaping works if injected
  const escapedHtml = buildBoardHtml({
    jsOverride: 'const marker = "</script><script>boom()";',
    cssOverride: 'body::after { content: "</style>"; }',
  });
  assert.doesNotMatch(escapedHtml, /<\/script><script>boom/);
  assert.doesNotMatch(escapedHtml, /content: "<\/style>"/);

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-wsuri-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.git'), { recursive: true });
    const uri = `file://${tmpRepo}`;
    assert.equal(resolveWorkspaceRepoDir(uri), fs.realpathSync(tmpRepo));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('groupQuotaPools maps GetAvailableModels catalog IDs over placeholder enums', async () => {
  const { groupQuotaPools } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const configs = [
    {
      label: 'Claude Sonnet 4.5 (High)',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M101' },
      quotaInfo: { remainingFraction: 0.84, resetTime: '2026-11-09T10:00:00Z' },
    },
    {
      label: 'Gemini 2.5 Pro (High)',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M201' },
      quotaInfo: { remainingFraction: 0.91, resetTime: '2026-11-09T10:00:00Z' },
    },
  ];
  const catalogModels = {
    'claude-sonnet-high': { model: 'MODEL_PLACEHOLDER_M101', disabled: false },
    'gemini-pro-high': { model: 'MODEL_PLACEHOLDER_M201', disabled: false },
    'disabled-alias': { model: 'MODEL_PLACEHOLDER_M101', disabled: true },
  };
  const { models } = groupQuotaPools(configs, catalogModels);
  const slugs = models.map((m) => m.slug);
  assert.ok(slugs.includes('claude-sonnet-high'), 'Expected catalog ID claude-sonnet-high');
  assert.ok(slugs.includes('gemini-pro-high'), 'Expected catalog ID gemini-pro-high');
  assert.ok(
    !slugs.some((s) => s.startsWith('MODEL_PLACEHOLDER_')),
    'Placeholder enum IDs should be replaced by catalog IDs'
  );
});

test('Gate 6 merged tickets auto-age after mergedRetentionHours while remaining in Scorecard ledger, and local members.json + set_cross_family action work', async () => {
  const { LedgerStore, buildFullState, computeScorecard, executeOperatorAction } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-aging-'));
  try {
    const repoDir = path.join(tmpDir, 'apple-container-mcp');
    const gitDir = path.join(repoDir, '.git');
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const runtimeDir = path.join(coordDir, 'runtime');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    fs.writeFileSync(
      path.join(gitDir, 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/apple-container-mcp.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify({ merged_retention_hours: 24, cross_family_review: true }),
      'utf8'
    );

    const nowMs = Date.now();
    const thirtyHoursAgoIso = new Date(nowMs - 30 * 3600_000).toISOString();
    const twoHoursAgoIso = new Date(nowMs - 2 * 3600_000).toISOString();

    // Local runtime/members.json populated by coord_cli.py register-worker / spawn-reviewer
    fs.writeFileSync(
      path.join(runtimeDir, 'members.json'),
      JSON.stringify({
        title: 'Local Board · acme-org/apple-container-mcp',
        members: {
          'dev-28': {
            conversation_id: '11111111-1111-1111-1111-111111111111',
            role: 'dev',
            model: 'gemini-pro-high',
            killed: true,
          },
          'adv-rev-28': {
            conversation_id: '22222222-2222-2222-2222-222222222222',
            role: 'adv-rev',
            model: 'claude-sonnet-high',
            killed: true,
          },
          'dev-29': {
            conversation_id: '33333333-3333-3333-3333-333333333333',
            role: 'dev',
            model: 'gemini-pro-high',
            killed: true,
          },
          'adv-rev-29': {
            conversation_id: '44444444-4444-4444-4444-444444444444',
            role: 'adv-rev',
            model: 'claude-sonnet-high',
            killed: true,
          },
        },
      }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(runtimeDir, 'transitions.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          ts: thirtyHoursAgoIso,
          issue: 28,
          pr: 32,
          event: 'MERGED',
          head_oid: 'aaaa111',
          agent: 'pr-mgr',
          reason: 'Merged PR #32',
        }),
        JSON.stringify({
          seq: 2,
          ts: twoHoursAgoIso,
          issue: 29,
          pr: 33,
          event: 'MERGED',
          head_oid: 'bbbb222',
          agent: 'pr-mgr',
          reason: 'Merged PR #33',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const customLedger = new LedgerStore({ ledgerPath });

    const state = buildFullState(
      { explicitRepoDir: repoDir },
      null,
      { ledgerStore: customLedger, nowMs }
    );

    assert.equal(state.repo.crossFamilyReview, true);
    assert.equal(state.repo.mergedRetentionHours, 24);
    assert.equal(state.swarm.expiredMergedCount, 1, 'Expected #28 (30h old) aged off Pipeline');
    assert.deepEqual(
      state.tickets.map((t) => t.issue),
      [29],
      'Expected only #29 (2h old) to remain on Pipeline board'
    );
    assert.equal(state.tickets[0].gate, 6);
    assert.ok(state.tickets[0].mergedAtMs > 0);
    assert.equal(
      state.tickets[0].workers.length,
      2,
      'Expected local runtime/members.json workers attached to #29'
    );

    // Both #28 (aged off Pipeline) and #29 must be recorded in Scorecard ledger with Gemini x Claude pairing!
    const scorecard = computeScorecard(
      customLedger.getTicketRecords({ repoSlug: 'acme-org/apple-container-mcp' }),
      state.repo
    );
    assert.equal(scorecard.kpis.mergedTickets, 2, 'Scorecard must retain aged-out merged tickets');
    const pairing = (scorecard.byModelPairing || []).find(
      (p) => p.devFamily === 'Gemini' && p.advFamily === 'Claude'
    );
    assert.ok(
      pairing && pairing.tickets === 2,
      'Expected Gemini × Claude pairing recorded from members.json'
    );

    // Verify compact collapsible quota bar & Cross-Model toggle in frontend bundle
    const appJs = readBoardUiSource();
    assert.match(appJs, /function renderTelemetryStrip\(/);
    assert.match(appJs, /data-toggle-quota="1"/);
    assert.match(appJs, /action:\s*'set_cross_family'/);
    assert.match(appJs, /data-toggle-merged-all="1"/);

    // Operator toggles Cross-Model OFF -> persists to coordinator.local.json
    const toggleRes = await executeOperatorAction(
      {
        action: 'set_cross_family',
        enabled: false,
        workspaceUri: `file://${repoDir}`,
      },
      { snap: state }
    );
    assert.equal(toggleRes.ok, true);
    const localCfg = JSON.parse(
      fs.readFileSync(path.join(coordDir, 'coordinator.local.json'), 'utf8')
    );
    assert.equal(localCfg.cross_family_review, false);

    const afterToggle = buildFullState(
      { explicitRepoDir: repoDir },
      null,
      { ledgerStore: customLedger, nowMs }
    );
    assert.equal(afterToggle.repo.crossFamilyReview, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('aged-out merged tickets (>24h) do not reappear in Gate 0 Up Next when backlog source is still open', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const nowMs = Date.UTC(2026, 10, 9, 16, 0, 0);
  const thirtyHoursAgoIso = new Date(nowMs - 30 * 3600_000).toISOString();

  const fixture = {
    nowMs,
    swarm: {
      id: 'local-widget-api',
      isLocalBoard: true,
      title: 'Local Board · acme-org/widget-api',
      members: {},
    },
    repo: {
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
    },
    transitions: [
      {
        seq: 1,
        ts: thirtyHoursAgoIso,
        issue: 41,
        pr: 105,
        event: 'MERGED',
        head_oid: 'abc1234',
        agent: 'pr-mgr',
      },
    ],
    prs: [],
    prsUpdatedAt: nowMs,
    backlog: {
      backlog_source: 'command',
      dispatchable_ready: [
        {
          number: 41,
          title: 'Ticket #41 merged >24h ago but external tracker still open',
          labels: ['area:api'],
          url: 'https://jira.example.com/browse/WGT-41',
        },
        {
          number: 42,
          title: 'Ticket #42 genuinely unstarted',
          labels: ['area:api'],
          url: 'https://jira.example.com/browse/WGT-42',
        },
      ],
      soft_ready: [],
      in_flight_files: {},
    },
  };

  const state = buildFullState({}, fixture, { nowMs });
  assert.equal(state.swarm.expiredMergedCount, 1);
  assert.deepEqual(
    state.tickets.map((t) => t.issue),
    [],
    'Aged-out merged ticket #41 must be removed from active Kanban columns'
  );
  assert.deepEqual(
    state.upNext.items.map((it) => it.issue),
    [42],
    'Aged-out merged ticket #41 must not re-enter Gate 0 Up Next'
  );
});

test('Gate 6 cards reached via closedIssueApplies fall back to closedAt or latest signal timestamp so retention aging applies', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const nowMs = Date.UTC(2026, 10, 9, 16, 0, 0);
  const thirtyTwoHoursAgoIso = new Date(nowMs - 32 * 3600_000).toISOString();
  const twentyEightHoursAgoIso = new Date(nowMs - 28 * 3600_000).toISOString();
  const threeHoursAgoIso = new Date(nowMs - 3 * 3600_000).toISOString();

  const fixture = {
    nowMs,
    swarm: {
      id: 'local-widget-api',
      isLocalBoard: true,
      title: 'Local Board · acme-org/widget-api',
      members: {},
    },
    repo: {
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
    },
    transitions: [
      {
        seq: 1,
        ts: thirtyTwoHoursAgoIso,
        issue: 51,
        pr: 151,
        event: 'DRAFT_PR_OPEN',
        head_oid: '111aaaa',
        agent: 'dev-51',
      },
      {
        seq: 2,
        ts: thirtyTwoHoursAgoIso,
        issue: 52,
        pr: 152,
        event: 'DRAFT_PR_OPEN',
        head_oid: '222bbbb',
        agent: 'dev-52',
      },
      {
        seq: 3,
        ts: threeHoursAgoIso,
        issue: 53,
        pr: 153,
        event: 'DRAFT_PR_OPEN',
        head_oid: '333cccc',
        agent: 'dev-53',
      },
    ],
    issues: {
      51: { number: 51, title: 'Closed without MERGED event or closedAt', state: 'CLOSED', labels: [] },
      52: {
        number: 52,
        title: 'Closed without MERGED event but with closedAt',
        state: 'CLOSED',
        closedAt: twentyEightHoursAgoIso,
        labels: [],
      },
      53: { number: 53, title: 'Recently closed 3h ago', state: 'CLOSED', labels: [] },
    },
    prs: [],
    prsUpdatedAt: nowMs,
  };

  const state = buildFullState({}, fixture, { nowMs });
  assert.equal(state.swarm.expiredMergedCount, 2, 'Expected #51 and #52 (>24h old) to age off');
  assert.deepEqual(
    state.tickets.map((t) => t.issue),
    [53],
    'Expected only recently closed #53 to remain visible in Gate 6'
  );
  assert.equal(state.tickets[0].gate, 6);
  assert.equal(state.tickets[0].mergedAtMs, Date.parse(threeHoursAgoIso));
});

test('archive.jsonl preserves expiredMergedCount and LedgerStore scorecard records after CLI compaction', async () => {
  const { LedgerStore, buildFullState, computeScorecard } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-archive-'));
  try {
    const repoDir = path.join(tmpDir, 'payment-router');
    const gitDir = path.join(repoDir, '.git');
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const runtimeDir = path.join(coordDir, 'runtime');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    fs.writeFileSync(
      path.join(gitDir, 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/payment-router.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify({ merged_retention_hours: 24 }),
      'utf8'
    );

    const nowMs = Date.now();
    const thirtySixHoursAgoIso = new Date(nowMs - 36 * 3600_000).toISOString();
    const thirtyFiveHoursAgoIso = new Date(nowMs - 35 * 3600_000).toISOString();
    const oneHourAgoIso = new Date(nowMs - 1 * 3600_000).toISOString();

    // Simulate post-compaction state: #61 moved completely into archive.jsonl; #62 remains in transitions.jsonl
    fs.writeFileSync(
      path.join(runtimeDir, 'archive.jsonl'),
      [
        JSON.stringify({
          archive_kind: 'transition',
          archived_at: new Date(nowMs - 5 * 3600_000).toISOString(),
          seq: 1,
          ts: thirtySixHoursAgoIso,
          issue: 61,
          pr: 201,
          event: 'ADV_CHANGES_NEEDED',
          origin: 'WEAK_TESTS',
          head_oid: '111aaaa',
          agent: 'adv-rev-61',
        }),
        JSON.stringify({
          archive_kind: 'transition',
          archived_at: new Date(nowMs - 5 * 3600_000).toISOString(),
          seq: 2,
          ts: thirtyFiveHoursAgoIso,
          issue: 61,
          pr: 201,
          event: 'MERGED',
          head_oid: '222bbbb',
          agent: 'pr-mgr',
        }),
        JSON.stringify({
          archive_kind: 'board',
          archived_at: new Date(nowMs - 5 * 3600_000).toISOString(),
          seq: 1,
          time: thirtyFiveHoursAgoIso,
          agent: 'pr-mgr',
          issue: 61,
          event: 'MERGED',
          text: '[#61] MERGED PR #201',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(runtimeDir, 'transitions.jsonl'),
      JSON.stringify({
        seq: 3,
        ts: oneHourAgoIso,
        issue: 62,
        pr: 202,
        event: 'MERGED',
        head_oid: '333cccc',
        agent: 'pr-mgr',
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '', 'utf8');

    // Fresh LedgerStore simulating sidecar started after CLI compaction already ran
    const freshLedger = new LedgerStore({ ledgerPath: path.join(tmpDir, 'ledger.jsonl') });

    const state = buildFullState(
      { explicitRepoDir: repoDir },
      null,
      { ledgerStore: freshLedger, nowMs }
    );

    assert.equal(
      state.swarm.expiredMergedCount,
      1,
      'Archived merged ticket #61 must still increment expiredMergedCount ("1 aged >24h")'
    );
    assert.deepEqual(
      state.tickets.map((t) => t.issue),
      [62],
      'Only active recent ticket #62 should show on the Kanban board'
    );

    const scorecard = computeScorecard(
      freshLedger.getTicketRecords({ repoSlug: 'acme-org/payment-router' }),
      { repoSlug: 'acme-org/payment-router' }
    );
    assert.equal(
      scorecard.kpis.mergedTickets,
      2,
      'Scorecard must include compacted ticket #61 from archive.jsonl alongside #62'
    );
    const weakTestsOrigin = (scorecard.bounceOrigins || []).find((o) => o.origin === 'WEAK_TESTS');
    assert.equal(weakTestsOrigin?.count, 1, 'Archived ORIGIN: WEAK_TESTS must carry into Scorecard');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('comma-separated MERGED PR list moves open Part-of umbrella issue to Gate 6, attaches phase-suffixed workers, and tracks latest sub-PR', async () => {
  const { buildFullState, extractMergedPrNumbers } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  assert.equal(typeof extractMergedPrNumbers, 'function', 'Expected extractMergedPrNumbers export');
  assert.deepEqual(
    extractMergedPrNumbers('@coordinator MERGED PR #101 (#10), PR #102 (#20 p2), PR #103 (#20 p3).'),
    [101, 102, 103]
  );
  assert.deepEqual(
    extractMergedPrNumbers('MERGED PRs #101, #102, and PR #103 (#20 p3)'),
    [101, 102, 103]
  );

  const nowMs = Date.parse('2026-11-09T15:00:00Z');
  const snap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: 'local-widget-ui',
        isLocalBoard: true,
        title: 'Local Board · acme-org/widget-ui',
        members: {
          'dev-20-p2': {
            conversation_id: '11111111-1111-1111-1111-111111111111',
            role: 'dev',
            model: 'gemini-pro-high',
            killed: true,
          },
          'dev-20-p3': {
            conversation_id: '22222222-2222-2222-2222-222222222222',
            role: 'dev',
            model: 'gemini-pro-high',
            killed: true,
          },
          'adv-rerev-20-p2': {
            conversation_id: '33333333-3333-3333-3333-333333333333',
            role: 'adv-rev',
            model: 'claude-sonnet-high',
            killed: true,
          },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-ui',
        webBaseUrl: 'https://github.com/acme-org/widget-ui',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      transitions: [
        {
          seq: 1,
          ts: '2026-11-09T14:00:00Z',
          issue: 20,
          pr: 102,
          event: 'TAKEOVER',
          agent: 'coordinator',
        },
        {
          seq: 2,
          ts: '2026-11-09T14:20:00Z',
          issue: 20,
          pr: 103,
          event: 'TAKEOVER',
          agent: 'coordinator',
        },
      ],
      boardMsgs: [
        {
          seq: 10,
          time: '2026-11-09 14:00:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#20] TAKEOVER PR #102 (Part of #20 p2).',
        },
        {
          seq: 11,
          time: '2026-11-09 14:20:00 UTC',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#20] TAKEOVER PR #103 (Part of #20 p3).',
        },
        {
          seq: 12,
          time: '2026-11-09 14:45:00 UTC',
          agent: 'pr-mgr',
          kind: 'post',
          text: '@coordinator MERGED PR #101 (#10), PR #102 (#20 p2), PR #103 (#20 p3).',
        },
      ],
      issues: {
        10: { number: 10, title: 'Leaf #10', state: 'CLOSED', labels: [] },
        20: { number: 20, title: 'Umbrella #20', state: 'OPEN', labels: ['area:ui'] },
      },
      prs: [],
      prsUpdatedAt: Date.parse('2026-11-09T14:50:00Z'),
    },
    { nowMs }
  );

  const t20 = snap.tickets.find((t) => t.issue === 20);
  assert.ok(t20, 'Expected umbrella issue #20 on board');
  assert.equal(
    t20.gate,
    6,
    'Comma-separated MERGED PR #102, PR #103 must move open Part-of #20 umbrella issue to Gate 6'
  );
  assert.equal(t20.mergedAtMs, Date.parse('2026-11-09T14:45:00Z'));

  const workerNames = t20.workers.map((w) => w.name).sort();
  assert.deepEqual(workerNames, ['adv-rerev-20-p2', 'dev-20-p2', 'dev-20-p3']);
  const advRerev = t20.workers.find((w) => w.name === 'adv-rerev-20-p2');
  assert.equal(advRerev?.kind, 'adv-rev', 'adv-rerev-* workers must normalize to kind=adv-rev');
});

test('comma-separated MERGED PR list stops at non-list tokens and leaves open PR #109 (#30) in Gate 5', async () => {
  const { buildFullState, extractMergedPrNumbers } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const batchMsg =
    '@coordinator MERGED PR #101 (#10), PR #102 (#20 p2), while PR #109 (#30) is still WAITING_HUMAN_REVIEW.';
  assert.deepEqual(extractMergedPrNumbers(batchMsg), [101, 102]);

  const nowMs = Date.parse('2026-11-09T15:00:00Z');
  const snap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: 'local-widget-ui',
        isLocalBoard: true,
        title: 'Local Board · acme-org/widget-ui',
        members: {},
      },
      repo: {
        repoSlug: 'acme-org/widget-ui',
        webBaseUrl: 'https://github.com/acme-org/widget-ui',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [
        {
          seq: 20,
          time: '2026-11-09 14:30:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#30] TAKEOVER PR #109 (Closes #30).',
        },
        {
          seq: 21,
          time: '2026-11-09 14:45:00',
          agent: 'pr-mgr',
          kind: 'post',
          text: batchMsg,
        },
      ],
      issues: {
        30: { number: 30, title: 'Open issue #30', state: 'OPEN', labels: [] },
      },
      prs: [
        {
          number: 109,
          title: 'feat: #30',
          head_branch: 'feat/30-item',
          head_oid: 'abc9876',
          is_draft: false,
          closing_issues: [30],
          pending_checks: [],
          failing_checks: [],
          adv_lgtm_on_head: true,
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
      prsUpdatedAt: Date.parse('2026-11-09T14:40:00Z'),
    },
    { nowMs }
  );

  const t30 = snap.tickets.find((t) => t.issue === 30);
  assert.equal(t30?.gate, 5, 'Trailing while PR #109 clause must never false-merge open PR #109');
});

test('summarizeTranscriptSteps and buildFullState surface ERROR_MESSAGE 503 capacity aborts, combine preceding tool errors, and clear on recovery', async () => {
  const { buildFullState, buildBoardHtml, summarizeTranscriptSteps } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  assert.equal(
    typeof summarizeTranscriptSteps,
    'function',
    'Expected summarizeTranscriptSteps export'
  );

  const nowMs = Date.parse('2026-11-09T20:00:10Z');
  const abortedSteps = [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-09T20:00:00Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'adv-rev-77', model: 'invalid-slug' } }],
    },
    {
      step_index: 11,
      type: 'TOOL_RESPONSE',
      status: 'ERROR',
      created_at: '2026-11-09T20:00:01Z',
      content:
        "Created At: 2026-11-09T20:00:01Z\nCompleted At: 2026-11-09T20:00:01Z\nEncountered error in step execution: Unknown model slug 'invalid-slug'",
    },
    {
      step_index: 12,
      type: 'ERROR_MESSAGE',
      status: 'ERROR',
      created_at: '2026-11-09T20:00:03Z',
      error: 'API error (attempt 3): UNAVAILABLE (code 503): No capacity available for model auto on the server',
    },
  ];

  const trErr = summarizeTranscriptSteps(abortedSteps, nowMs);
  assert.equal(trErr.runState, 'error', 'Unrecovered ERROR_MESSAGE must set runState=error immediately');
  assert.equal(trErr.quotaError, true, '503 UNAVAILABLE / No capacity available must set quotaError=true');
  assert.match(trErr.errorReason, /UNAVAILABLE \(code 503\): No capacity available/);
  assert.match(trErr.errorReason, /\(after tool error: Unknown model slug 'invalid-slug'\)/);
  assert.doesNotMatch(trErr.errorReason, /Created At:|Encountered error in step execution:/);
  assert.match(trErr.lastActivity, /^⚠ /);
  assert.ok(trErr.tail.some((t) => t.tool === 'error' && t.text.includes("Unknown model slug 'invalid-slug'")));
  assert.ok(trErr.tail.some((t) => t.tool === 'api-error' && t.text.includes('UNAVAILABLE (code 503)')));

  // Surface on Coordinator daemon, activeWorker selection, and top runtime_error escalation banner
  const workerErr = summarizeTranscriptSteps(
    [
      {
        step_index: 4,
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        created_at: '2026-11-09T20:00:04Z',
        error: 'API error: UNAVAILABLE (code 503): No capacity available',
      },
    ],
    nowMs
  );

  const snap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: 'swarm-err-check-1234',
        isLocalBoard: false,
        title: 'Wave 5 · Error Visibility Check',
        members: {
          coordinator: {
            conversation_id: '99999999-9999-9999-9999-999999999999',
            role: 'coordinator',
            model: 'auto',
            killed: false,
            tr: trErr,
          },
          'dev-77-p1': {
            conversation_id: '77777777-7777-7777-7777-777777777771',
            role: 'dev',
            model: 'gemini-pro-high',
            killed: false,
            tr: summarizeTranscriptSteps(
              [{ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting on review' }],
              nowMs
            ),
          },
          'dev-77-p2': {
            conversation_id: '77777777-7777-7777-7777-777777777772',
            role: 'dev',
            model: 'claude-sonnet-high',
            killed: false,
            tr: workerErr,
          },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [],
      transitions: [],
      issues: { 77: { number: 77, title: 'Handle 503 capacity fallback', state: 'OPEN', labels: [] } },
      prs: [],
      prsUpdatedAt: nowMs,
    },
    { nowMs }
  );

  const coordDaemon = snap.daemons.find((d) => d.name === 'coordinator');
  assert.ok(coordDaemon, 'Expected coordinator in snap.daemons');
  assert.equal(coordDaemon.state, 'error');
  assert.equal(coordDaemon.quotaError, true);
  assert.match(coordDaemon.errorReason, /UNAVAILABLE \(code 503\)/);

  assert.ok(snap.escalation, 'Expected top-priority runtime_error escalation');
  assert.equal(snap.escalation.kind, 'runtime_error');
  assert.equal(snap.escalation.conversationId, '99999999-9999-9999-9999-999999999999');
  assert.match(snap.escalation.source, /^@coordinator/);
  assert.match(snap.escalation.text, /UNAVAILABLE \(code 503\)/);
  assert.match(snap.escalation.text, /Unknown model slug 'invalid-slug'/);

  const t77 = snap.tickets.find((t) => t.issue === 77);
  assert.equal(t77?.activeWorker?.name, 'dev-77-p2', 'activeWorker must prefer state=error worker first');
  assert.equal(t77?.activeWorker?.state, 'error');
  assert.match(t77?.activeWorker?.errorReason || '', /UNAVAILABLE \(code 503\)/);

  // Recovery once a newer USER_INPUT or PLANNER_RESPONSE arrives after ERROR_MESSAGE
  const afterWake = summarizeTranscriptSteps(
    [
      ...abortedSteps,
      { step_index: 13, type: 'USER_INPUT', status: 'DONE', content: 'Resume wave' },
    ],
    nowMs
  );
  assert.equal(afterWake.runState, 'working');
  assert.equal(afterWake.errorReason, '');
  assert.equal(afterWake.quotaError, false);

  const afterReply = summarizeTranscriptSteps(
    [
      ...abortedSteps,
      { step_index: 13, type: 'USER_INPUT', status: 'DONE', content: 'Resume wave' },
      { step_index: 14, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Resumed cleanly.' },
    ],
    nowMs
  );
  assert.equal(afterReply.runState, 'waiting');
  assert.equal(afterReply.errorReason, '');
  assert.equal(afterReply.quotaError, false);

  // Frontend bundle checks
  const appJs = readBoardUiSource();
  assert.match(appJs, /data-open-daemon-conv=/);
  assert.match(appJs, /AGENT HALTED ON ERROR/);
  assert.match(appJs, /Wake Coordinator/);
  const bundledHtml = buildBoardHtml();
  const scriptMatch = /<script>\n([\s\S]*?)\n<\/script>/.exec(bundledHtml);
  assert.ok(scriptMatch, 'Expected inlined classic IIFE script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test('multi-issue compound workers/PRs, 8-hex worktree hash stripping, reopened umbrella phases, and guarded worktree Gate 2/3 progress', async () => {
  const {
    buildFullState,
    classifyWorktreeProgress,
    extractIssuesFromPr,
    findWorktreeForIssue,
    parseWorkerNameIssues,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  assert.equal(typeof parseWorkerNameIssues, 'function', 'Expected parseWorkerNameIssues export');
  assert.equal(typeof extractIssuesFromPr, 'function', 'Expected extractIssuesFromPr export');
  assert.equal(typeof classifyWorktreeProgress, 'function', 'Expected classifyWorktreeProgress export');
  assert.equal(typeof findWorktreeForIssue, 'function', 'Expected findWorktreeForIssue export');

  // (a) Compound worker & multi-issue PR parsing. The second number is an issue only when
  // something other than the name shows that issue is in the pipeline.
  const has24 = (n) => n === 24;
  assert.deepEqual(parseWorkerNameIssues('dev-10-24', has24), { kind: 'dev', issues: [10, 24] });
  assert.deepEqual(parseWorkerNameIssues('dev-10-24'), { kind: 'dev', issues: [10] });
  assert.deepEqual(parseWorkerNameIssues('dev-20-p4'), { kind: 'dev', issues: [20] });
  assert.deepEqual(parseWorkerNameIssues('adv-rerev-10-24-p2', has24), {
    kind: 'adv-rev',
    issues: [10, 24],
  });
  assert.deepEqual(extractIssuesFromPr({ closing_issues: [10, 24] }), [10, 24]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'feat/10-24-shared-router' }, has24), [10, 24]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'feat/10-24-shared-router' }), [10]);
  assert.deepEqual(extractIssuesFromPr({ title: 'feat: unify router (#10, #24)' }), [10, 24]);

  // (b) All-digit 8-char hex worktree suffix must be stripped first and never create #21393007
  assert.deepEqual(parseWorkerNameIssues('swarm-dev-10-24-21393007', has24), {
    kind: 'dev',
    issues: [10, 24],
  });
  assert.deepEqual(parseWorkerNameIssues('dev-10-24-21393007', (n) => n === 24 || n === 21393007), {
    kind: 'dev',
    issues: [10, 24],
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-multi-'));
  try {
    const swarmId = 'swarm-multi-check-9988';
    const appDataDir = path.join(tmpDir, 'appdata');
    const swarmWtDir = path.join(appDataDir, 'worktrees', swarmId, 'swarm-dev-10-24-21393007');
    const coordWtDir = path.join(tmpDir, '.coord-worktrees', 'dev-30-20-ab12cd34');
    fs.mkdirSync(swarmWtDir, { recursive: true });
    fs.mkdirSync(coordWtDir, { recursive: true });

    const repoCache = {
      worktrees: {
        summary: {
          items: [
            {
              path: coordWtDir,
              branch: 'feat/30-20-phase2',
              is_main: false,
            },
          ],
        },
      },
    };
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 10, { appDataDirs: [appDataDir] }),
      swarmWtDir
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 24, { appDataDirs: [appDataDir], issueEvidence: has24 }),
      swarmWtDir
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 24, { appDataDirs: [appDataDir] }),
      null,
      'with no evidence for #24 the second number of swarm-dev-10-24 is a copy number'
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 21393007, { appDataDirs: [appDataDir] }),
      null,
      '8-hex worktree suffix 21393007 must never match as an issue number'
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 20, {
        appDataDirs: [appDataDir],
        issueEvidence: new Set([20]),
      }),
      coordWtDir
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 30, { appDataDirs: [appDataDir] }),
      coordWtDir
    );

    // Worktree diff classification helper checks
    assert.deepEqual(
      classifyWorktreeProgress([
        { relPath: '.agents/coordinator/runtime/board.jsonl', status: 'M' },
        { relPath: 'examples/demo.yaml', status: 'U' },
        { relPath: 'scenarios/scratch.yaml', status: 'U' },
      ]),
      { hasTestChanges: false, hasSourceChanges: false }
    );
    assert.deepEqual(
      classifyWorktreeProgress([{ relPath: 'tests/test_router.py', status: 'U' }]),
      { hasTestChanges: true, hasSourceChanges: false }
    );
    assert.deepEqual(
      classifyWorktreeProgress([{ relPath: 'src/engine.py', status: 'M' }]),
      { hasTestChanges: false, hasSourceChanges: true }
    );

    const nowMs = Date.parse('2026-11-09T18:00:00Z');
    const snap = buildFullState(
      {},
      {
        nowMs,
        appDataDirs: [appDataDir],
        worktrees: repoCache.worktrees.summary,
        worktreeFilesByPath: {
          [coordWtDir]: [{ relPath: 'src/engine.py', status: 'M' }],
        },
        worktreesByIssue: {
          40: {
            name: 'wt-40',
            changedFiles: [{ relPath: 'tests/test_router.py', status: 'U' }],
          },
          41: {
            name: 'wt-41',
            changedFiles: [
              { relPath: 'examples/demo.yaml', status: 'U' },
              { relPath: 'scenarios/sample.yaml', status: 'U' },
            ],
          },
        },
        swarm: {
          id: swarmId,
          isLocalBoard: false,
          title: 'Multi-Issue & Reopen Check',
          members: {
            'dev-10-24': {
              conversation_id: '11111111-1111-1111-1111-111111111110',
              role: 'dev',
              model: 'gemini-pro-high',
              killed: false,
              wake_mode: 'working',
            },
            'adv-rev-20-p1': {
              conversation_id: '22222222-2222-2222-2222-222222222220',
              role: 'adv-rev',
              model: 'claude-sonnet-high',
              killed: true,
            },
            'dev-30-20': {
              conversation_id: '33333333-3333-3333-3333-333333333330',
              role: 'dev',
              model: 'gemini-pro-high',
              killed: false,
              wake_mode: 'working',
            },
            'dev-40': {
              conversation_id: '44444444-4444-4444-4444-444444444440',
              role: 'dev',
              model: 'gemini-pro-high',
              killed: false,
              wake_mode: 'working',
            },
            'dev-41': {
              conversation_id: '44444444-4444-4444-4444-444444444441',
              role: 'dev',
              model: 'gemini-pro-high',
              killed: false,
              wake_mode: 'working',
            },
          },
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
        },
        transitions: [
          // Phase 1 on open umbrella #20: opened PR #101 and merged it
          {
            seq: 1,
            ts: '2026-11-09T15:00:00Z',
            issue: 20,
            pr: 101,
            event: 'DRAFT_PR_OPEN',
            agent: 'dev-20-p1',
          },
          {
            seq: 2,
            ts: '2026-11-09T15:40:00Z',
            issue: 20,
            pr: 101,
            event: 'MERGED',
            agent: 'pr-mgr',
          },
          // Phase 2 on open umbrella #20: explicit REOPENED + post-merge PLAN_APPROVED
          {
            seq: 3,
            ts: '2026-11-09T17:05:00Z',
            issue: 20,
            event: 'REOPENED',
            agent: 'coordinator',
          },
          {
            seq: 4,
            ts: '2026-11-09T17:10:00Z',
            issue: 20,
            event: 'PLAN_APPROVED',
            agent: 'coordinator',
          },
        ],
        boardMsgs: [
          {
            seq: 10,
            time: '2026-11-09 15:00:00 UTC',
            agent: 'dev-20-p1',
            kind: 'post',
            text: '[#20] DRAFT_PR_OPEN #101 (Part of #20 p1).',
          },
          {
            seq: 11,
            time: '2026-11-09 15:40:00 UTC',
            agent: 'pr-mgr',
            kind: 'post',
            text: '@coordinator [#20] MERGED PR #101 (#20 p1).',
          },
        ],
        issues: {
          10: { number: 10, title: 'Router contract #10', state: 'OPEN', labels: [] },
          20: { number: 20, title: 'Umbrella rollout #20', state: 'OPEN', labels: ['area:core'] },
          24: { number: 24, title: 'Router adapter #24', state: 'OPEN', labels: [] },
          30: { number: 30, title: 'Companion slice #30', state: 'OPEN', labels: [] },
          40: { number: 40, title: 'Red test slice #40', state: 'OPEN', labels: [] },
          41: { number: 41, title: 'Untracked noise slice #41', state: 'OPEN', labels: [] },
        },
        prs: [
          {
            number: 150,
            title: 'feat: implement router contract and adapter (#10, #24)',
            head_branch: 'feat/10-24-router',
            head_oid: 'abc1500',
            is_draft: true,
            closing_issues: [10, 24],
            pending_checks: [],
            failing_checks: [],
          },
        ],
        prsUpdatedAt: Date.parse('2026-11-09T17:55:00Z'),
      },
      { nowMs }
    );

    assert.equal(
      snap.tickets.some((t) => t.issue === 21393007),
      false,
      '8-hex worktree hash must never appear as a ticket'
    );

    // (a) Both #10 and #24 bind to compound worker dev-10-24, swarmWtDir, and multi-issue PR #150
    const t10 = snap.tickets.find((t) => t.issue === 10);
    const t24 = snap.tickets.find((t) => t.issue === 24);
    assert.ok(t10 && t24, 'Expected both #10 and #24 tickets from dev-10-24 / PR #150');
    assert.equal(t10.activeWorker?.name, 'dev-10-24');
    assert.equal(t24.activeWorker?.name, 'dev-10-24');
    assert.equal(t10.pr?.number, 150);
    assert.equal(t24.pr?.number, 150);
    assert.equal(t10.gate, 4);
    assert.equal(t24.gate, 4);
    assert.equal(t10.worktree?.path, swarmWtDir);
    assert.equal(t24.worktree?.path, swarmWtDir);

    // (c) Open umbrella #20 with killed adv-rev-20-p1 + merged PR #101 reopens cleanly into Gate 3
    //     when dev-30-20 starts with post-merge PLAN_APPROVED and modified source files
    const t20 = snap.tickets.find((t) => t.issue === 20);
    assert.ok(t20, 'Expected umbrella #20 on board');
    assert.equal(
      t20.gate,
      3,
      'Reopened umbrella #20 must advance to Gate 3 (neither stuck in Gate 6 nor pushed to Gate 4 by killed adv-rev-20-p1 / prior DRAFT_PR_OPEN #101)'
    );
    assert.equal(t20.pr, null, 'Reopened umbrella #20 must clear prior phase linked PR #101');
    assert.equal(t20.activeWorker?.name, 'dev-30-20');
    assert.equal(t20.subPhase, 'Implementing & running local gate');

    // (d) Test-only worktree advances #40 to Gate 2, while untracked examples/ noise keeps #41 in Gate 1
    const t40 = snap.tickets.find((t) => t.issue === 40);
    const t41 = snap.tickets.find((t) => t.issue === 41);
    assert.equal(t40?.gate, 2, 'Active dev worker with test-only worktree changes must advance to Gate 2');
    assert.equal(t41?.gate, 1, 'Untracked root/examples noise must leave active dev worker in Gate 1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Copy numbers in worker names (`adv-rev-129-1`) are not issue numbers
// ---------------------------------------------------------------------------

const COPY_REPO = {
  repoSlug: 'acme-org/widget-api',
  webBaseUrl: 'https://github.com/acme-org/widget-api',
  mergedRetentionHours: 24,
  settleSeconds: 300,
};

function copyMember(n, extra = {}) {
  const id = String(n).padStart(12, '0');
  return {
    conversation_id: `aaaaaaaa-0000-4000-8000-${id}`,
    role: 'worker',
    model: 'claude-sonnet-high',
    killed: false,
    wake_mode: 'waiting',
    ...extra,
  };
}

function copyFixture({
  members,
  transitions = [],
  boardMsgs = [],
  issues = {},
  prs = [],
  backlog,
  gateReceipts,
  nowMs,
}) {
  return {
    nowMs,
    swarm: { id: 'swarm-copy-numbers-0001', isLocalBoard: false, title: 'Copy numbers', members },
    repo: COPY_REPO,
    transitions,
    boardMsgs,
    issues,
    prs,
    prsUpdatedAt: nowMs,
    ...(backlog ? { backlog } : {}),
    ...(gateReceipts ? { gateReceipts } : {}),
  };
}

test('a later number in a worker name is a copy number unless evidence says it is an issue', async () => {
  const { parseWorkerNameIssues, extractIssuesFromPr } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  // No evidence for the second number: one issue each.
  for (const [name, kind, issue] of [
    ['adv-rev-129-1', 'adv-rev', 129],
    ['adv-rev-129-2', 'adv-rev', 129],
    ['adv-rev-130-1', 'adv-rev', 130],
    ['test-rev-7-1', 'test-rev', 7],
    ['swarm-adv-rev-129-1', 'adv-rev', 129],
    ['dev-10-24', 'dev', 10],
    ['dev-3-1', 'dev', 3],
  ]) {
    assert.deepEqual(parseWorkerNameIssues(name), { kind, issues: [issue] }, name);
    assert.deepEqual(parseWorkerNameIssues(name, () => false), { kind, issues: [issue] }, name);
  }
  // With evidence, as a function, a Set or a list: both issues.
  assert.deepEqual(parseWorkerNameIssues('dev-300-301', (n) => n === 301), { kind: 'dev', issues: [300, 301] });
  assert.deepEqual(parseWorkerNameIssues('adv-rev-402-403', new Set([403])), {
    kind: 'adv-rev',
    issues: [402, 403],
  });
  assert.deepEqual(parseWorkerNameIssues('dev-3-1', [1]), { kind: 'dev', issues: [3, 1] });
  // Each later number is judged on its own, and the first is always the issue.
  assert.deepEqual(parseWorkerNameIssues('dev-405-406-417', new Set([417])), {
    kind: 'dev',
    issues: [405, 417],
  });
  assert.deepEqual(parseWorkerNameIssues('dev-405-406-417', new Set([405, 406, 417])), {
    kind: 'dev',
    issues: [405, 406, 417],
  });
  // A pull request's branch name follows the same rule; what the pull request itself
  // says it closes needs no further evidence.
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'dev-129-1' }), [129]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'dev-300-301' }, new Set([301])), [300, 301]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'fix/129-1-retry' }), [129]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'dev-129-1', closing_issues: [129, 1] }), [129, 1]);
});

test('reported case: reviewer copies of a merged ticket make no card and no history row for an open epic', async () => {
  const { buildFullState, LedgerStore } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-copy-'));
  try {
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const store = new LedgerStore({ ledgerPath: path.join(tmpDir, 'board_ledger.jsonl') });
    const fixture = copyFixture({
      nowMs,
      members: {
        'adv-rev-129-1': copyMember(1, { role: 'adv-rev' }),
        'adv-rev-129-2': copyMember(2, { role: 'adv-rev' }),
        'test-rev-7-1': copyMember(3, { role: 'test-rev' }),
      },
      // Issue 129 merged three days ago and has aged off the board.
      transitions: [
        { seq: 1, ts: '2026-11-17T09:00:00Z', issue: 129, pr: 229, event: 'DRAFT_PR_OPEN', agent: 'dev-129' },
        { seq: 2, ts: '2026-11-17T09:30:00Z', issue: 129, pr: 229, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-129-1' },
        { seq: 3, ts: '2026-11-17T09:35:00Z', issue: 129, pr: 229, event: 'TAKEOVER', agent: 'coordinator' },
        { seq: 4, ts: '2026-11-17T10:00:00Z', issue: 129, pr: 229, event: 'MERGED', agent: 'pr-mgr' },
      ],
      issues: {
        1: { number: 1, title: 'Product spec', state: 'OPEN', labels: ['epic'] },
        2: { number: 2, title: 'Roadmap', state: 'OPEN', labels: [] },
        7: { number: 7, title: 'Parse the config file', state: 'OPEN', labels: [] },
        129: { number: 129, title: 'Retry transient errors', state: 'CLOSED', labels: [] },
      },
      backlog: { epics_and_trackers: [{ number: 1, title: 'Product spec', labels: ['epic'] }] },
    });
    const snap = buildFullState({}, fixture, { nowMs, ledgerStore: store });
    const shown = snap.tickets.map((t) => t.issue).sort((a, b) => a - b);
    assert.ok(!shown.includes(1), `the open epic #1 must have no card (cards: ${shown.join(', ')})`);
    assert.ok(!shown.includes(2), 'the copy number 2 must make no card for issue #2');
    assert.ok(shown.includes(7), 'issue #7 keeps its card: 7 is the first number of test-rev-7-1');
    assert.ok(!shown.includes(129), 'issue #129 merged three days ago and has aged off');
    const t7 = snap.tickets.find((t) => t.issue === 7);
    assert.ok(t7.workers.some((w) => w.name === 'test-rev-7-1'));

    // The board history holds no row for the epic or for the copy numbers.
    const rows = store.getTicketRecords({ repoSlug: COPY_REPO.repoSlug }).map((r) => r.issue);
    assert.ok(!rows.includes(1), `history rows: ${rows.join(', ')}`);
    assert.ok(!rows.includes(2));
    assert.ok(rows.includes(7));
    assert.ok(rows.includes(129), 'the merged ticket keeps its history row');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a real bundle shows every ticket from the moment it is dispatched: the brief names them', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const nowMs = Date.parse('2026-11-20T12:00:00Z');
  const issues = {
    300: { number: 300, title: 'Add the export endpoint', state: 'OPEN', labels: [] },
    301: { number: 301, title: 'Document the export endpoint', state: 'OPEN', labels: [] },
    402: { number: 402, title: 'Cache the catalog', state: 'OPEN', labels: [] },
    403: { number: 403, title: 'Expire the catalog cache', state: 'OPEN', labels: [] },
  };
  // At dispatch the only records are the workers and their briefs: no transition, no
  // pull request, no gate run.
  const snap = buildFullState(
    {},
    copyFixture({
      nowMs,
      members: {
        'dev-300-301': copyMember(1, { role: 'dev' }),
        'adv-rev-402-403': copyMember(2, { role: 'adv-rev' }),
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-20 11:50:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-300-301 Bundle: issues #300 and #301 on one branch and one pull request.',
        },
        {
          seq: 2,
          time: '2026-11-20 11:51:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@adv-rev-402-403 Review the bundle. Closes #402, #403.',
        },
      ],
      issues,
    }),
    { nowMs }
  );
  for (const [issue, worker] of [
    [300, 'dev-300-301'],
    [301, 'dev-300-301'],
    [402, 'adv-rev-402-403'],
    [403, 'adv-rev-402-403'],
  ]) {
    const t = snap.tickets.find((x) => x.issue === issue);
    assert.ok(t, `#${issue} must have a card from dispatch on`);
    assert.ok(t.workers.some((w) => w.name === worker), `#${issue} must carry ${worker}`);
  }

  // The same names with no brief and no other record: only the first number is an issue.
  const bare = buildFullState(
    {},
    copyFixture({
      nowMs,
      members: { 'dev-300-301': copyMember(1, { role: 'dev' }), 'dev-10-24': copyMember(4, { role: 'dev' }) },
      issues: { ...issues, 10: { number: 10, title: 'Ten', state: 'OPEN', labels: [] }, 24: { number: 24, title: 'Twenty-four', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  assert.deepEqual(
    bare.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [10, 300]
  );

  // A transition for the second ticket, or a pull request that closes it, is evidence too.
  const byRecord = buildFullState(
    {},
    copyFixture({
      nowMs,
      members: { 'dev-300-301': copyMember(1, { role: 'dev' }), 'dev-10-24': copyMember(4, { role: 'dev' }) },
      transitions: [{ seq: 1, ts: '2026-11-20T11:55:00Z', issue: 301, event: 'PLAN_APPROVED', agent: 'coordinator' }],
      prs: [
        {
          number: 150,
          title: 'feat: router contract',
          head_branch: 'feat/router',
          head_oid: 'abc1500',
          is_draft: true,
          closing_issues: [10, 24],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      issues: { ...issues, 10: { number: 10, title: 'Ten', state: 'OPEN', labels: [] }, 24: { number: 24, title: 'Twenty-four', state: 'OPEN', labels: [] } },
    }),
    { nowMs }
  );
  for (const issue of [10, 24, 300, 301]) {
    assert.ok(byRecord.tickets.some((t) => t.issue === issue), `#${issue} must have a card`);
  }
  assert.ok(byRecord.tickets.find((t) => t.issue === 301).workers.some((w) => w.name === 'dev-300-301'));
  assert.ok(byRecord.tickets.find((t) => t.issue === 24).workers.some((w) => w.name === 'dev-10-24'));
});

test('a worker name alone never makes a card for an epic, tracker or spec; its own records do', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const nowMs = Date.parse('2026-11-20T12:00:00Z');
  const issues = {
    1: { number: 1, title: 'Product spec', state: 'OPEN', labels: ['spec'] },
    5: { number: 5, title: 'Billing epic', state: 'OPEN', labels: ['epic'] },
    6: { number: 6, title: 'Tracking list', state: 'OPEN', labels: [] },
    129: { number: 129, title: 'Retry transient errors', state: 'OPEN', labels: [] },
  };
  const backlog = {
    epics_and_trackers: [
      { number: 5, title: 'Billing epic', labels: ['epic'] },
      { number: 6, title: 'Tracking list', labels: [] },
    ],
  };
  const members = {
    // Named for the epic first, and for the spec and the tracker second.
    'dev-5': copyMember(1, { role: 'dev' }),
    'adv-rev-129-1': copyMember(2, { role: 'adv-rev' }),
    'adv-rev-129-6': copyMember(3, { role: 'adv-rev' }),
  };
  // A local gate run on record for the spec and for the tracker is evidence that those
  // numbers are issues, so the names' second numbers count. They are still a spec and a
  // tracker: the name makes no card.
  const gateReceipts = [
    { ts: '2026-11-20T11:00:00Z', issue: 1, head_oid: 'aaa1111', passed: true },
    { ts: '2026-11-20T11:05:00Z', issue: 6, head_oid: 'bbb6666', passed: true },
  ];
  const nameOnly = buildFullState({}, copyFixture({ nowMs, members, gateReceipts, issues, backlog }), { nowMs });
  assert.deepEqual(
    nameOnly.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [129],
    'the epic #5, the tracker #6 and the spec #1 get no card from a worker name'
  );

  // The epic opens its own pull request and the spec gets a transition: both get a card.
  const withRecords = buildFullState(
    {},
    copyFixture({
      nowMs,
      members,
      gateReceipts,
      issues,
      backlog,
      transitions: [{ seq: 1, ts: '2026-11-20T11:30:00Z', issue: 1, event: 'PLAN_APPROVED', agent: 'coordinator' }],
      prs: [
        {
          number: 250,
          title: 'feat: billing epic first slice',
          head_branch: 'feat/billing',
          head_oid: 'abc2500',
          is_draft: true,
          closing_issues: [5],
          pending_checks: [],
          failing_checks: [],
        },
      ],
    }),
    { nowMs }
  );
  const shown = withRecords.tickets.map((t) => t.issue).sort((a, b) => a - b);
  assert.ok(shown.includes(5), `the epic with its own pull request gets its card (cards: ${shown.join(', ')})`);
  assert.ok(shown.includes(1), 'the spec with its own transition gets its card');
  assert.ok(!shown.includes(6));
  assert.ok(withRecords.tickets.find((t) => t.issue === 5).workers.some((w) => w.name === 'dev-5'));
  assert.ok(
    withRecords.tickets.find((t) => t.issue === 1).workers.some((w) => w.name === 'adv-rev-129-1'),
    'with a transition of its own the spec is a ticket, and the worker named for it is shown on it'
  );
});

test('a history row left by a copy number is dropped; a row with evidence of its own stays', async () => {
  const { buildFullState, LedgerStore, computeScorecard, isCopyNumberOnlyRow } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-copy-rows-'));
  try {
    const slug = COPY_REPO.repoSlug;
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const oldRow = (issue, extra) => ({
      key: `${slug}#${issue}`,
      repoSlug: slug,
      issue,
      title: `Issue #${issue}`,
      gate: 4,
      merged: false,
      updatedAtMs: nowMs - 3_600_000,
      ...extra,
    });
    const before = [
      // Written by the old code for the copy numbers of adv-rev-129-1 and adv-rev-129-2.
      oldRow(1, { workerMaxSteps: { 'adv-rev-129-1': 14 } }),
      oldRow(2, { workerMaxSteps: { 'adv-rev-129-2': 9 } }),
      // Rows with evidence of their own, each of a different kind.
      oldRow(301, { workerMaxSteps: { 'dev-300-301': 20 } }), // a transition (below)
      oldRow(403, { workerMaxSteps: { 'adv-rev-402-403': 11 }, gate: 6, merged: true }), // merged
      oldRow(24, { workerMaxSteps: { 'dev-10-24': 30 }, prNumber: 150 }), // a pull request
      // Rows this rule cannot judge are left alone.
      oldRow(129, { workerMaxSteps: { 'adv-rev-129-1': 14, 'dev-129': 40 } }), // named for it first
      oldRow(50, { workerMaxSteps: {} }), // no worker on record
      oldRow(60, { workerMaxSteps: { 'dev-nit-analyst': 5 } }), // not a numbered worker
      oldRow(70, { workerMaxSteps: { 'dev-10-24': 30 } }), // the name does not hold 70 at all
    ];
    const ledgerPath = path.join(tmpDir, 'board_ledger.jsonl');
    fs.writeFileSync(
      ledgerPath,
      [JSON.stringify({ ledgerFormat: 2, rows: before.length, legacyImportedSlugs: [slug] }), ...before.map((r) => JSON.stringify(r))].join('\n') + '\n'
    );
    const transitions = [
      { seq: 1, ts: '2026-11-20T11:00:00Z', issue: 301, event: 'PLAN_APPROVED', agent: 'coordinator' },
    ];
    const hasTransition = (n) => n === 301;
    assert.deepEqual(
      before.filter((r) => isCopyNumberOnlyRow(r, hasTransition)).map((r) => r.issue),
      [1, 2]
    );

    // The Scorecard leaves the two rows out of every figure even before the board has
    // dropped them from the file.
    const sc = computeScorecard(before, { repoSlug: slug, transitions });
    assert.equal(sc.kpis.trackedTickets, 7);
    assert.equal(sc.totalTrackedAllTime, 7);

    const store = new LedgerStore({ ledgerPath });
    assert.equal(store.getTicketRecords({ repoSlug: slug }).length, 9);
    buildFullState(
      {},
      copyFixture({
        nowMs,
        members: { 'adv-rev-129-1': copyMember(1, { role: 'adv-rev' }), 'adv-rev-129-2': copyMember(2, { role: 'adv-rev' }) },
        transitions,
        issues: { 129: { number: 129, title: 'Retry transient errors', state: 'OPEN', labels: [] } },
      }),
      { nowMs, ledgerStore: store }
    );
    const after = store.getTicketRecords({ repoSlug: slug }).map((r) => r.issue).sort((a, b) => a - b);
    assert.deepEqual(after, [24, 50, 60, 70, 129, 301, 403]);
    // And the file itself no longer holds them.
    const onDisk = new LedgerStore({ ledgerPath, readOnly: true })
      .getTicketRecords({ repoSlug: slug })
      .map((r) => r.issue)
      .sort((a, b) => a - b);
    assert.deepEqual(onDisk, [24, 50, 60, 70, 129, 301, 403]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('coarseModelFamily, LedgerStore, and computeScorecard resolve opaque catalog model slugs', async () => {
  const {
    LedgerStore,
    coarseModelFamily,
    computeScorecard,
    resolveModelFamily,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const catalogModels = [
    { slug: 'opaque-vendor-slug-high', label: 'Gemini 2.5 Pro (High)', family: 'Gemini Pro' },
    { slug: 'custom-codename-high', label: 'Claude Next (High)', family: 'Claude' },
  ];

  // An opaque slug carries no vendor name; only the live catalog can classify it.
  assert.equal(coarseModelFamily('opaque-vendor-slug-high'), 'opaque-vendor-slug-high');
  assert.equal(coarseModelFamily('opaque-vendor-slug-high', catalogModels), 'Gemini');
  assert.equal(resolveModelFamily('opaque-vendor-slug-high', catalogModels), 'Gemini Pro');
  assert.equal(coarseModelFamily('custom-codename-high', catalogModels), 'Claude');
  assert.equal(resolveModelFamily('custom-codename-high', catalogModels), 'Claude');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-opaque-model-'));
  try {
    const ledger = new LedgerStore({ ledgerPath: path.join(tmpDir, 'ledger.jsonl') });
    const nowMs = Date.UTC(2026, 10, 12, 12, 0, 0);
    ledger.recordSnapshot({
      repoSlug: 'acme-org/widget-api',
      nowMs,
      catalogModels,
      tickets: [
        {
          issue: 77,
          gate: 6,
          epic: 'area:backend',
          workers: [
            { kind: 'dev', name: 'dev-77', model: 'opaque-vendor-slug-high', killed: true, steps: 5 },
            { kind: 'adv-rev', name: 'adv-rev-77', model: 'custom-codename-high', killed: true, steps: 3 },
          ],
          loopGuard: { testChangesRounds: 0, advTotalRounds: 1, bounceCycles: 0 },
          bounceOrigins: [],
        },
      ],
    });
    const records = ledger.getTicketRecords({ repoSlug: 'acme-org/widget-api' });
    assert.equal(records[0].devFamily, 'Gemini Pro');
    assert.equal(records[0].advFamily, 'Claude');

    const scorecard = computeScorecard(records, {
      repoSlug: 'acme-org/widget-api',
      catalogModels,
    });
    const pairing = (scorecard.byModelPairing || []).find(
      (p) => p.devFamily === 'Gemini' && p.advFamily === 'Claude'
    );
    assert.ok(pairing && pairing.tickets === 1, 'Expected Gemini -> Claude pairing in scorecard');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gate_queue.json queued and running entries surface live slot status and suppress false idle_handoff on cards', async () => {
  const { buildFullState } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills/coordinator/SKILL.md'), 'utf8');
  const roleDevMd = fs.readFileSync(
    path.join(REPO_ROOT, 'skills/coordinator/references/role-developer.md'),
    'utf8'
  );
  assert.match(skillMd, /pgrep/);
  assert.match(roleDevMd, /pgrep/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-gate-queue-'));
  try {
    const runtimeDir = path.join(tmpDir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const nowMs = Date.parse('2026-11-12T23:55:00Z');
    fs.writeFileSync(
      path.join(runtimeDir, 'gate_queue.json'),
      JSON.stringify({
        next_seq: 14,
        max_parallel_gates: 2,
        entries: [
          {
            seq: 10,
            issue: 601,
            pid: process.pid,
            worktree: tmpDir,
            state: 'running',
            slot: 0,
            max_parallel_gates: 2,
            enqueued_at: '2026-11-12T23:50:00Z',
            started_at: '2026-11-12T23:50:01Z',
          },
          {
            seq: 11,
            issue: 602,
            pid: process.pid,
            worktree: tmpDir,
            state: 'queued',
            slot: null,
            max_parallel_gates: 2,
            enqueued_at: '2026-11-12T23:51:00Z',
            started_at: null,
          },
          {
            seq: 12,
            issue: 603,
            pid: 99999999,
            worktree: tmpDir,
            state: 'running',
            slot: 1,
            max_parallel_gates: 2,
            enqueued_at: '2026-11-12T23:49:00Z',
            started_at: '2026-11-12T23:49:01Z',
          },
        ],
      }),
      'utf8'
    );

    const fixture = {
      nowMs,
      repoRoot: tmpDir,
      swarm: {
        id: 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff',
        isLocalBoard: false,
        title: 'Gate Queue Wave',
        members: {
          coordinator: { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'coordinator' },
          'dev-601': { conversation_id: '22222222-2222-2222-2222-222222222222', model: 'claude-sonnet-4-6', wake_mode: 'waiting' },
          'dev-602': { conversation_id: '33333333-3333-3333-3333-333333333333', model: 'claude-sonnet-4-6', wake_mode: 'waiting' },
          'dev-603': { conversation_id: '44444444-4444-4444-4444-444444444444', model: 'claude-sonnet-4-6', wake_mode: 'waiting' },
        },
      },
      repo: {
        repoRoot: tmpDir,
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [],
      transitions: [
        { seq: 1, ts: '2026-11-12T23:45:00Z', issue: 601, event: 'TESTS_APPROVED', agent: 'test-rev-601' },
        { seq: 2, ts: '2026-11-12T23:46:00Z', issue: 602, event: 'TESTS_APPROVED', agent: 'test-rev-602' },
        { seq: 3, ts: '2026-11-12T23:47:00Z', issue: 603, event: 'TESTS_APPROVED', agent: 'test-rev-603' },
      ],
      prs: [],
      prsUpdatedAt: nowMs,
      issues: {
        601: { number: 601, title: 'Running gate slot ticket', state: 'OPEN', labels: ['area:core'] },
        602: { number: 602, title: 'Queued gate slot ticket', state: 'OPEN', labels: ['area:core'] },
        603: { number: 603, title: 'Dead pid ticket', state: 'OPEN', labels: ['area:core'] },
      },
    };

    const snap = buildFullState({}, fixture, { nowMs });
    const t601 = snap.tickets.find((t) => t.issue === 601);
    const t602 = snap.tickets.find((t) => t.issue === 602);
    const t603 = snap.tickets.find((t) => t.issue === 603);
    assert.ok(t601 && t602 && t603);

    // #601 is actively running in slot 1/2 -> batonBucket === 'dev', NEVER 'idle_handoff'
    assert.equal(t601.batonBucket, 'dev');
    assert.equal(t601.batonLabel, '⚙ Running verify-gate');
    assert.equal(t601.subPhase, '⚙ Running local gate (slot 1/2)');

    // #602 is queued #1 in line -> batonBucket === 'verify_gate_queue', NEVER 'idle_handoff'
    assert.equal(t602.batonBucket, 'verify_gate_queue');
    assert.equal(t602.batonLabel, '⏳ Queued for gate slot');
    assert.equal(t602.subPhase, '⏳ Queued for gate slot (#1 in line)');
    assert.equal('idleHandoffMs' in t602.subPhaseMs, false);

    // #603 had a dead PID (99999999) -> pruned, so it remains idle_handoff
    assert.equal(t603.batonBucket, 'idle_handoff');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LOCAL_PRE_PR_READY parks depth-1 pre-staged ticket in Gate 4 human_wait without copying parent PR number and advances once child Draft PR opens', async () => {
  const { buildFullState, buildUpNextQueue, LedgerStore } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-pre-stage-'));
  try {
    const ledgerStore = new LedgerStore({ ledgerPath: path.join(tmpDir, 'ledger.jsonl') });
    const t0Ms = Date.parse('2026-11-13T00:00:00Z');
    const t1Ms = Date.parse('2026-11-13T01:00:00Z'); // 60m later (>45m alert threshold)

    const baseFixture = {
      repoRoot: tmpDir,
      swarm: {
        id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
        isLocalBoard: false,
        title: 'Pre-Stage Wave',
        members: {
          coordinator: {
            conversation_id: '11111111-1111-1111-1111-111111111111',
            role: 'coordinator',
          },
          'dev-701': {
            conversation_id: '22222222-2222-2222-2222-222222222222',
            wake_mode: 'waiting',
            model: 'claude-sonnet-4-6',
          },
          'adv-rev-701': {
            conversation_id: '33333333-3333-3333-3333-333333333333',
            wake_mode: 'waiting',
            model: 'gemini-2.5-pro',
            killed: true,
          },
        },
      },
      repo: {
        repoRoot: tmpDir,
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [],
      transitions: [
        { seq: 1, ts: '2026-11-12T23:30:00Z', issue: 701, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-12T23:40:00Z', issue: 701, event: 'TESTS_APPROVED', agent: 'test-rev-701' },
        { seq: 3, ts: '2026-11-12T23:55:00Z', issue: 701, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-701' },
        {
          seq: 4,
          ts: '2026-11-12T23:56:00Z',
          issue: 701,
          pr: 70,
          event: 'LOCAL_PRE_PR_READY',
          head_oid: '1111111111111111111111111111111111111111',
          agent: 'coordinator',
          reason: 'Pre-staged on PR #70',
        },
      ],
      prs: [],
      // Simulate parent PR #70 merging on GitHub BEFORE dev-701 rebases — must NOT falsely mark #701 merged!
      mergedPrs: {
        70: { number: 70, mergedAt: '2026-11-13T00:50:00Z' },
      },
      prsUpdatedAt: t1Ms,
      issues: {
        701: { number: 701, title: 'Extend auth middleware header', state: 'OPEN', labels: ['area:auth'] },
      },
      backlog: {
        backlog_source: 'github',
        in_flight_files: { 'src/auth/middleware.py': [70] },
        active_edit_files: {},
        settled_review_files: {
          'src/auth/middleware.py': {
            pr: 70,
            head_branch: 'feat/10-auth',
            head_oid: '1111111111111111111111111111111111111111',
          },
        },
        bundle_candidates: [
          {
            area: 'area:billing',
            issues: [702, 703],
            shared_files: ['src/billing/invoice.py'],
            all_mentioned_files: ['src/billing/invoice.py', 'tests/test_invoice.py'],
            active_edit_overlaps: [],
            branch_slug: 'dev-702-703',
            closes_clause: 'Closes #702, Closes #703',
          },
        ],
        dispatchable_ready: [],
        soft_ready: [],
      },
    };

    const snap0 = buildFullState({}, baseFixture, { nowMs: t0Ms, ledgerStore });
    ledgerStore.recordSnapshot({
      repoSlug: 'acme-org/widget-api',
      tickets: snap0.tickets,
      nowMs: t0Ms,
    });
    const snap1 = buildFullState({}, baseFixture, { nowMs: t1Ms, ledgerStore });
    ledgerStore.recordSnapshot({
      repoSlug: 'acme-org/widget-api',
      tickets: snap1.tickets,
      nowMs: t1Ms,
    });
    const t701 = snap1.tickets.find((t) => t.issue === 701);
    assert.ok(t701, 'Expected ticket #701 on board');
    assert.equal(t701.gate, 4, 'LOCAL_PRE_PR_READY stays in Gate 4 even after parent PR #70 merges');
    assert.equal(t701.pr, null, 'Parent PR #70 must not attach as child #701 stub PR');
    assert.equal(t701.localPrePrReady, true);
    assert.equal(t701.preStageParentPr, 70);
    assert.equal(t701.subPhase, '⏸ Pre-staged on PR #70 · Awaiting parent merge');
    assert.equal(t701.batonBucket, 'human_wait');
    assert.equal(t701.stageTone, 'normal', 'Human-wait pre-staging must not trigger red alert tone');
    assert.equal(
      !('idleHandoffMs' in snap0.tickets[0].subPhaseMs) &&
        !('idleHandoffMs' in t701.subPhaseMs) &&
        t701.subPhaseMs.devMs === snap0.tickets[0].subPhaseMs.devMs &&
        t701.subPhaseMs.verifyGateMs === snap0.tickets[0].subPhaseMs.verifyGateMs &&
        t701.subPhaseMs.reviewerMs === snap0.tickets[0].subPhaseMs.reviewerMs &&
        t701.subPhaseMs.ciSettleMs === snap0.tickets[0].subPhaseMs.ciSettleMs,
      true,
      'Parked LOCAL_PRE_PR_READY wait must never inflate subPhaseMs or emit idleHandoffMs'
    );
    assert.ok(
      ledgerStore.getTicketRecords({ repoSlug: 'acme-org/widget-api' })[0].humanWait === true,
      'LedgerStore marks LOCAL_PRE_PR_READY as humanWait'
    );

    // Verify buildUpNextQueue surfaces activeEditFilesCount, settledReviewFilesCount, and bundleCandidates
    const upNext = buildUpNextQueue(baseFixture.backlog, snap1.tickets, 'https://github.com/acme-org/widget-api');
    assert.equal(upNext.activeEditFilesCount, 0);
    assert.equal(upNext.settledReviewFilesCount, 1);
    assert.equal(upNext.bundleCandidates.length, 1);
    assert.deepEqual(upNext.bundleCandidates[0].issues, [702, 703]);

    // Once dev-701 rebases onto main and opens flat Draft PR #85, LOCAL_PRE_PR_READY clears cleanly
    const postRebaseFixture = {
      ...baseFixture,
      transitions: [
        ...baseFixture.transitions,
        {
          seq: 5,
          ts: '2026-11-13T01:02:00Z',
          issue: 701,
          pr: 85,
          event: 'DRAFT_PR_OPEN',
          head_oid: '2222222222222222222222222222222222222222',
          agent: 'dev-701',
        },
      ],
      prs: [
        {
          number: 85,
          title: 'feat: extend auth middleware header (#701)',
          is_draft: true,
          head_branch: 'feat/701-auth-header',
          base_branch: 'main',
          head_oid: '2222222222222222222222222222222222222222',
          closing_issues: [701],
          related_issues: [701],
          pending_checks: ['ci'],
          failing_checks: [],
          passing_checks_count: 0,
          next_action: 'DRAFT_INTERNAL_LOOP',
        },
      ],
    };
    const t2Ms = Date.parse('2026-11-13T01:03:00Z');
    const snap2 = buildFullState({}, postRebaseFixture, { nowMs: t2Ms, ledgerStore });
    ledgerStore.recordSnapshot({
      repoSlug: 'acme-org/widget-api',
      tickets: snap2.tickets,
      nowMs: t2Ms,
    });
    const snap2b = buildFullState({}, postRebaseFixture, { nowMs: t2Ms + 1000, ledgerStore });
    const t701After = snap2b.tickets.find((t) => t.issue === 701);
    assert.equal(t701After.gate, 4);
    assert.equal(t701After.localPrePrReady, false);
    assert.equal(t701After.pr?.number, 85);
    assert.equal(t701After.batonBucket, 'ci_settle');
    assert.ok(t701After.humanWaitMinutes >= 60, 'Parked pre-stage wait recorded in humanWaitMinutes');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listSwarms, selectSwarm, and archived buildFullState infer repoRoot/isLive, hide duplicate local boards, auto-select live swarm, and isolate archived runs', async () => {
  const { execFileSync } = await import('node:child_process');
  const { buildFullState, classifySwarmLiveness, listSwarms, selectSwarm } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-selector-'));
  try {
    const initGitRepo = (dir, slug) => {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${slug}.git`], {
        cwd: dir,
      });
      const coordDir = path.join(dir, '.agents', 'coordinator', 'runtime');
      fs.mkdirSync(coordDir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.agents', 'coordinator', 'coordinator.json'),
        JSON.stringify({ github_repo: slug, base_branch: 'main' })
      );
      return fs.realpathSync(dir);
    };

    const repoWidget = initGitRepo(path.join(tmpDir, 'widget-api'), 'acme-org/widget-api');
    const repoAnalytics = initGitRepo(path.join(tmpDir, 'analytics-cli'), 'acme-org/analytics-cli');
    const repoLocalOnly = initGitRepo(path.join(tmpDir, 'local-only-lib'), 'acme-org/local-only-lib');

    // Write local fallback boards on both widget-api (has native swarms -> must be suppressed)
    // and local-only-lib (no native swarms -> must be retained without 8-char ID truncation).
    for (const r of [repoWidget, repoLocalOnly]) {
      fs.writeFileSync(
        path.join(r, '.agents', 'coordinator', 'runtime', 'board.jsonl'),
        `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', text: 'Local wave active' })}\n`
      );
    }

    const appData = path.join(tmpDir, 'appdata');
    const liveSwarmId = 'fd8d2f19-0000-4000-8000-000000000001';
    const retiredSwarmId = 'e084d8b4-0000-4000-8000-000000000002';
    const otherRepoArchivedId = '966da536-0000-4000-8000-000000000003';
    const liveDevConv = '11111111-1111-4111-8111-111111111111';
    const retiredMonConv = '22222222-2222-4222-8222-222222222222';

    const writeSwarm = (id, title, members, boardLines) => {
      const sdir = path.join(appData, 'brain', id, '.system_generated', 'swarm');
      fs.mkdirSync(sdir, { recursive: true });
      fs.writeFileSync(path.join(sdir, 'members.json'), JSON.stringify({ title, members }));
      fs.writeFileSync(
        path.join(sdir, 'board.jsonl'),
        boardLines.map((row) => JSON.stringify(row)).join('\n') + '\n'
      );
    };

    writeSwarm(
      liveSwarmId,
      'Wave D Live · Widget API Bundles',
      {
        coordinator: { conversation_id: liveSwarmId, role: 'coordinator', killed: false },
        'dev-465-470': { conversation_id: liveDevConv, role: 'dev', killed: false },
        monitor: { conversation_id: '33333333-3333-4333-8333-333333333333', role: 'monitor', killed: false },
      },
      [
        {
          seq: 1,
          ts: '2026-11-13T20:00:00Z',
          agent: 'coordinator',
          kind: 'brief',
          text: `@dev-465-470 Work in ${repoWidget} on bundle #465-#470`,
        },
        {
          seq: 2,
          ts: '2026-11-13T20:05:00Z',
          agent: 'dev-465-470',
          text: '[#465] PLAN_READY in widget-api',
        },
      ]
    );

    // Retired swarm on widget-api: coordinator posted [done], and monitor ticked 60s later
    writeSwarm(
      retiredSwarmId,
      'Wave C Retired · Widget API',
      {
        coordinator: { conversation_id: retiredSwarmId, role: 'coordinator', killed: false },
        'dev-401': { conversation_id: '44444444-4444-4444-8444-444444444444', role: 'dev', killed: true },
        monitor: { conversation_id: retiredMonConv, role: 'monitor', killed: false },
      },
      [
        {
          seq: 1,
          ts: '2026-11-12T10:00:00Z',
          agent: 'dev-401',
          text: `[#401] Merged in ${repoWidget}/src/index.ts`,
        },
        {
          seq: 2,
          ts: '2026-11-12T10:10:00Z',
          agent: 'coordinator',
          text: '[done] Wave C complete and session retired; work moved to new session.',
        },
      ]
    );
    const monLogDir = path.join(appData, 'brain', retiredMonConv, '.system_generated', 'logs');
    fs.mkdirSync(monLogDir, { recursive: true });
    const monTranscript = path.join(monLogDir, 'transcript.jsonl');
    fs.writeFileSync(
      monTranscript,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Swarm done; stopping cron.' })}\n`
    );
    const postDoneSec = Date.parse('2026-11-12T10:12:00Z') / 1000;
    fs.utimesSync(monTranscript, postDoneSec, postDoneSec);

    // Retired swarm on analytics-cli: all task workers killed
    writeSwarm(
      otherRepoArchivedId,
      'Analytics CLI Validation Wave',
      {
        coordinator: { conversation_id: otherRepoArchivedId, role: 'coordinator', killed: false },
        'dev-12': { conversation_id: '55555555-5555-4555-8555-555555555555', role: 'dev', killed: true },
      },
      [
        {
          seq: 1,
          ts: '2026-11-11T09:00:00Z',
          agent: 'coordinator',
          kind: 'brief',
          text: `@dev-12 Inspect ${repoAnalytics}/README.md`,
        },
      ]
    );

    const swarms = listSwarms('', repoWidget, {
      appDataDirs: [appData],
      skipEnvRepo: true,
      cwd: repoLocalOnly,
    });

    const byId = Object.fromEntries(swarms.map((s) => [s.id, s]));
    assert.ok(byId[liveSwarmId], 'Expected live widget-api swarm');
    assert.equal(byId[liveSwarmId].isLive, true);
    assert.equal(byId[liveSwarmId].isArchived, false);
    assert.equal(byId[liveSwarmId].repoRoot, repoWidget);
    assert.equal(byId[liveSwarmId].repoSlug, 'acme-org/widget-api');

    assert.ok(byId[retiredSwarmId], 'Expected retired widget-api swarm');
    assert.equal(byId[retiredSwarmId].isLive, false);
    assert.equal(byId[retiredSwarmId].isArchived, true);
    assert.equal(byId[retiredSwarmId].repoRoot, repoWidget);
    assert.match(byId[retiredSwarmId].retiredReason, /^\[done\]/);

    assert.ok(byId[otherRepoArchivedId], 'Expected archived analytics-cli swarm');
    assert.equal(byId[otherRepoArchivedId].isLive, false);
    assert.equal(byId[otherRepoArchivedId].isArchived, true);
    assert.equal(byId[otherRepoArchivedId].repoRoot, repoAnalytics);

    assert.equal(
      byId['local-widget-api'],
      undefined,
      'Synthetic local-<repo> fallback must be hidden when native swarms exist for that repo'
    );
    assert.ok(
      byId['local-local-only-lib'],
      'Standalone repo without native swarms keeps its local fallback board'
    );
    assert.equal(byId['local-local-only-lib'].isLive, true);

    // Direct liveness check when coordinator posts a new brief after an earlier [done]
    const revivedCheck = classifySwarmLiveness({
      memberMap: {
        coordinator: { killed: false, role: 'coordinator' },
        'dev-500': { killed: false, role: 'dev' },
      },
      boardMsgs: [
        { seq: 1, ts: '2026-11-12T10:00:00Z', agent: 'coordinator', text: '[done] Wave 1 complete' },
        { seq: 2, ts: '2026-11-13T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '@dev-500 Start Wave 2' },
      ],
    });
    assert.equal(revivedCheck.isLive, true, 'New worker brief after [done] revives swarm liveness');

    // #143 AC1 & AC3: Stale local board with zero live workers is NOT live, while active local worker IS live
    const staleLocalCheck = classifySwarmLiveness({
      memberMap: {
        coordinator: { killed: false, role: 'coordinator' },
        'dev-10': { killed: true, role: 'dev' },
      },
      boardMsgs: [
        { seq: 1, ts: '2026-10-01T10:00:00Z', agent: 'dev-10', text: '[#10] old message' },
      ],
      isLocalBoard: true,
      nowMs: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.equal(staleLocalCheck.isLive, false, 'Stale local board with zero live workers must not be live');

    const activeLocalCheck = classifySwarmLiveness({
      memberMap: {
        coordinator: { killed: false, role: 'coordinator' },
        'dev-11': { killed: false, role: 'dev' },
      },
      boardMsgs: [
        { seq: 1, ts: '2026-10-01T10:00:00Z', agent: 'dev-11', text: '[#11] active worker' },
      ],
      isLocalBoard: true,
      nowMs: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.equal(activeLocalCheck.isLive, true, 'Local board with non-killed worker must stay live');

    const recentLocalCheck = classifySwarmLiveness({
      memberMap: {
        coordinator: { killed: false, role: 'coordinator' },
      },
      boardMsgs: [
        { seq: 1, ts: '2026-12-01T11:59:00Z', agent: 'coordinator', text: 'Active local wave' },
      ],
      isLocalBoard: true,
      nowMs: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.equal(recentLocalCheck.isLive, true, 'Non-shadowed local board with recent message and no retirement post must be live');

    const recentRetiredLocalCheck = classifySwarmLiveness({
      memberMap: {
        coordinator: { killed: false, role: 'coordinator' },
      },
      boardMsgs: [
        { seq: 1, ts: '2026-12-01T11:59:00Z', agent: 'coordinator', text: 'Active local wave' },
        { seq: 2, ts: '2026-12-01T11:59:30Z', agent: 'coordinator', text: '[done] session retired' },
      ],
      isLocalBoard: true,
      nowMs: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.equal(recentRetiredLocalCheck.isLive, false, 'Local board with recent message followed by retirement post must not be live');

    // Auto-selection from ANY conversation (including the retired coordinator conversation!) picks live swarm
    const pickedFromRandomConv = selectSwarm(
      swarms,
      '',
      'deadbeef-0000-4000-8000-000000000099',
      repoWidget
    );
    assert.equal(pickedFromRandomConv?.id, liveSwarmId);

    const pickedFromRetiredConv = selectSwarm(swarms, '', retiredSwarmId, repoWidget);
    assert.equal(
      pickedFromRetiredConv?.id,
      liveSwarmId,
      'Opening the board from a retired swarm conversation in the same repo must auto-select the live swarm'
    );

    // Explicitly viewing the archived swarm must NOT overlay current open PRs onto retired state
    const explicitArchived = selectSwarm(swarms, retiredSwarmId, '', repoWidget);
    assert.equal(explicitArchived?.id, retiredSwarmId);

    const archivedSnap = buildFullState(
      { swarmId: retiredSwarmId },
      {
        nowMs: Date.parse('2026-11-13T21:00:00Z'),
        swarms,
        swarm: explicitArchived,
        repo: {
          repoRoot: repoWidget,
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
        },
        boardMsgs: [
          { seq: 1, ts: '2026-11-13T10:00:00Z', agent: 'dev-401', text: '[#401] MERGED PR #450' },
          { seq: 2, ts: '2026-11-13T10:10:00Z', agent: 'coordinator', text: '[done] Wave C retired' },
        ],
        transitions: [
          // Repo-global transitions from Wave D (#465) must NOT leak onto archived Wave C
          { seq: 10, ts: '2026-11-13T20:05:00Z', issue: 465, event: 'PLAN_APPROVED', agent: 'coordinator' },
        ],
        prs: [
          {
            number: 510,
            title: 'feat: Wave D bundle (#465)',
            is_draft: false,
            head_branch: 'feat/465-bundle',
            head_oid: 'abcdef1234567890abcdef1234567890abcdef12',
            closing_issues: [465],
            related_issues: [465],
            pending_checks: [],
            failing_checks: [],
            adv_lgtm_on_head: true,
            ci_settled_5m: true,
            next_action: 'WAITING_HUMAN_REVIEW',
          },
        ],
        prsUpdatedAt: Date.parse('2026-11-13T21:00:00Z'),
        issues: {
          401: { number: 401, title: 'Wave C closed slice', state: 'CLOSED', closedAt: '2026-11-13T10:00:00Z', labels: [] },
          465: { number: 465, title: 'Wave D active slice', state: 'OPEN', labels: [] },
        },
      }
    );

    assert.equal(archivedSnap.swarm.isArchived, true);
    assert.equal(archivedSnap.swarm.isLive, false);
    assert.equal(archivedSnap.swarm.suppressedOpenPrCount, 1);
    assert.equal(archivedSnap.swarm.liveReplacementSwarmId, liveSwarmId);
    assert.deepEqual(
      archivedSnap.tickets.map((t) => t.issue),
      [401],
      'Current Wave D open PR #510 (#465) must not overlay onto archived Wave C board'
    );
    const localSummary = archivedSnap.swarms.find((s) => s.id === 'local-local-only-lib');
    assert.equal(localSummary?.shortId, 'local', 'Local board shortId must never truncate to local-lo');
    assert.equal(localSummary?.matchesActiveRepo, false);
    const liveSummary = archivedSnap.swarms.find((s) => s.id === liveSwarmId);
    assert.equal(liveSummary?.matchesActiveRepo, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compound multi-issue PR shares workers, live transcript tail, and worktree diff across all closing_issues and dropdown labels avoid local-Mo truncation', async () => {
  const { buildFullState, summarizeTranscriptSteps } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const nowMs = Date.parse('2026-11-13T21:30:00Z');
  const bundleIssues = [465, 466, 467, 468, 469, 470];
  const devTr = summarizeTranscriptSteps(
    [
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-13T21:28:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest -q tests/unit' } }],
      },
      {
        step_index: 8,
        type: 'TOOL_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-13T21:29:00Z',
        content: '42 passed in 3.1s',
      },
    ],
    nowMs
  );
  const advTr = summarizeTranscriptSteps(
    [
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-13T21:29:30Z',
        content: 'Auditing compound bundle PR #510 across #465-#470.',
      },
    ],
    nowMs
  );

  const issuesMap = {};
  for (const num of bundleIssues) {
    issuesMap[num] = {
      number: num,
      title: `Bundle slice #${num}`,
      state: 'OPEN',
      labels: ['area:warehouse'],
    };
  }

  const wtTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-compound-wt-'));
  const wtDir = path.join(wtTmpDir, 'swarm-dev-465-470-abcd1234');
  fs.mkdirSync(wtDir, { recursive: true });
  try {
    const snap = buildFullState(
      {},
      {
        nowMs,
        swarm: {
          id: 'fd8d2f19-1111-4111-8111-111111111111',
          isLocalBoard: false,
          isLive: true,
          isArchived: false,
          title: 'Wave D Compound Bundle Test',
          members: {
            coordinator: {
              conversation_id: 'fd8d2f19-1111-4111-8111-111111111111',
              role: 'coordinator',
              model: 'claude-opus-4-6',
              killed: false,
            },
            // Worker names only mention range endpoints 465 and 470, NOT 466..469!
            'dev-465-470': {
              conversation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              role: 'dev',
              model: 'gemini-2.5-pro',
              killed: false,
              tr: devTr,
            },
            'adv-rev-465-470': {
              conversation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              role: 'adv-rev',
              model: 'claude-sonnet-4-6',
              killed: false,
              tr: advTr,
            },
          },
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
        },
        boardMsgs: [],
        transitions: [],
        issues: issuesMap,
        prs: [
          {
            number: 510,
            title: 'feat(warehouse): unify schema validators (#465-#470)',
            is_draft: true,
            head_branch: 'feat/465-470-warehouse-validators',
            base_branch: 'main',
            head_oid: '9999999999999999999999999999999999999999',
            closing_issues: bundleIssues,
            related_issues: bundleIssues,
            pending_checks: [],
            failing_checks: [],
            passing_checks_count: 4,
            verified_local_gate_on_head: true,
            next_action: 'DRAFT_INTERNAL_LOOP',
          },
        ],
        prsUpdatedAt: nowMs,
        worktrees: {
          items: [
            {
              path: wtDir,
              branch: 'feat/465-470-warehouse-validators',
            },
          ],
        },
        worktreeFilesByPath: {
          [wtDir]: [
            {
              status: 'M',
              relPath: 'src/warehouse/validators.py',
              fileUri: `file://${wtDir}/src/warehouse/validators.py`,
            },
          ],
        },
      },
      { nowMs }
    );

    for (const num of bundleIssues) {
      const card = snap.tickets.find((t) => t.issue === num);
      assert.ok(card, `Expected ticket #${num} on board`);
      assert.deepEqual(
        card.workers.map((w) => w.name).sort(),
        ['adv-rev-465-470', 'dev-465-470'],
        `Sibling issue #${num} in closing_issues must receive shared compound workers`
      );
      const devOnCard = card.workers.find((w) => w.name === 'dev-465-470');
      assert.ok(
        devOnCard?.tail?.some((st) => st.text.includes('pytest -q tests/unit')),
        `Sibling issue #${num} must expose live worker transcript tail in Peek Drawer`
      );
      assert.equal(
        card.worktree?.name,
        'swarm-dev-465-470-abcd1234',
        `Sibling issue #${num} must resolve shared compound worktree`
      );
      assert.equal(card.worktree?.changedFiles?.length, 1);
    }
  } finally {
    fs.rmSync(wtTmpDir, { recursive: true, force: true });
  }

  // Verify frontend app.js swarm selector formatting & repo-scoped filtering contract
  const appJs = readBoardUiSource();
  assert.match(appJs, /function formatSwarmOptionLabel\(/);
  assert.match(appJs, /function buildSwarmSelectHtml\(/);
  assert.match(appJs, /function renderArchivedSwarmBanner\(/);
  assert.match(appJs, /🟢 LIVE · /);
  assert.match(appJs, /Archived · /);
  assert.match(appJs, /__show_all_swarms__/);
  assert.doesNotMatch(
    appJs,
    /\(\$\{esc\(s\.shortId\)\}\)/,
    'Dropdown options must never append raw truncated (local-Mo) shortId parentheses'
  );
});

// ---------------------------------------------------------------------------
// Board build time
// ---------------------------------------------------------------------------
// What this test guards: a board build must cost work in step with the number of messages.
// A loop inside a loop over the messages makes the board slow on a long-running swarm.
//
//   1. Counted work, the main check. It counts, it does not time, so no machine's speed
//      can change the answer. Every read of a message field and every pattern run during
//      one build is counted, at two sizes. The count for each message must not grow with
//      the size: at the larger size it may be at most BOARD_COUNT_MAX_GROWTH times the
//      count at the smaller one. A healthy build reads each message the same number of
//      times at any size, so its figure is 1.0; a loop inside a loop over the messages
//      gives the ratio of the two sizes, 8. A figure far below 1 is a failure too: below
//      BOARD_COUNT_MIN_GROWTH the larger build did not do its work, and nothing was checked.
//   2. Timed growth, the second line. Counting cannot see a loop inside a loop over data
//      the board has already copied out of the messages. The build is timed at four
//      sizes, each twice the one before, best of BOARD_GROWTH_ROUNDS rounds, with a fresh
//      message list each time. A straight line is fitted through the four (size, time)
//      points on log scales; its slope is 1 when time grows in step with the messages and
//      2 for a loop inside a loop. The sizes are large on purpose: at small sizes the
//      fixed cost of a build hides the growth.
//   3. Plain work. A fixed, simple scan of the same messages is timed in the same rounds,
//      and the build may take at most BOARD_PLAIN_WORK_MAX_RATIO times as long. This is a
//      coarse guard against a build that became several times slower at every size.
//   4. A fixed limit of BOARD_FIXED_LIMIT_MS, checked only when COORD_LOCAL_TIMING=1
//      (`./scripts/check.sh` sets it outside CI). When it is not checked the test prints
//      one line saying so.
//
// Timing on a shared machine is noisy, and a real fault is not: it is over the limit every
// time. So checks 2 and 3 are measured up to BOARD_TIMING_TRIES times, and each fails only
// when every try is over its limit. Check 1 needs no second try.
//
// Before anything is timed, builds are repeated until the time stops improving: until
// BOARD_WARMUP_QUIET_BUILDS builds in a row fail to beat the best time so far by more than
// BOARD_WARMUP_GAIN. If that has not happened after BOARD_WARMUP_MAX_BUILDS builds the
// test fails and says so.
//
// Where the limits come from (measured 25 November 2026 on three machines, healthy code
// against the same code with a loop inside a loop put in): see docs/TDD.md, section 9.
// Set COORD_TIMING_PRINT=1 to print the measured numbers.
const BOARD_WARMUP_QUIET_BUILDS = 6;
const BOARD_WARMUP_GAIN = 0.05;
const BOARD_WARMUP_MAX_BUILDS = 60;
const BOARD_COUNT_SIZES = [300, 2400];
const BOARD_COUNT_MIN_GROWTH = 0.75;
const BOARD_COUNT_MAX_GROWTH = 1.25;
const BOARD_GROWTH_SIZES = [1200, 2400, 4800, 9600];
const BOARD_GROWTH_ROUNDS = 3;
const BOARD_GROWTH_MAX_SLOPE = 1.3;
const BOARD_PLAIN_WORK_MAX_RATIO = 1.5;
const BOARD_PLAIN_WORK_ROUNDS = 400;
const BOARD_TIMING_TRIES = 3;
const BOARD_FIXED_LIMIT_MS = 150;

function boardTimingFixture(messageCount, nowMs) {
  const members = {
    coordinator: {
      conversation_id: '00000000-0000-4000-8000-000000000000',
      role: 'coordinator',
      model: 'claude-opus-4-6',
      killed: false,
    },
  };
  const issues = {};
  for (let i = 1; i <= 60; i++) {
    members[`dev-${i}`] = {
      conversation_id: '',
      role: 'dev',
      model: 'gemini-2.5-pro',
      killed: i <= 48,
    };
    issues[i] = {
      number: i,
      title: `Scale worker pipeline slice #${i}`,
      state: i <= 30 ? 'CLOSED' : 'OPEN',
      closedAt: i <= 30 ? '2026-11-13T20:00:00Z' : '',
      labels: ['area:pipeline'],
    };
  }
  const boardMsgs = [];
  for (let m = 1; m <= messageCount; m++) {
    const iss = ((m - 1) % 60) + 1;
    boardMsgs.push({
      seq: m,
      time: '2026-11-13 21:00:00 UTC',
      agent: m % 3 === 0 ? 'coordinator' : `dev-${iss}`,
      text:
        m % 3 === 0
          ? `[#${iss}] @dev-${iss} PLAN_APPROVED (Parent: Epic #900)`
          : `[#${iss}] @coordinator RED_TESTS_READY for issue #${iss}`,
    });
  }
  return {
    swarm: {
      id: `perf-60x${messageCount}-swarm-check`,
      isLocalBoard: false,
      isLive: true,
      isArchived: false,
      title: `60x${messageCount} Performance Regression Check`,
      members,
    },
    repo: {
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
    },
    boardMsgs,
    transitions: [],
    issues,
    prs: [],
    prsUpdatedAt: nowMs,
  };
}

// Repeats `run` until its time stops improving. `run` returns the time of one go in ms.
export function warmUpUntilSettled(run, {
  quietBuilds = BOARD_WARMUP_QUIET_BUILDS,
  gain = BOARD_WARMUP_GAIN,
  maxBuilds = BOARD_WARMUP_MAX_BUILDS,
} = {}) {
  let best = Infinity;
  let quiet = 0;
  for (let builds = 1; builds <= maxBuilds; builds++) {
    const ms = run();
    if (ms < best * (1 - gain)) quiet = 0;
    else quiet += 1;
    best = Math.min(best, ms);
    if (quiet >= quietBuilds) return { settled: true, builds, best };
  }
  return { settled: false, builds: maxBuilds, best };
}

// The slope of the straight line fitted through (log size, log time).
export function growthSlope(sizes, times) {
  const xs = sizes.map((n) => Math.log(n));
  const ys = times.map((ms) => Math.log(ms));
  const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  const mx = mean(xs);
  const my = mean(ys);
  let top = 0;
  let bottom = 0;
  for (let i = 0; i < xs.length; i++) {
    top += (xs[i] - mx) * (ys[i] - my);
    bottom += (xs[i] - mx) ** 2;
  }
  return top / bottom;
}

// Plain work on the same messages: every text is tested against two fixed patterns,
// BOARD_PLAIN_WORK_ROUNDS times over. It stands for the speed of the machine at this moment.
function plainWork(boardMsgs) {
  let hits = 0;
  for (let round = 0; round < BOARD_PLAIN_WORK_ROUNDS; round++) {
    for (const msg of boardMsgs) {
      if (/\bPLAN_APPROVED\b/i.test(msg.text)) hits += 1;
      if (/^\[#(\d+)\]/.exec(msg.text)) hits += 1;
    }
  }
  return hits;
}

// Counts the work of one build without timing it: every read of a field of a message,
// and every pattern run. `build` is given the fixture with counting messages in place of
// the plain ones.
export function countBoardWork(build, fixture) {
  let reads = 0;
  let patterns = 0;
  const boardMsgs = fixture.boardMsgs.map(
    (msg) =>
      new Proxy(msg, {
        get(target, key, receiver) {
          reads += 1;
          return Reflect.get(target, key, receiver);
        },
        has(target, key) {
          reads += 1;
          return Reflect.has(target, key);
        },
        ownKeys(target) {
          reads += 1;
          return Reflect.ownKeys(target);
        },
      })
  );
  const realExec = RegExp.prototype.exec;
  // Every way of running a pattern (test, match, replace, split) goes through exec.
  RegExp.prototype.exec = function countedExec(text) {
    patterns += 1;
    return realExec.call(this, text);
  };
  try {
    build({ ...fixture, boardMsgs });
  } finally {
    RegExp.prototype.exec = realExec;
  }
  const n = fixture.boardMsgs.length || 1;
  return { reads, patterns, readsPerMessage: reads / n, patternsPerMessage: patterns / n };
}

// A timed check fails only when every try is over its limit.
export function everyTryOver(values, limit) {
  return values.length > 0 && values.every((v) => !(v <= limit));
}

test('the helpers of the board timing test give the right answers', () => {
  // Times that fall and then hold: settled once six builds in a row bring no real gain.
  const falling = [500, 300, 120, 60, 31, 30, 30.5, 29.9, 30.2, 30, 30.1, 30];
  let i = 0;
  const done = warmUpUntilSettled(() => falling[Math.min(i++, falling.length - 1)]);
  assert.deepEqual([done.settled, done.builds, done.best], [true, 11, 29.9]);
  // Times that keep falling by a tenth never settle, and the ceiling ends the wait.
  let ms = 1e9;
  const never = warmUpUntilSettled(() => (ms *= 0.9));
  assert.deepEqual([never.settled, never.builds], [false, BOARD_WARMUP_MAX_BUILDS]);
  // Time in step with size has slope 1; a loop inside a loop has slope 2.
  assert.ok(Math.abs(growthSlope([1200, 2400, 4800, 9600], [3, 6, 12, 24]) - 1) < 1e-9);
  assert.ok(Math.abs(growthSlope([1200, 2400, 4800, 9600], [1, 4, 16, 64]) - 2) < 1e-9);
  // A fixed cost on top of in-step growth stays under the limit; in-step growth with a
  // loop inside a loop on top of it goes over.
  assert.ok(growthSlope([1200, 2400, 4800, 9600], [10, 18, 34, 66]) < BOARD_GROWTH_MAX_SLOPE);
  assert.ok(growthSlope([1200, 2400, 4800, 9600], [14, 36, 110, 370]) > BOARD_GROWTH_MAX_SLOPE);

  // One try under the limit is enough; a fault is over on every try.
  assert.equal(everyTryOver([1.31, 0.97], 1.25), false);
  assert.equal(everyTryOver([1.31, 1.4, 0.97], 1.25), false);
  assert.equal(everyTryOver([1.55, 1.61, 1.54], 1.25), true);
  assert.equal(everyTryOver([NaN, NaN, NaN], 1.25), true, 'a number that is not a number never passes');
  assert.equal(everyTryOver([], 1.25), false);

});

test('board build work and time grow in step with the messages; the snapshot cache is shared and an action clears it', async (t) => {
  const { performance } = await import('node:perf_hooks');
  const {
    buildFullState,
    executeOperatorAction,
    invalidateStateSnapshotCache,
  } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

  const startedAt = performance.now();
  const stages = [];
  let stageAt = startedAt;
  const stage = (name) => {
    const at = performance.now();
    stages.push(`${name} ${(at - stageAt).toFixed(0)} ms`);
    stageAt = at;
  };
  const nowMs = Date.parse('2026-11-13T22:30:00Z');
  const sizes = [...new Set([1200, ...BOARD_COUNT_SIZES, ...BOARD_GROWTH_SIZES])];
  const fixtures = new Map(sizes.map((n) => [n, boardTimingFixture(n, nowMs)]));
  const fixture = fixtures.get(1200);
  // Every build gets its own time of day, so none is answered from the snapshot cache.
  let tick = 0;
  let snap = null;
  const build = (fx) => {
    tick += 1;
    snap = buildFullState({}, fx, { nowMs: nowMs + tick });
  };
  // Every timed build also gets its own copy of the message list. The board keeps the
  // index of a list it has seen, and with the same list each time the indexing would not
  // be timed.
  const timeBuild = (size) => {
    const base = fixtures.get(size);
    const fx = { ...base, boardMsgs: base.boardMsgs.slice() };
    const t0 = performance.now();
    build(fx);
    return performance.now() - t0;
  };
  const timePlainWork = () => {
    const t0 = performance.now();
    plainWork(fixture.boardMsgs);
    return performance.now() - t0;
  };
  const say = (line) => {
    if (process.env.COORD_TIMING_PRINT === '1') t.diagnostic(line);
  };
  const failures = [];

  // Warm-up.
  const warm = warmUpUntilSettled(() => timeBuild(1200));
  assert.ok(
    warm.settled,
    `The board build time never settled: after ${warm.builds} builds it was still improving ` +
      `by more than ${BOARD_WARMUP_GAIN * 100}% (best ${warm.best.toFixed(1)} ms). Nothing was measured.`
  );
  assert.equal(snap.tickets.length, 60);
  stage('warm-up');

  // 2 and 3, up to BOARD_TIMING_TRIES times. Each round times every size once and the plain
  // work once; the best of the rounds is kept for each.
  const tries = [];
  for (const size of BOARD_GROWTH_SIZES) timeBuild(size);
  timePlainWork();
  for (let attempt = 1; attempt <= BOARD_TIMING_TRIES; attempt++) {
    const best = new Map(BOARD_GROWTH_SIZES.map((n) => [n, Infinity]));
    let plainMs = Infinity;
    for (let round = 0; round < BOARD_GROWTH_ROUNDS; round++) {
      for (const size of BOARD_GROWTH_SIZES) best.set(size, Math.min(best.get(size), timeBuild(size)));
      plainMs = Math.min(plainMs, timePlainWork());
    }
    const times = BOARD_GROWTH_SIZES.map((n) => best.get(n));
    const one = {
      shown: BOARD_GROWTH_SIZES.map((n, i) => `${n}: ${times[i].toFixed(1)} ms`).join(', '),
      slope: growthSlope(BOARD_GROWTH_SIZES, times),
      buildMs: best.get(1200),
      plainMs,
      ratio: best.get(1200) / plainMs,
    };
    tries.push(one);
    say(
      `board timing, try ${attempt}: ${one.shown}; slope ${one.slope.toFixed(2)}; ` +
        `plain work ${one.plainMs.toFixed(1)} ms; ratio ${one.ratio.toFixed(2)}`
    );
    const fixedLimitOk = process.env.COORD_LOCAL_TIMING !== '1' || one.buildMs < BOARD_FIXED_LIMIT_MS;
    if (one.slope <= BOARD_GROWTH_MAX_SLOPE && one.ratio <= BOARD_PLAIN_WORK_MAX_RATIO && fixedLimitOk) break;
  }
  if (everyTryOver(tries.map((x) => x.slope), BOARD_GROWTH_MAX_SLOPE)) {
    failures.push(
      `Board build time grows faster than the number of messages on every one of ${tries.length} tries ` +
        `(limit ${BOARD_GROWTH_MAX_SLOPE}; 1 is in step, 2 is a loop inside a loop): ` +
        tries.map((x) => `slope ${x.slope.toFixed(2)} (${x.shown})`).join('; ')
    );
  }
  if (everyTryOver(tries.map((x) => x.ratio), BOARD_PLAIN_WORK_MAX_RATIO)) {
    failures.push(
      `A 60-ticket, 1,200-message board build took more than ${BOARD_PLAIN_WORK_MAX_RATIO} times the plain work ` +
        `measured beside it on every one of ${tries.length} tries: ` +
        tries.map((x) => `${x.buildMs.toFixed(1)} ms against ${x.plainMs.toFixed(1)} ms, ratio ${x.ratio.toFixed(2)}`).join('; ')
    );
  }

  stage('timing');

  // 4. The fixed limit, on a developer's machine only.
  const buildMs = Math.min(...tries.map((x) => x.buildMs));
  if (process.env.COORD_LOCAL_TIMING === '1') {
    if (!(buildMs < BOARD_FIXED_LIMIT_MS)) {
      failures.push(
        `Expected a 60-ticket x 1,200-message board build in < ${BOARD_FIXED_LIMIT_MS} ms, took ${buildMs.toFixed(2)} ms`
      );
    }
  } else {
    t.diagnostic(
      `fixed ${BOARD_FIXED_LIMIT_MS} ms board build limit not checked: it is a local check (COORD_LOCAL_TIMING=1)`
    );
  }
  // 1. Counted work. It runs last: counting pattern runs goes through a hook that leaves
  // patterns slower for the rest of this process, which must not touch the timings above.
  const [countSmall, countLarge] = BOARD_COUNT_SIZES.map((n) => countBoardWork(build, fixtures.get(n)));
  const readsGrowth = countLarge.readsPerMessage / countSmall.readsPerMessage;
  const patternsGrowth = countLarge.patternsPerMessage / countSmall.patternsPerMessage;
  const countShown =
    `at ${BOARD_COUNT_SIZES[0]} messages ${countSmall.readsPerMessage.toFixed(1)} reads and ` +
    `${countSmall.patternsPerMessage.toFixed(1)} pattern runs for each message, at ${BOARD_COUNT_SIZES[1]} ` +
    `${countLarge.readsPerMessage.toFixed(1)} and ${countLarge.patternsPerMessage.toFixed(1)}`;
  say(`board work counted: ${countShown}; growth ${readsGrowth.toFixed(2)} and ${patternsGrowth.toFixed(2)}`);
  assert.ok(countSmall.reads > 0 && countSmall.patterns > 0, 'the count saw no work at all');
  assert.equal(snap.tickets.length, 60, 'the counted build did not build the board');
  const growthShown = `${readsGrowth.toFixed(2)} times for reads and ${patternsGrowth.toFixed(2)} times for pattern runs`;
  if (!(readsGrowth <= BOARD_COUNT_MAX_GROWTH) || !(patternsGrowth <= BOARD_COUNT_MAX_GROWTH)) {
    failures.push(
      `Counted work for each message grows with the number of messages: ${growthShown} (limit ${BOARD_COUNT_MAX_GROWTH} times; ` +
        `a loop inside a loop gives ${BOARD_COUNT_SIZES[1] / BOARD_COUNT_SIZES[0]}): ${countShown}`
    );
  }
  // The larger build must really have done its work. If it was answered from something
  // kept from an earlier build, its count is tiny and the check above would pass on nothing.
  if (!(readsGrowth >= BOARD_COUNT_MIN_GROWTH) || !(patternsGrowth >= BOARD_COUNT_MIN_GROWTH)) {
    failures.push(
      `The larger counted build did far less work for each message than the smaller one: ${growthShown} ` +
        `(at least ${BOARD_COUNT_MIN_GROWTH} times is expected), so the count checked nothing: ${countShown}`
    );
  }

  stage('counting');
  say(
    `board timing: settled after ${warm.builds} builds; ${tries.length} ${tries.length === 1 ? 'try' : 'tries'}; ` +
      `the checks took ${(performance.now() - startedAt).toFixed(0)} ms (${stages.join(', ')})`
  );
  assert.equal(failures.length, 0, failures.join('\n'));

  // Verify 1,500ms snapshot caching on demo=true & immediate invalidation on executeOperatorAction
  invalidateStateSnapshotCache();
  const demo1 = buildFullState({ demo: true });
  const demo2 = buildFullState({ demo: true });
  assert.equal(demo1, demo2, 'Concurrent polls within 1,500ms must share the same cached snapshot reference');

  await executeOperatorAction({ action: 'set_cross_family', enabled: false, demo: true });
  const demo3 = buildFullState({ demo: true });
  assert.notEqual(
    demo1,
    demo3,
    'executeOperatorAction must invalidate stateSnapshotCache immediately'
  );
});

// This test runs after the timing test on purpose: see the note on counted work there.
test('counting the work of a build tells in-step work from a loop inside a loop', () => {
  // Counted work: a reader that looks at each message a fixed number of times has the
  // same count for each message at any size; one that compares every pair does not.
  const execBefore = RegExp.prototype.exec;
  const fake = (n) => ({ boardMsgs: Array.from({ length: n }, (_v, k) => ({ seq: k, text: `[#${k}] PLAN_APPROVED` })) });
  const inStep = (fx) => {
    for (const m of fx.boardMsgs) {
      if (/PLAN_APPROVED/.test(m.text)) m.seq;
    }
  };
  const everyPair = (fx) => {
    for (const a of fx.boardMsgs) for (const b of fx.boardMsgs) if (a.text === b.text) a.seq;
  };
  const small = countBoardWork(inStep, fake(50));
  const large = countBoardWork(inStep, fake(400));
  assert.deepEqual([small.reads, small.patterns, large.reads, large.patterns], [100, 50, 800, 400]);
  assert.equal(large.readsPerMessage / small.readsPerMessage, 1);
  const pairsSmall = countBoardWork(everyPair, fake(50));
  const pairsLarge = countBoardWork(everyPair, fake(400));
  assert.ok(pairsLarge.readsPerMessage / pairsSmall.readsPerMessage > 7.9);
  // The counting hook is taken out again afterwards.
  assert.equal(RegExp.prototype.exec, execBefore);
});

test('PR-numbered workers remap onto closing_issues (#472 -> #452/#453) or PR-backed cards (#476 -> Gate 6), and pre-PR bundles share workers + gate queue (#461 + #462)', async () => {
  const { buildFullState, summarizeTranscriptSteps } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const nowMs = Date.parse('2026-11-13T22:25:00Z');
  const wtTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-prepr-bundle-'));
  const wt462Dir = path.join(wtTmpDir, 'swarm-dev-462-d955cc2b');
  fs.mkdirSync(wt462Dir, { recursive: true });

  try {
    const dev462Tr = summarizeTranscriptSteps(
      [
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-13T22:24:00Z',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'coord_cli.py verify-gate --issue 462' } }],
        },
      ],
      nowMs
    );

    const baseMembers = {
      coordinator: {
        conversation_id: 'fd8d2f19-2222-4222-8222-222222222222',
        role: 'coordinator',
        model: 'claude-opus-4-6',
        killed: false,
      },
      // Earlier Phase-1 workers on #461 (merged via PR #471) are reaped
      'dev-461': {
        conversation_id: '11111111-0000-4000-8000-000000000461',
        role: 'dev',
        model: 'gemini-2.5-pro',
        killed: true,
      },
      'test-rev-461': {
        conversation_id: '22222222-0000-4000-8000-000000000461',
        role: 'test-rev',
        model: 'claude-sonnet-4-6',
        killed: true,
      },
      'adv-rev-461': {
        conversation_id: '33333333-0000-4000-8000-000000000461',
        role: 'adv-rev',
        model: 'claude-sonnet-4-6',
        killed: true,
      },
      // Active Bundle 4B workers (`Closes #461, Closes #462`) only carry 462 in their name!
      'dev-462': {
        conversation_id: '11111111-0000-4000-8000-000000000462',
        role: 'dev',
        model: 'gemini-2.5-pro',
        killed: false,
        tr: dev462Tr,
      },
      'test-rev-462': {
        conversation_id: '22222222-0000-4000-8000-000000000462',
        role: 'test-rev',
        model: 'claude-sonnet-4-6',
        killed: true,
      },
      // Compound workers + PR-numbered Round-3 re-reviewer (`adv-rev-472-r3` for PR #472 closing #452+#453)
      'dev-452-453': {
        conversation_id: '11111111-0000-4000-8000-000000452453',
        role: 'dev',
        model: 'gemini-2.5-pro',
        killed: true,
      },
      'adv-rev-472-r3': {
        conversation_id: '33333333-0000-4000-8000-000000000472',
        role: 'adv-rev',
        model: 'claude-opus-4-6',
        killed: false,
      },
      // PR-numbered reviewer (`adv-rev-476`) for PR #476 (`Part of #57`, where #57 is an epic tracker)
      'adv-rev-476': {
        conversation_id: '33333333-0000-4000-8000-000000000476',
        role: 'adv-rev',
        model: 'claude-opus-4-6',
        killed: false,
      },
    };

    const boardMsgs = [
      {
        seq: 10,
        time: '2026-11-13 20:06:00 UTC',
        agent: 'pr-mgr',
        text: '@coordinator PR #471 (Part of #461) has been squash-merged into main.',
      },
      {
        seq: 11,
        time: '2026-11-13 20:15:00 UTC',
        agent: 'coordinator',
        kind: 'brief',
        text: '@dev-462 You are `dev-462` owning Bundle 4B (`Closes #461, Closes #462`): implement objection explanations and shared glossary links.',
      },
      {
        seq: 12,
        time: '2026-11-13 20:20:00 UTC',
        agent: 'coordinator',
        kind: 'brief',
        text: '@test-rev-462 Audit failing behavioral tests for Bundle 4B (`Closes #461, Closes #462`).',
      },
      {
        seq: 13,
        time: '2026-11-13 20:32:00 UTC',
        agent: 'coordinator',
        kind: 'brief',
        text: '@adv-rev-476 Execute Gate 4 adversarial review on Draft `PR #476` (`Part of #57`: bump `max_delivery_attempts = 5` in worker queue).',
      },
      {
        seq: 14,
        time: '2026-11-13 21:30:00 UTC',
        agent: 'coordinator',
        kind: 'brief',
        text: '@adv-rev-472-r3 Execute delta post-bounce re-review on Ready `PR #472` (`Closes #452, Closes #453`).',
      },
    ];

    const openPr476 = {
      number: 476,
      title: 'fix(queue): bump max_delivery_attempts to 5 (#57)',
      url: 'https://github.com/acme-org/widget-api/pull/476',
      is_draft: true,
      head_branch: 'fix/57-queue-delivery-attempts',
      base_branch: 'main',
      head_oid: '0eb0da9311692b3ac25800cc382741e7ded91580',
      closing_issues: [],
      related_issues: [57],
      pending_checks: [],
      failing_checks: [],
      passing_checks_count: 6,
      next_action: 'DRAFT_INTERNAL_LOOP',
    };

    const issues = {
      452: { number: 452, title: 'Live progress diagnostics', state: 'CLOSED', closedAt: '2026-11-13T22:01:00Z', labels: [] },
      453: { number: 453, title: 'Submitted-by identity column', state: 'CLOSED', closedAt: '2026-11-13T22:01:00Z', labels: [] },
      461: { number: 461, title: 'In-app glossary and tooltips', state: 'OPEN', labels: ['area:ui'] },
      462: { number: 462, title: 'Objection claim explanations', state: 'OPEN', labels: ['area:ui'] },
      57: { number: 57, title: 'Epic: Queue Reliability', state: 'OPEN', labels: ['epic'] },
    };

    const transitions = [
      { seq: 1, ts: '2026-11-13T20:06:00Z', issue: 461, pr: 471, event: 'MERGED', agent: 'pr-mgr' },
      { seq: 2, ts: '2026-11-13T20:15:00Z', issue: 461, pr: null, event: 'REOPENED', agent: 'coordinator' },
      { seq: 3, ts: '2026-11-13T20:19:00Z', issue: 462, pr: null, event: 'PLAN_APPROVED', agent: 'coordinator' },
      { seq: 4, ts: '2026-11-13T20:23:00Z', issue: 462, pr: null, event: 'RED_TESTS_READY', agent: 'dev-462' },
      { seq: 5, ts: '2026-11-13T20:31:00Z', issue: 462, pr: null, event: 'TESTS_APPROVED', agent: 'test-rev-462' },
      { seq: 6, ts: '2026-11-13T22:01:00Z', issue: 452, pr: 472, event: 'MERGED', agent: 'pr-mgr' },
      { seq: 7, ts: '2026-11-13T22:01:00Z', issue: 453, pr: 472, event: 'MERGED', agent: 'pr-mgr' },
    ];

    // Phase A: While PR #476 is still open (Draft) and dev-462 is running verify-gate in slot 0
    const snapOpen = buildFullState(
      {},
      {
        nowMs,
        swarm: {
          id: 'fd8d2f19-2222-4222-8222-222222222222',
          isLocalBoard: false,
          isLive: true,
          isArchived: false,
          title: 'PR Worker Remap & Pre-PR Bundle Test',
          members: baseMembers,
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
          trackerIssueNumbers: [57],
        },
        boardMsgs,
        transitions,
        issues,
        prs: [openPr476],
        mergedPrs: {
          471: { number: 471, mergedAt: '2026-11-13T20:06:00Z', title: 'feat: glossary base (#461)', headRefName: 'feat/461-glossary' },
          472: { number: 472, mergedAt: '2026-11-13T22:01:00Z', title: 'feat: progress & submitted-by (#452, #453)', headRefName: 'feat/452-453-progress' },
        },
        prsUpdatedAt: nowMs,
        gateQueue: {
          max_parallel_gates: 2,
          entries: [
            {
              seq: 103,
              issue: 462,
              pid: process.pid,
              worktree: wt462Dir,
              state: 'running',
              slot: 0,
              max_parallel_gates: 2,
              enqueued_at: '2026-11-13T22:24:00Z',
              started_at: '2026-11-13T22:24:00Z',
            },
          ],
        },
        worktrees: {
          items: [
            {
              path: wt462Dir,
              branch: 'feat/461-462-objections-glossary',
            },
          ],
        },
        worktreeFilesByPath: {
          [wt462Dir]: [
            {
              status: 'M',
              relPath: 'dashboard/src/ObjectionsPanel.tsx',
              fileUri: `file://${wt462Dir}/dashboard/src/ObjectionsPanel.tsx`,
            },
          ],
        },
      },
      { nowMs }
    );

    // 1) #472 must NEVER appear as a phantom card; adv-rev-472-r3 remaps onto #452 and #453!
    assert.equal(
      snapOpen.tickets.find((t) => t.issue === 472),
      undefined,
      'PR-numbered worker adv-rev-472-r3 must never create a phantom Issue #472 card'
    );
    for (const childIss of [452, 453]) {
      const card = snapOpen.tickets.find((t) => t.issue === childIss);
      assert.ok(card, `Expected #${childIss} on board`);
      assert.equal(card.gate, 6);
      assert.ok(
        card.workers.some((w) => w.name === 'adv-rev-472-r3'),
        `adv-rev-472-r3 must remap onto PR #472 child issue #${childIss}`
      );
    }

    // 2) #476 (Part of tracker #57, zero child closing_issues) renders with PR #476 title & PR #476 attached
    assert.equal(
      snapOpen.tickets.find((t) => t.issue === 57),
      undefined,
      'Tracker #57 in trackerIssueNumbers must stay skipped'
    );
    const card476Open = snapOpen.tickets.find((t) => t.issue === 476);
    assert.ok(card476Open, 'Expected PR-backed card #476 while PR #476 is open');
    assert.equal(card476Open.gate, 4);
    assert.equal(card476Open.pr?.number, 476);
    assert.equal(card476Open.title, 'PR #476: fix(queue): bump max_delivery_attempts to 5');
    assert.equal(card476Open.issueUrl, 'https://github.com/acme-org/widget-api/pull/476');

    // 3) #461 and #462 BOTH share dev-462, worktree diff, and Running local gate (slot 1/2) in Gate 3!
    const card461 = snapOpen.tickets.find((t) => t.issue === 461);
    const card462 = snapOpen.tickets.find((t) => t.issue === 462);
    assert.ok(card461 && card462, 'Expected both #461 and #462 on board');
    assert.equal(card461.gate, 3);
    assert.equal(card462.gate, 3);
    assert.equal(card461.subPhase, '⚙ Running local gate (slot 1/2)');
    assert.equal(card462.subPhase, '⚙ Running local gate (slot 1/2)');
    assert.equal(card461.batonBucket, 'dev');
    assert.equal(card462.batonBucket, 'dev');
    assert.ok(card461.workers.some((w) => w.name === 'dev-462'));
    assert.equal(
      card462.workers.some((w) => w.name === 'adv-rev-461'),
      false,
      'Single-issue reaped Phase-1 adv-rev-461 must not copy onto sibling #462'
    );
    assert.equal(card461.worktree?.name, 'swarm-dev-462-d955cc2b');
    assert.equal(card462.worktree?.name, 'swarm-dev-462-d955cc2b');

    // Phase B: Once PR #476 merges into mergedPrs[476], #476 transitions cleanly to Gate 6
    // (even before adv-rev-476 is reaped!)
    const snapMerged = buildFullState(
      {},
      {
        nowMs: nowMs + 60_000,
        swarm: {
          id: 'fd8d2f19-2222-4222-8222-222222222222',
          isLocalBoard: false,
          isLive: true,
          isArchived: false,
          title: 'PR Worker Remap & Pre-PR Bundle Test',
          members: baseMembers,
        },
        repo: {
          repoSlug: 'acme-org/widget-api',
          webBaseUrl: 'https://github.com/acme-org/widget-api',
          mergedRetentionHours: 24,
          settleSeconds: 300,
          trackerIssueNumbers: [57],
        },
        boardMsgs,
        transitions: [
          ...transitions,
          { seq: 7, ts: '2026-11-13T22:25:30Z', issue: 57, pr: 476, event: 'MERGED', agent: 'pr-mgr' },
        ],
        issues,
        prs: [],
        mergedPrs: {
          471: { number: 471, mergedAt: '2026-11-13T20:06:00Z', title: 'feat: glossary base (#461)', headRefName: 'feat/461-glossary' },
          472: { number: 472, mergedAt: '2026-11-13T22:01:00Z', title: 'feat: progress & submitted-by (#452, #453)', headRefName: 'feat/452-453-progress' },
          476: { number: 476, mergedAt: '2026-11-13T22:25:30Z', title: 'fix(queue): bump max_delivery_attempts to 5 (#57)', headRefName: 'fix/57-queue-delivery-attempts' },
        },
        prsUpdatedAt: nowMs + 60_000,
      },
      { nowMs: nowMs + 60_000 }
    );

    const card476Merged = snapMerged.tickets.find((t) => t.issue === 476);
    assert.ok(card476Merged, 'Expected #476 in Gate 6 after PR #476 merges');
    assert.equal(
      card476Merged.gate,
      6,
      'Merged PR-backed card #476 must transition cleanly to Gate 6 instead of stranding in Gate 4'
    );
    assert.equal(card476Merged.title, 'PR #476: fix(queue): bump max_delivery_attempts to 5');
  } finally {
    fs.rmSync(wtTmpDir, { recursive: true, force: true });
  }
});

test('parseGateQueue and inferTicketFromSignals display elastic allocated workers on active gate slots', async () => {
  const { parseGateQueue, inferTicketFromSignals } = await import('../../sidecars/board/main.mjs');
  const nowMs = Date.parse('2026-11-14T05:00:00Z');
  const rawQueue = {
    next_seq: 3,
    max_parallel_gates: 6,
    entries: [
      {
        seq: 1,
        issue: 510,
        pid: process.pid,
        state: 'running',
        slot: 0,
        max_parallel_gates: 6,
        active_running_gates: 1,
        workers_allocated: 28,
        enqueued_at: '2026-11-14T04:59:30Z',
        started_at: '2026-11-14T04:59:31Z',
      },
      {
        seq: 2,
        issue: 511,
        pid: process.pid,
        state: 'running',
        slot: 1,
        max_parallel_gates: 6,
        active_running_gates: 2,
        workers_allocated: 27,
        enqueued_at: '2026-11-14T04:59:40Z',
        started_at: '2026-11-14T04:59:41Z',
      },
    ],
  };

  const qMap = parseGateQueue(null, { nowMs, rawQueue });
  assert.equal(qMap.get(510)?.workersAllocated, 28);
  assert.equal(qMap.get(510)?.activeRunningGates, 1);
  assert.equal(qMap.get(511)?.workersAllocated, 27);
  assert.equal(qMap.get(511)?.activeRunningGates, 2);

  const cardSolo = inferTicketFromSignals({
    issue: 510,
    ghIssue: { number: 510, title: 'Solo elastic gate slot', state: 'OPEN', labels: [] },
    issueWorkers: [{ name: 'dev-510', kind: 'dev', runState: 'working', killed: false }],
    events: [],
    issueTransitions: [
      { seq: 1, ts: '2026-11-14T04:55:00Z', issue: 510, event: 'PLAN_APPROVED', agent: 'coordinator' },
      { seq: 2, ts: '2026-11-14T04:58:00Z', issue: 510, event: 'TESTS_APPROVED', agent: 'test-rev-510' },
    ],
    gateQueueEntry: qMap.get(510),
    nowMs,
  });
  assert.equal(cardSolo.gate, 3);
  assert.equal(cardSolo.subPhase, '⚙ Running local gate (slot 1/6 · 28w)');
  assert.equal(cardSolo.batonBucket, 'dev');

  const cardConcurrent = inferTicketFromSignals({
    issue: 511,
    ghIssue: { number: 511, title: 'Concurrent elastic gate slot', state: 'OPEN', labels: [] },
    issueWorkers: [{ name: 'dev-511', kind: 'dev', runState: 'working', killed: false }],
    events: [],
    issueTransitions: [
      { seq: 3, ts: '2026-11-14T04:55:00Z', issue: 511, event: 'PLAN_APPROVED', agent: 'coordinator' },
      { seq: 4, ts: '2026-11-14T04:58:00Z', issue: 511, event: 'TESTS_APPROVED', agent: 'test-rev-511' },
    ],
    gateQueueEntry: qMap.get(511),
    nowMs,
  });
  assert.equal(cardConcurrent.gate, 3);
  assert.equal(cardConcurrent.subPhase, '⚙ Running local gate (slot 2/6 · 27w)');
});

test('bot-created PRs show on board in Gate 4 during assessment/concerns, advance to Gate 5 when approved, and move to Gate 6 when merged', async () => {
  const { buildFullState, sortHumanReviewQueue, executeOperatorAction } = await import(
    '../../sidecars/board/main.mjs'
  );
  const nowMs = Date.parse('2026-11-14T17:30:00Z');

  const baseFixture = {
    nowMs,
    swarm: {
      id: 'fd8d2f19-d48a-485b-ae30-6a386875ec42',
      isLocalBoard: false,
      title: 'Live Bot PR Swarm',
      members: {
        coordinator: {
          name: 'coordinator',
          conversationId: 'fd8d2f19-d48a-485b-ae30-6a386875ec42',
          model: 'claude-opus-4-6',
          state: 'waiting',
          killed: false,
        },
        'pr-mgr': {
          name: 'pr-mgr',
          conversationId: '11111111-2222-3333-4444-555555555555',
          model: 'gemini-3-flash',
          state: 'waiting',
          killed: false,
        },
      },
    },
    repo: {
      repoSlug: 'acme-org/widget-api',
      webBaseUrl: 'https://github.com/acme-org/widget-api',
      mergedRetentionHours: 24,
      settleSeconds: 300,
      ghCli: 'gh',
    },
    boardMsgs: [],
    issues: {},
    mergedPrs: {},
  };

  // 1. Unassessed, Assessing, and Concerns bot PRs appear in Gate 4
  const snapGate4 = buildFullState(
    {},
    {
      ...baseFixture,
      transitions: [
        {
          seq: 1,
          ts: '2026-11-14T17:25:00Z',
          issue: 496,
          pr: 496,
          event: 'BOT_PR_ASSESSING',
          head_oid: '4960002',
          agent: 'coordinator',
        },
      ],
      prs: [
        {
          number: 495,
          title: 'Bump urllib3 from 2.2.2 to 2.2.3',
          url: 'https://github.com/acme-org/widget-api/pull/495',
          is_draft: false,
          is_bot_pr: true,
          author: 'security-audit[bot]',
          bot_assessment_status: 'needs_assessment',
          head_branch: 'dependabot/pip/urllib3-2.2.3',
          head_oid: '4950001abcdef',
          merge_state_status: 'CLEAN',
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          settle_seconds_remaining: 0,
          closing_issues: [],
          related_issues: [],
          next_action: 'BOT_PR_NEEDS_ASSESSMENT',
        },
        {
          number: 496,
          title: 'Bump cryptography from 42.0.5 to 42.0.8',
          url: 'https://github.com/acme-org/widget-api/pull/496',
          is_draft: false,
          is_bot_pr: true,
          author: 'dependabot[bot]',
          bot_assessment_status: 'needs_assessment',
          head_branch: 'dependabot/pip/cryptography-42.0.8',
          head_oid: '4960002abcdef',
          merge_state_status: 'CLEAN',
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          settle_seconds_remaining: 0,
          closing_issues: [],
          related_issues: [],
          next_action: 'BOT_PR_NEEDS_ASSESSMENT',
        },
        {
          number: 497,
          title: 'Bump vite from 4.5.0 to 5.0.0',
          url: 'https://github.com/acme-org/widget-api/pull/497',
          is_draft: false,
          is_bot_pr: true,
          author: 'dependabot[bot]',
          bot_assessment_status: 'concerns',
          bot_assessment_summary: 'Major version bump 4.5.0 -> 5.0.0 requires operator review',
          bot_concerns: ['Major version bump 4.5.0 -> 5.0.0 requires operator review'],
          head_branch: 'dependabot/npm_and_yarn/vite-5.0.0',
          head_oid: '4970000000000000000000000000000000000000',
          merge_state_status: 'CLEAN',
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          settle_seconds_remaining: 0,
          closing_issues: [],
          related_issues: [],
          next_action: 'BOT_PR_CONCERNS_NEEDS_OPERATOR',
        },
      ],
    },
    { nowMs }
  );

  const c495 = snapGate4.tickets.find((t) => t.issue === 495);
  assert.ok(c495, 'Expected open bot PR #495 on the board');
  assert.equal(c495.isPrBackedTicket, true);
  assert.equal(c495.isBotPr, true);
  assert.equal(c495.botAuthor, 'security-audit[bot]');
  assert.equal(c495.gate, 4, 'Unassessed bot PR must stay in Gate 4');
  assert.equal(c495.subPhase, '🤖 Bot PR · Needs assessment');
  assert.equal(c495.reviewLoop?.kind, 'BOT_PR_NEEDS_ASSESSMENT');
  assert.equal(c495.reviewLoop?.cta, 'assess_bot_pr');

  const c496 = snapGate4.tickets.find((t) => t.issue === 496);
  assert.ok(c496, 'Expected assessing bot PR #496 on the board');
  assert.equal(c496.gate, 4);
  assert.equal(c496.botAssessmentStatus, 'assessing');
  assert.equal(c496.subPhase, '🤖 Assessing bot PR');
  assert.equal(c496.batonBucket, 'reviewer');
  assert.equal(c496.batonLabel, '🤖 Assessing bot PR');

  const c497 = snapGate4.tickets.find((t) => t.issue === 497);
  assert.ok(c497, 'Expected concern-flagged bot PR #497 on the board');
  assert.equal(c497.gate, 4);
  assert.equal(c497.botAssessmentStatus, 'concerns');
  assert.equal(c497.subPhase, '⚠ Bot PR concerns · Awaiting operator');
  assert.equal(c497.batonBucket, 'human_wait');
  assert.equal(c497.reviewLoop?.kind, 'BOT_PR_CONCERNS');
  assert.equal(c497.reviewLoop?.cta, 'approve_merge_bot_pr');

  // 2. Once BOT_PR_APPROVED is recorded, #495 advances to Gate 5 and ranks in Priority Bucket 1
  const snapGate5 = buildFullState(
    {},
    {
      ...baseFixture,
      transitions: [
        {
          seq: 2,
          ts: '2026-11-14T17:28:00Z',
          issue: 495,
          pr: 495,
          event: 'BOT_PR_APPROVED',
          head_oid: '4950001abcdef',
          agent: 'coordinator',
          reason: 'Clean lockfile patch bump',
        },
      ],
      prs: [
        {
          number: 495,
          title: 'Bump urllib3 from 2.2.2 to 2.2.3',
          url: 'https://github.com/acme-org/widget-api/pull/495',
          is_draft: false,
          is_bot_pr: true,
          author: 'security-audit[bot]',
          bot_assessment_status: 'needs_assessment',
          head_branch: 'dependabot/pip/urllib3-2.2.3',
          head_oid: '4950001abcdef',
          merge_state_status: 'CLEAN',
          passing_checks_count: 3,
          pending_checks: [],
          failing_checks: [],
          ci_settled_5m: true,
          settle_seconds_remaining: 0,
          closing_issues: [],
          related_issues: [],
          next_action: 'BOT_PR_NEEDS_ASSESSMENT',
        },
      ],
    },
    { nowMs }
  );

  const c495Gate5 = snapGate5.tickets.find((t) => t.issue === 495);
  assert.ok(c495Gate5);
  assert.equal(c495Gate5.gate, 5, 'Approved bot PR must advance to Gate 5');
  assert.equal(c495Gate5.botAssessmentStatus, 'approved');
  assert.equal(c495Gate5.pr?.nextAction, 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE');
  assert.equal(c495Gate5.batonBucket, 'ci_settle');
  assert.equal(c495Gate5.batonLabel, '🤖 Ready to approve & merge');

  const rq = sortHumanReviewQueue(snapGate5.tickets);
  assert.equal(rq.length, 1);
  assert.equal(rq[0].rank, 1);
  assert.equal(rq[0].tier, 'BOT_PR_READY');

  // 3. Once merged, #495 moves to Gate 6
  const snapGate6 = buildFullState(
    {},
    {
      ...baseFixture,
      transitions: [
        {
          seq: 2,
          ts: '2026-11-14T17:28:00Z',
          issue: 495,
          pr: 495,
          event: 'BOT_PR_APPROVED',
          head_oid: '4950001abcdef',
          agent: 'coordinator',
        },
        {
          seq: 3,
          ts: '2026-11-14T17:29:30Z',
          issue: 495,
          pr: 495,
          event: 'MERGED',
          head_oid: '4950001abcdef',
          agent: 'pr-mgr',
        },
      ],
      prs: [],
      mergedPrs: {
        495: {
          number: 495,
          title: 'Bump urllib3 from 2.2.2 to 2.2.3',
          mergedAt: '2026-11-14T17:29:30Z',
          headRefName: 'dependabot/pip/urllib3-2.2.3',
          author: 'security-audit[bot]',
          isBotPr: true,
        },
      },
    },
    { nowMs }
  );

  const c495Gate6 = snapGate6.tickets.find((t) => t.issue === 495);
  assert.ok(c495Gate6, 'Expected merged bot PR #495 in Gate 6');
  assert.equal(c495Gate6.gate, 6);
  assert.equal(c495Gate6.isBotPr, true);

  // 4. Operator actions assess_bot_pr and approve_merge_bot_pr honor auto_merge and pin --match-head-commit
  const delivered = [];
  const resAssess = await executeOperatorAction(
    { action: 'assess_bot_pr', issue: 495, prNumber: 495 },
    {
      snap: inTestProject(snapGate4),
      sendToConversation: async (_cid, msg) => delivered.push(msg),
    }
  );
  assert.equal(resAssess.ok, true);
  assert.doesNotMatch(resAssess.message, /assess\s*&\s*merge/i);
  assert.ok(delivered.some((m) => m.includes('assess-bot-pr --pr 495')));
  assert.equal(
    delivered.some((m) => m.includes('pr merge') || m.includes('--approve')),
    false,
    'Default auto_merge: false assess_bot_pr must stay assess-only'
  );

  const resApprove = await executeOperatorAction(
    { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497 },
    {
      snap: inTestProject(snapGate4),
      sendToConversation: async (_cid, msg) => delivered.push(msg),
    }
  );
  assert.equal(resApprove.ok, true);
  assert.ok(
    delivered.some(
      (m) =>
        m.includes('BOT_PR_APPROVED') &&
        m.includes('497') &&
        m.includes('--match-head-commit 4970000000000000000000000000000000000000')
    )
  );
});

test('writeGhMetaCache preserves coord_cli snapshot/cooldown fields and main.mjs uses relaxed GraphQL cadences', async () => {
  const { writeGhMetaCache } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-gql-cache-'));
  try {
    const runtimeDir = path.join(tmpDir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const cachePath = path.join(runtimeDir, 'gh_meta_cache.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        issues: {},
        merged_prs: {},
        open_prs: [],
        open_prs_raw: [{ number: 88, title: 'Cached raw PR' }],
        open_prs_raw_fetched_at: 1794700000.5,
        open_prs_raw_remote: 'github.com/acme/demo',
        pr_commit_sets: { open_branch_to_pr: { 'feat/88': 88 }, merged_oids: ['abc'] },
        pr_commit_sets_fetched_at: 1794700001.0,
        graphql_cooldown_until: 1794700300.0,
        tombstones: {},
      }),
      'utf-8'
    );

    writeGhMetaCache(tmpDir, {
      issues: { 10: { number: 10, title: 'Keep cache intact', state: 'OPEN' } },
      syncOk: true,
    });

    const after = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    assert.equal(after.issues['10'].title, 'Keep cache intact');
    assert.deepEqual(after.open_prs_raw, [{ number: 88, title: 'Cached raw PR' }]);
    assert.equal(after.open_prs_raw_fetched_at, 1794700000.5);
    assert.equal(after.graphql_cooldown_until, 1794700300.0);
    assert.deepEqual(after.pr_commit_sets.open_branch_to_pr, { 'feat/88': 88 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const pollersSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'pollers.mjs'),
    'utf-8'
  );
  assert.match(pollersSrc, /rc\.prs\.updatedAt < 45000/);
  assert.match(pollersSrc, /rc\.worktrees\.updatedAt < 45000/);
  assert.match(pollersSrc, /rc\.backlog\.updatedAt < 120000/);
  assert.match(pollersSrc, /refreshPrs\(repoRoot, force\)\.then\(\(\) =>\s*refreshBacklog\(repoRoot, force, \{ reuseFreshPrCache: true \}\)/);
  assert.match(pollersSrc, /\/\(\?:rate limit\|budget low\|graphql paused\)\/i/);
});

test('parseBoardTimeMs parses bare native board.jsonl timestamps in host local time without UTC-offset drift', async () => {
  const { buildFullState, parseBoardTimeMs } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  // Bare native swarm board.jsonl timestamp ("YYYY-MM-DD HH:MM:SS") has no TZ suffix -> local time.
  const localExpected = new Date(2026, 10, 14, 18, 16, 0, 0).getTime();
  assert.equal(parseBoardTimeMs('2026-11-14 18:16:00'), localExpected);
  assert.equal(parseBoardTimeMs('2026-11-14 18:16:00.250'), localExpected + 250);

  // Explicit UTC / ISO-Z / explicit offset timestamps remain anchored to UTC / their offset.
  assert.equal(parseBoardTimeMs('2026-11-15T02:16:00Z'), Date.parse('2026-11-15T02:16:00Z'));
  assert.equal(parseBoardTimeMs('2026-11-15 02:16:00 UTC'), Date.parse('2026-11-15T02:16:00Z'));
  assert.equal(
    parseBoardTimeMs('2026-11-14T18:16:00-08:00'),
    Date.parse('2026-11-15T02:16:00Z')
  );

  // End-to-end Gate 1 timer check: a brief posted 5 minutes before nowMs in host local time
  // must show ~300s elapsed and normal tone (never shifted by +8h into red alert under PST).
  const pad2 = (n) => String(n).padStart(2, '0');
  const postDate = new Date(2026, 10, 14, 18, 16, 0, 0);
  const localPostStr = `${postDate.getFullYear()}-${pad2(postDate.getMonth() + 1)}-${pad2(
    postDate.getDate()
  )} ${pad2(postDate.getHours())}:${pad2(postDate.getMinutes())}:${pad2(postDate.getSeconds())}`;
  const nowMs = postDate.getTime() + 5 * 60 * 1000;

  const snap = buildFullState(
    {},
    makeBaseFixture({
      members: [
        {
          name: 'dev-610',
          model: 'gemini-2.5-pro',
          state: 'working',
          killed: false,
          conv: 'conv-dev-610',
        },
      ],
      boardMsgs: [
        {
          seq: 1,
          time: localPostStr,
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-610 [#610] Implement local timestamp fix.',
        },
      ],
      issues: {
        610: { number: 610, title: 'Local timestamp fix', state: 'OPEN', labels: [] },
      },
      prs: [],
    }),
    { nowMs }
  );

  const t610 = snap.tickets.find((t) => t.issue === 610);
  assert.ok(t610, 'Expected issue #610 on board');
  assert.equal(t610.gate, 1);
  assert.equal(t610.stageElapsedSec, 300);
  assert.equal(t610.stageTone, 'normal');
});

test('166-AC1 & AC2: extractExplicitClosingIssues ignores fenced/inline code and rejects rank ranges', async () => {
  const { extractExplicitClosingIssues } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'gates.mjs')
  );

  const fencedBody = [
    'Summary',
    '',
    '```text',
    '├── Ranked items (#1..#N): render per-group rows (fixes #15-#20 switch); hide empty rows',
    'fixes #21',
    'fixes #22\u2013#23',
    '```',
    '',
    '~~~',
    'fixes #16',
    '~~~',
    '',
    'Do not match `fixes #17` or `fixes #18-#19` inline.',
    '',
    'Closes #750.',
  ].join('\n');
  assert.deepEqual(extractExplicitClosingIssues(fencedBody), [750]);

  const proseRanges =
    'Mentions fixes #15-#20, fixes #16\u2013#21, fixes #17\u2014#22, fixes #18..#23, and fixes #19 - #24.\nCloses #750.';
  assert.deepEqual(extractExplicitClosingIssues(proseRanges), [750]);
  assert.deepEqual(extractExplicitClosingIssues('Closes #10, fixes #15-#20'), [10]);
  assert.deepEqual(extractExplicitClosingIssues('Fixes #750 - handle rank ranges'), [750]);
});

test('166-AC4: extractIssuesFromPr, extractMergedPrIssues, and buildFullState prefer branch or title over min(closing_issues) and do not hijack cards', async () => {
  const { buildFullState, extractIssuesFromPr, extractMergedPrIssues } = await import(
    path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')
  );

  const byBranch = extractIssuesFromPr({
    number: 800,
    title: 'Add ranked items',
    head_branch: 'feat/750-sample-feature',
    closing_issues: [15, 750],
  });
  assert.equal(byBranch[0], 750);
  assert.deepEqual(byBranch, [750, 15]);

  const byTitle = extractIssuesFromPr({
    number: 801,
    title: 'Add ranked items (#750)',
    head_branch: 'feat/ranked-items',
    closing_issues: [15, 750],
  });
  assert.equal(byTitle[0], 750);
  assert.deepEqual(byTitle, [750, 15]);

  const mergedByBranch = extractMergedPrIssues({
    number: 802,
    title: 'Add ranked items',
    head_branch: 'feat/750-sample-feature',
    closing_issues: [15, 750],
  });
  assert.equal(mergedByBranch[0], 750);
  assert.deepEqual(mergedByBranch, [750, 15]);

  const mergedByTitle = extractMergedPrIssues({
    number: 803,
    title: 'Add ranked items (#750)',
    head_branch: 'feat/ranked-items',
    closing_issues: [15, 750],
  });
  assert.equal(mergedByTitle[0], 750);
  assert.deepEqual(mergedByTitle, [750, 15]);

  const snap = buildFullState(
    {},
    makeBaseFixture({
      members: [
        {
          name: 'dev-750',
          model: 'gemini-2.5-pro',
          state: 'working',
          killed: false,
          conv: 'conv-dev-750',
        },
      ],
      boardMsgs: [
        {
          seq: 1,
          time: '2026-11-20 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-750 [#750] Implement ranked items.',
        },
      ],
      issues: {
        15: { number: 15, title: 'Unrelated low issue', state: 'OPEN', labels: [] },
        750: { number: 750, title: 'Add ranked items', state: 'OPEN', labels: [] },
      },
      prs: [
        {
          number: 800,
          title: 'Add ranked items (#750)',
          body: [
            '```text',
            '├── Ranked items (#1..#N): render per-group rows (fixes #15-#20 switch); hide empty rows',
            '```',
            'Closes #750.',
          ].join('\n'),
          head_branch: 'feat/750-sample-feature',
          base_branch: 'main',
          is_draft: false,
          head_oid: 'abc0750',
          next_action: 'WAITING_HUMAN_REVIEW',
        },
      ],
    }),
    { nowMs: Date.parse('2026-11-20T12:00:00Z') }
  );

  const card750 = snap.tickets.find((t) => t.issue === 750);
  const card15 = snap.tickets.find((t) => t.issue === 15);
  assert.ok(card750, 'Expected card #750 for PR #800');
  assert.equal(card750.pr?.number, 800);
  assert.equal(card15, undefined, 'Fenced fixes #15-#20 must not create or hijack card #15');
});
