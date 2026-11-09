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

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('sidecar.json and board assets exist with Apache-2.0 headers and dual entrypoints', () => {
  const sidecarJsonPath = path.join(REPO_ROOT, 'sidecars', 'board', 'sidecar.json');
  assert.ok(fs.existsSync(sidecarJsonPath), 'Missing sidecars/board/sidecar.json');
  const sidecarCfg = JSON.parse(fs.readFileSync(sidecarJsonPath, 'utf8'));

  assert.equal(sidecarCfg.command, 'node');
  assert.deepEqual(sidecarCfg.args, ['main.mjs']);
  assert.equal(sidecarCfg.restart_policy, 'always');
  assert.equal(sidecarCfg.has_web_ui, true);
  assert.match(sidecarCfg.description, /\(v0\.1\.0\)/);

  const views = sidecarCfg.ui_config?.views || [];
  const auxView = views.find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  const sidebarView = views.find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_SIDEBAR');
  assert.ok(auxView && auxView.path === '/', 'Expected AuxPane entrypoint at /');
  assert.ok(sidebarView && sidebarView.path === '/dashboard', 'Expected Sidebar entrypoint at /dashboard');

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/board/index.html'), 'utf8');
  assert.match(indexHtml, /id="up-next-bar"/);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/board/app.js'), 'utf8');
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
    'sidecars/board/app.js',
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
    assert.equal(sc.kpis.humanEscapeRatePct, 50);

    const weakTestsBucket = sc.bounceOrigins.find((b) => b.origin === 'WEAK_TESTS');
    assert.ok(weakTestsBucket && weakTestsBucket.count === 2);

    const gate2Cycle = sc.gateCycleTimes.find((g) => g.gate === 2);
    assert.ok(gate2Cycle && gate2Cycle.avgMinutes === 12);

    assert.ok(
      sc.pitfallCandidates.some((c) => c.area === 'area:webhooks' && c.origin === 'WEAK_TESTS' && c.count >= 2),
      'Expected 2+ repeat-pitfall candidate for area:webhooks + WEAK_TESTS'
    );

    // Promote pitfall rule into target repo .agents/coordinator/review-pitfalls.md
    const fakeRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    const promo = promotePitfallRule({
      repoRoot: fakeRepo,
      area: 'area:webhooks',
      origin: 'WEAK_TESTS',
      ruleText: 'Assert exact replay-window boundary timestamps (0s, +300s, +301s) at the public verifier seam.',
      issues: [201, 202],
    });
    assert.equal(promo.ok, true);
    const pitfallsContent = fs.readFileSync(
      path.join(fakeRepo, '.agents', 'coordinator', 'review-pitfalls.md'),
      'utf8'
    );
    assert.match(pitfallsContent, /## area:webhooks/);
    assert.match(pitfallsContent, /replay-window boundary timestamps/);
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
          time: '2026-11-07 14:00:00',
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
      time: '2026-11-07 14:16:51',
      agent: 'coordinator',
      kind: 'post',
      text: '@pr-mgr [#207] TAKEOVER PR #270 (Closes #207).',
    },
    {
      seq: 310,
      time: '2026-11-07 15:00:10',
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
  assert.equal(item311?.statusKind, 'locked_warning');
  assert.equal(item311?.mentionedLockedFiles[0].prs[0], 501);
  assert.equal(item312?.statusKind, 'soft_ready');
  assert.deepEqual(item312?.blockerOpenPrs, [501]);

  const sent = [];
  const resSingle = await executeOperatorAction(
    { action: 'dispatch_issue', swarmId: snap.swarm.id, issue: 310 },
    { snap, sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
  );
  assert.equal(resSingle.ok, true);
  assert.match(sent[0].msg, /#310/);

  const resWave = await executeOperatorAction(
    { action: 'dispatch_wave', swarmId: snap.swarm.id, issues: [310] },
    { snap, sendToConversation: (convId, msg) => sent.push({ convId, msg }) }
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
    assert.equal(scAll.kpis.humanEscapeRatePct, 20); // 5 of 25
    assert.equal(scAll.kpis.avgWorkerSteps, 25);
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
    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/board/app.js'), 'utf8');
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
          time: '2026-11-09 14:00:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#20] TAKEOVER PR #102 (Part of #20 p2).',
        },
        {
          seq: 11,
          time: '2026-11-09 14:20:00',
          agent: 'coordinator',
          kind: 'post',
          text: '@pr-mgr [#20] TAKEOVER PR #103 (Part of #20 p3).',
        },
        {
          seq: 12,
          time: '2026-11-09 14:45:00',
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
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/board/app.js'), 'utf8');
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

  // (a) Compound worker & multi-issue PR parsing
  assert.deepEqual(parseWorkerNameIssues('dev-10-24'), { kind: 'dev', issues: [10, 24] });
  assert.deepEqual(parseWorkerNameIssues('dev-20-p4'), { kind: 'dev', issues: [20] });
  assert.deepEqual(parseWorkerNameIssues('adv-rerev-10-24-p2'), {
    kind: 'adv-rev',
    issues: [10, 24],
  });
  assert.deepEqual(extractIssuesFromPr({ closing_issues: [10, 24] }), [10, 24]);
  assert.deepEqual(extractIssuesFromPr({ head_branch: 'feat/10-24-shared-router' }), [10, 24]);
  assert.deepEqual(extractIssuesFromPr({ title: 'feat: unify router (#10, #24)' }), [10, 24]);

  // (b) All-digit 8-char hex worktree suffix must be stripped first and never create #21393007
  assert.deepEqual(parseWorkerNameIssues('swarm-dev-10-24-21393007'), {
    kind: 'dev',
    issues: [10, 24],
  });
  assert.deepEqual(parseWorkerNameIssues('dev-10-24-21393007'), {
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
      findWorktreeForIssue(swarmId, repoCache, 24, { appDataDirs: [appDataDir] }),
      swarmWtDir
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 21393007, { appDataDirs: [appDataDir] }),
      null,
      '8-hex worktree suffix 21393007 must never match as an issue number'
    );
    assert.equal(
      findWorktreeForIssue(swarmId, repoCache, 20, { appDataDirs: [appDataDir] }),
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
          // Phase 2 on open umbrella #20: post-merge PLAN_APPROVED
          {
            seq: 3,
            ts: '2026-11-09T17:10:00Z',
            issue: 20,
            event: 'PLAN_APPROVED',
            agent: 'coordinator',
          },
        ],
        boardMsgs: [
          {
            seq: 10,
            time: '2026-11-09 15:00:00',
            agent: 'dev-20-p1',
            kind: 'post',
            text: '[#20] DRAFT_PR_OPEN #101 (Part of #20 p1).',
          },
          {
            seq: 11,
            time: '2026-11-09 15:40:00',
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
